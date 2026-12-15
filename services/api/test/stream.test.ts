// T22 (WebSocket part): every server message matches ws.schema.json
// ServerEvent; subscribe gives a snapshot, then events with a monotonic seq;
// resubscribing with the same epoch and after_seq replays the gap, anything
// else gets a fresh snapshot; nothing about shots is broadcast before close.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Keypair } from "@solana/web3.js";
import WebSocket from "ws";
import type { FastifyInstance } from "fastify";
import { getRoundPda } from "@orbshot/sdk/client";
import { ajv, buildApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { Hub, type Envelope } from "../src/stream.ts";
import { config, FakeChain, hasDb, putEntry, putRound, roundRow, T0, testDb } from "./helpers.ts";

const skip = !hasDb && "needs DATABASE_URL";
const serverEvent = ajv.getSchema("https://orbshot.dev/schemas/ws.schema.json#/$defs/ServerEvent")!;
let db: Db;
let chain: FakeChain;
let app: FastifyInstance;
let hub: Hub;
let url: string;

const R10 = getRoundPda(10n).toBase58();
const W = Array.from({ length: 4 }, () => Keypair.generate().publicKey.toBase58());

before(async () => {
  if (skip) return;
  db = await testDb();
  chain = new FakeChain();
  chain.nowS = T0 + 5;
  await putRound(db, chain, roundRow(10n, {
    phase: "scheduled", entry_count: 3, ready: true, asset_x: 1, asset_y: 3, t0: String(T0), t_lock: String(T0 + 12), t_end: String(T0 + 18),
    settle_deadline: String(T0 + 138), gross: "300000000",
  }));
  // Cells in the projection (as if leaked) must never reach the stream before close.
  for (let i = 0; i < 3; i++) await putEntry(db, { round_pubkey: R10, wallet: W[i]!, seat: i, revealed_cells: [i, 80 - i] });
  chain.state.activeRound = R10;
  ({ app, hub } = await buildApp(db, chain, config({ startStream: true, stream: { pollMs: 40, heartbeatMs: 150, timeoutMs: 60_000, maxConnectionsPerIp: 3 } })));
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1/stream`;
});
after(async () => {
  await app?.close();
  await db?.end();
});

/** A client that validates every message it receives. */
class Peer {
  msgs: any[] = [];
  closed: { code: number; reason: string } | null = null;
  private ws: WebSocket;
  private opened: Promise<void>;
  constructor() {
    this.ws = new WebSocket(url);
    this.opened = new Promise((res, rej) => {
      this.ws.once("open", () => res());
      this.ws.once("error", rej);
    });
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (!serverEvent(m)) throw new Error(`invalid ServerEvent: ${ajv.errorsText(serverEvent.errors)}\n${d}`);
      this.msgs.push(m);
    });
    this.ws.on("close", (code, reason) => (this.closed = { code, reason: reason.toString() }));
  }
  async send(m: unknown) {
    await this.opened;
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }
  of(type: string) {
    return this.msgs.filter((m) => m.type === type && m.round_id !== null);
  }
  async until<T>(f: () => T | undefined | null | false, what: string, ms = 3000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = f();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(this.msgs.map((m) => m.type))}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  close() {
    this.ws.close();
  }
}

/** A gateway MarketTick v2: BASELINE_PENDING (no coordinate) until the opening is proven. */
const tick = (baseline_proven: boolean, mantissa = "10000000000000") => {
  const axis = (asset_id: number) => ({
    asset_id, symbol: asset_id === 1 ? "BTC" : "SOL", mantissa, exponent: -8, coordinate: baseline_proven ? "0" : null,
    return_ppb: baseline_proven ? "0" : null, cell_step_ppb: "200000", source_slot: null, source_timestamp_us: "1800000104900000",
    source_age_ms: 100, received_ms: "1800000105000", age_ms: 10,
  });
  return {
    schema_version: 2, x: axis(1), y: axis(3), quality: baseline_proven ? "LIVE" : "BASELINE_PENDING",
    quality_reasons: baseline_proven ? [] : ["baseline_not_verified"], source: "pyth_pro", baseline_proven,
    baseline_evidence_hash: baseline_proven ? "ab".repeat(32) : null, coordinate_status: baseline_proven ? "indicative" : "unavailable",
    pair_skew_ms: 0, observed_at_ms: "1800000105000", phase: "active",
  };
};
const notify = (t: unknown) => db.query("select pg_notify('orb_market', $1)", [JSON.stringify({ round_id: "10", tick: t })]);
const seqs = (ms: Envelope[]) => ms.filter((m) => m.round_id !== null && m.type !== "error").map((m) => BigInt(m.seq));
const deepKeys = (v: unknown, out = new Set<string>()): Set<string> => {
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (out.add(k), deepKeys(x, out));
  return out;
};

/** Waits for the server to drop earlier tests' sockets (per-IP limit). */
async function drained() {
  for (let i = 0; i < 200 && hub.clientCount > 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(hub.clientCount, 0);
}

let epoch = "";
let lastSeq = 0n;

test("subscribe: snapshot, market quality and ticks, roster changes, heartbeat", { skip }, async () => {
  const a = new Peer();
  await a.send({ type: "subscribe", round_id: "10", after_seq: "0" });
  const snap = await a.until(() => a.of("round.snapshot")[0], "snapshot");
  assert.equal(snap.data.status, "ACTIVE");
  assert.equal(snap.data.participant_count, 3);
  epoch = snap.epoch;

  await notify(tick(false));
  await a.until(() => a.of("market.tick")[0], "tick");
  assert.deepEqual(a.of("market.quality").map((m) => m.data.quality), ["BASELINE_PENDING"]);
  await notify(tick(true, "10000100000000"));
  await a.until(() => a.of("market.tick")[1], "second tick");
  assert.deepEqual(a.of("market.quality").map((m) => m.data.quality), ["BASELINE_PENDING", "LIVE"]);

  // Let the poller observe the round once, then change the roster.
  await new Promise((r) => setTimeout(r, 120));
  await putEntry(db, { round_pubkey: R10, wallet: W[3]!, seat: 3, revealed_cells: [5] });
  await db.query("update rounds set entry_count = 4 where round_pubkey = $1", [R10]);
  const roster = await a.until(() => a.of("roster.changed")[0], "roster.changed");
  assert.deepEqual(roster.data, { participant_count: 4, wallets: W });

  await a.until(() => a.msgs.find((m) => m.type === "heartbeat"), "heartbeat");
  const s = seqs(a.msgs.filter((m) => m.type !== "round.snapshot"));
  assert.deepEqual(s, [...s].sort((x, y) => (x < y ? -1 : 1)), "seq is monotonic");
  assert.equal(new Set(s).size, s.length, "seq is unique");
  lastSeq = s[s.length - 1]!;
  a.close();
});

test("resubscribe: same epoch replays the gap, a stale epoch gets a snapshot", { skip }, async () => {
  await drained();
  await notify(tick(true, "10000200000000")); // missed while disconnected
  await new Promise((r) => setTimeout(r, 100));

  const b = new Peer();
  await b.send({ type: "subscribe", round_id: "10", after_seq: lastSeq.toString(), epoch });
  const missed = await b.until(() => b.of("market.tick")[0], "replayed tick");
  assert.equal(missed.data.x.mantissa, "10000200000000");
  assert.equal(BigInt(missed.seq), lastSeq + 1n);
  assert.equal(b.of("round.snapshot").length, 0, "replay, not a snapshot");

  const c = new Peer();
  await c.send({ type: "subscribe", round_id: "10", after_seq: lastSeq.toString(), epoch: "restarted" });
  await c.until(() => c.of("round.snapshot")[0], "snapshot after epoch change");

  const d = new Peer(); // "current" follows the active round
  await d.send({ type: "subscribe", round_id: "current" });
  assert.equal((await d.until(() => d.of("round.snapshot")[0], "current snapshot")).round_id, "10");
  for (const p of [b, c, d]) p.close();
});

test("protocol errors and limits", { skip }, async () => {
  await drained();
  const e = new Peer();
  for (const bad of ["not json", { type: "subscribe", round_id: 10 }, { type: "subscribe", round_id: "10", cells: [1] }, { type: "subscribe", round_id: "999" }])
    await e.send(bad);
  await e.until(() => e.msgs.filter((m) => m.type === "error").length >= 4 && true, "4 errors");
  assert.deepEqual(e.msgs.filter((m) => m.type === "error").map((m) => m.data.code), ["BadMessage", "BadMessage", "BadMessage", "NotFound"]);
  await e.send("still not json"); // fifth protocol error closes the socket
  await e.until(() => e.closed, "close after repeated errors");
  assert.equal(e.closed!.code, 1008);

  const peers = [new Peer(), new Peer(), new Peer()];
  await Promise.all(peers.map((p) => p.send({ type: "pong" })));
  const extra = new Peer();
  await extra.until(() => extra.closed, "per-IP connection limit");
  assert.equal(extra.closed!.code, 1008);
  for (const p of peers) p.close();
});

test("T22: nothing about shots is streamed before close; the result follows finalization", { skip }, async () => {
  await drained();
  const f = new Peer();
  await f.send({ type: "subscribe", round_id: "10" });
  await f.until(() => f.of("round.snapshot")[0], "snapshot");
  await new Promise((r) => setTimeout(r, 120));

  await db.query(
    `update rounds set phase = 'finalized', x = 250000, y = -1000000, best_score = 1250000, valid_bitmap = 15, winner_bitmap = 2,
       prize_liability = 400000000, gross = 400000000 where round_pubkey = $1`,
    [R10],
  );
  await db.query("update entries set score = 1250000, entitlement = case when seat = 1 then 400000000 else 0 end where round_pubkey = $1", [R10]);
  const fin = await f.until(() => f.of("round.finalized")[0], "round.finalized");
  assert.deepEqual(fin.data.winners, [1]);
  assert.deepEqual(fin.data.seats.map((s: any) => s.cells), [[0, 80], [1, 79], [2, 78], [5]], "cells are public after close");
  assert.ok(f.of("round.phase").some((m) => m.data.status === "FINALIZED"));

  await db.query("update entries set claimed = true, claimed_lamports = 400000000 where round_pubkey = $1 and seat = 1", [R10]);
  const claim = await f.until(() => f.of("claim.updated")[0], "claim.updated");
  assert.deepEqual(claim.data, { seat: 1, wallet: W[1], claimed: true, claimed_lamports: "400000000" });
  f.close();

  // Across every stream in this file: before the terminal event, no message
  // carries cells, revisions or shot counts.
  const before = f.msgs.slice(0, f.msgs.indexOf(fin));
  for (const m of before) for (const k of ["cells", "revision", "shots", "shot_count", "shot_counts"]) assert.ok(!deepKeys(m).has(k), `${m.type} has ${k}`);
});

test("backpressure: superseded ticks are dropped, other events never; overflow disconnects", { skip }, () => {
  const hub = new Hub(db, chain, { pollMs: 1e9, heartbeatMs: 1e9, timeoutMs: 1e9, queueMax: 4, replayMax: 8, maxSubscriptions: 4, maxConnectionsPerIp: 9 });
  const sent: any[] = [];
  const sock = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 1 << 30, // stalled reader: nothing flushes
    send: (s: string) => sent.push(JSON.parse(s)),
    close(code: number) {
      this.readyState = 3;
      sent.push({ closed: code });
    },
  });
  const c = hub.attach(sock as any, "1.2.3.4")!;
  const env = (type: Envelope["type"], seq: number): Envelope => ({
    version: 1, type, round_id: "10", epoch: hub.epoch, seq: String(seq), server_time_ms: "1", commitment: "confirmed", data: {},
  });
  for (let i = 1; i <= 50; i++) c.push(env("market.tick", i));
  c.push(env("round.phase", 51));
  c.push(env("market.tick", 52));
  assert.deepEqual((c as any).queue.map((e: Envelope) => e.seq), ["51", "52"], "one latest tick, phase kept");
  for (let i = 53; i < 60; i++) c.push(env("roster.changed", i));
  assert.equal(sent[0].data.code, "SlowConsumer");
  assert.deepEqual(sent[1], { closed: 1013 });
});

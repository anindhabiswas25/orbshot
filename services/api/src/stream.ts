// Public WebSocket protocol v1 (PRD §12.3, contracts ws.schema.json).
//
// - subscribe {round_id | "current", after_seq?, epoch?} -> round.snapshot, then
//   events. Same epoch and after_seq still in the replay buffer -> replay
//   instead of a snapshot. Otherwise (gap, restart) -> fresh snapshot.
// - Per-round seq, monotonic within an epoch; epoch changes on restart.
// - Sources: projection diffs (phase, roster, pair, claims, terminal) polled
//   from Postgres, and market ticks pushed by market-gateway (NOTIFY orb_market).
// - heartbeat every 15 s; no message from the client for 45 s -> close.
// - Bounded per-client queues: a newer market.tick replaces a queued one for
//   the same round; other events are never dropped. Over the limit -> close
//   (1013) and the client resyncs.
// Nothing here can see shot data: the projection has no PER state, and cells
// are not part of any stream event.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { WebSocket } from "ws";
import { publicStatus } from "@orbshot/sdk";
import type { Db } from "./db.ts";
import type { ChainPort } from "./chain.ts";
import { roundResult, roundSummary, TERMINAL, type EntryRow, type RoundRow, type SnapshotRow } from "./views.ts";
import { wsDroppedTicks, wsForcedCloses, wsRefused } from "./metrics.ts";

export interface StreamOptions {
  heartbeatMs: number;
  timeoutMs: number;
  pollMs: number;
  queueMax: number;
  replayMax: number;
  maxSubscriptions: number;
  maxConnectionsPerIp: number;
}

export const DEFAULT_STREAM: StreamOptions = {
  heartbeatMs: 15_000,
  timeoutMs: 45_000,
  pollMs: 500,
  queueMax: 256,
  replayMax: 512,
  maxSubscriptions: 4,
  maxConnectionsPerIp: 20,
};

type EventType =
  | "round.snapshot" | "round.phase" | "roster.changed" | "pair.selected" | "market.tick" | "market.quality"
  | "round.finalized" | "round.cancelled" | "claim.updated" | "heartbeat" | "error";

export interface Envelope {
  version: 1;
  type: EventType;
  round_id: string | null;
  epoch: string;
  seq: string;
  server_time_ms: string;
  commitment: "confirmed" | "finalized";
  data: Record<string, unknown>;
}

interface Derived {
  status: string;
  phase: string;
  wallets: string[];
  pair: string | null;
  claims: Map<number, string>;
}

interface RoundChannel {
  roundId: string;
  seq: bigint;
  buffer: Envelope[];
  last: Derived | null;
}

export class Hub {
  readonly epoch = randomUUID().slice(0, 8);
  private channels = new Map<string, RoundChannel>();
  private clients = new Set<Client>();
  private perIp = new Map<string, number>();
  private currentRoundId: string | null = null;
  private lastQuality = new Map<string, string>();
  private timers: NodeJS.Timeout[] = [];
  private listener: pg.PoolClient | null = null;
  private stopped = false;

  constructor(
    private db: Db,
    private chain: ChainPort,
    readonly opts: StreamOptions = DEFAULT_STREAM,
    private validate: (msg: unknown) => boolean = () => true,
  ) {}

  async start() {
    this.listener = await this.db.connect();
    this.listener.on("notification", (n) => {
      if (n.channel === "orb_market" && n.payload) this.onMarket(n.payload);
    });
    await this.listener.query("LISTEN orb_market");
    const poll = async () => {
      if (this.stopped) return;
      try {
        await this.poll();
      } catch {
        /* next poll retries; REST serves the stale flag */
      }
      this.timers.push(setTimeout(poll, this.opts.pollMs));
    };
    await poll();
    this.timers.push(setInterval(() => this.heartbeat(), this.opts.heartbeatMs));
  }

  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    for (const c of this.clients) c.close(1001, "server shutdown");
    if (this.listener) {
      await this.listener.query("UNLISTEN orb_market").catch(() => {});
      this.listener.release();
    }
  }

  // ------------------------------------------------------------ clients

  attach(socket: WebSocket, ip: string): Client | null {
    const n = (this.perIp.get(ip) ?? 0) + 1;
    if (n > this.opts.maxConnectionsPerIp) {
      wsRefused.inc();
      socket.close(1008, "too many connections");
      return null;
    }
    this.perIp.set(ip, n);
    const c = new Client(this, socket);
    this.clients.add(c);
    socket.on("close", () => {
      this.clients.delete(c);
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.perIp.delete(ip);
      else this.perIp.set(ip, left);
    });
    return c;
  }

  /** Handles one client message (already size-limited by the transport). */
  async onMessage(c: Client, raw: string) {
    c.lastSeen = Date.now();
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return c.error("BadMessage", "invalid JSON");
    }
    if (!this.validate(msg)) return c.error("BadMessage", "message does not match ws.schema.json ClientMessage");
    if (msg.type === "pong") return;
    if (msg.type === "unsubscribe") {
      c.subs.delete(msg.round_id);
      return;
    }
    // subscribe
    if (!c.allowSubscribe()) return c.error("RateLimited", "too many subscribe requests");
    const key = msg.round_id ?? "current";
    if (!c.subs.has(key) && c.subs.size >= this.opts.maxSubscriptions) return c.error("TooManySubscriptions", `max ${this.opts.maxSubscriptions}`);
    const roundId = key === "current" ? this.currentRoundId : key;
    if (!roundId) {
      c.subs.add(key);
      return; // no round yet; the next current round arrives as a snapshot
    }
    const row = await this.roundRow(roundId);
    if (!row) return c.error("NotFound", `unknown round ${roundId}`);
    c.subs.add(key);
    const ch = this.channel(roundId);
    const after = msg.after_seq !== undefined ? BigInt(msg.after_seq) : null;
    const oldest = ch.buffer.length ? BigInt(ch.buffer[0]!.seq) : ch.seq + 1n;
    if (after !== null && msg.epoch === this.epoch && after >= oldest - 1n && after <= ch.seq) {
      for (const e of ch.buffer) if (BigInt(e.seq) > after) c.push(e);
      return;
    }
    c.push(await this.snapshot(row));
  }

  private channel(roundId: string): RoundChannel {
    let ch = this.channels.get(roundId);
    if (!ch) {
      ch = { roundId, seq: 0n, buffer: [], last: null };
      this.channels.set(roundId, ch);
    }
    return ch;
  }

  private envelope(roundId: string | null, type: EventType, data: Record<string, unknown>, seq: bigint, commitment: "confirmed" | "finalized" = "confirmed"): Envelope {
    return { version: 1, type, round_id: roundId, epoch: this.epoch, seq: seq.toString(), server_time_ms: String(Date.now()), commitment, data };
  }

  private emit(roundId: string, type: EventType, data: Record<string, unknown>, commitment: "confirmed" | "finalized" = "confirmed") {
    const ch = this.channel(roundId);
    ch.seq += 1n;
    const e = this.envelope(roundId, type, data, ch.seq, commitment);
    ch.buffer.push(e);
    if (ch.buffer.length > this.opts.replayMax) ch.buffer.shift();
    for (const c of this.clients) if (c.subs.has(roundId) || (c.subs.has("current") && this.currentRoundId === roundId)) c.push(e);
  }

  private async snapshot(row: RoundRow): Promise<Envelope> {
    const ch = this.channel(row.round_id);
    const rules = await this.chain.rules(row.rules_version).then((r) => r.wire).catch(() => null);
    const q = await this.quality(row.round_pubkey);
    const data = roundSummary(row, rules, await this.chain.now(), this.chain.network, q ?? undefined);
    return this.envelope(row.round_id, "round.snapshot", data, ch.seq);
  }

  private heartbeat() {
    const now = Date.now();
    for (const c of this.clients) {
      if (now - c.lastSeen > this.opts.timeoutMs) {
        c.close(1001, "heartbeat timeout");
        continue;
      }
      c.push(this.envelope(null, "heartbeat", {}, 0n));
    }
  }

  // ------------------------------------------------------------ sources

  private async roundRow(roundId: string): Promise<RoundRow | null> {
    return ((await this.db.query("select * from rounds where round_id = $1", [roundId])).rows[0] as RoundRow) ?? null;
  }

  private async quality(roundPubkey: string): Promise<string | null> {
    const r = await this.db.query("select tick from market_latest where round_pubkey = $1", [roundPubkey]);
    return (r.rows[0]?.tick?.quality as string) ?? null;
  }

  private watched(): Set<string> {
    const s = new Set<string>();
    for (const c of this.clients) for (const k of c.subs) if (k !== "current") s.add(k);
    if (this.currentRoundId) s.add(this.currentRoundId);
    return s;
  }

  /** Diffs the projection for watched rounds into events. */
  async poll() {
    const active = await this.chain.active().catch(() => null);
    let current: string | null = null;
    if (active?.activeRound) {
      current = (await this.db.query("select round_id from rounds where round_pubkey = $1", [active.activeRound])).rows[0]?.round_id ?? null;
    }
    if (!current) current = (await this.db.query("select round_id from rounds order by round_id desc limit 1")).rows[0]?.round_id ?? null;
    if (current && current !== this.currentRoundId) {
      this.currentRoundId = current;
      const row = await this.roundRow(current);
      if (row) {
        const snap = await this.snapshot(row);
        for (const c of this.clients) if (c.subs.has("current")) c.push(snap);
      }
    }
    const now = await this.chain.now();
    for (const roundId of this.watched()) {
      const row = await this.roundRow(roundId);
      if (!row) continue;
      const entries = (await this.db.query("select * from entries where round_pubkey = $1 order by seat", [row.round_pubkey])).rows as EntryRow[];
      const next: Derived = {
        status: publicStatus({ phase: row.phase, ready: row.ready, t0: row.t0 === null ? null : Number(row.t0), tEnd: row.t_end === null ? null : Number(row.t_end) }, now),
        phase: row.phase,
        wallets: entries.map((e) => e.wallet),
        pair: row.asset_x !== null && row.asset_y !== null ? `${row.asset_x}:${row.asset_y}` : null,
        claims: new Map(entries.filter((e) => e.claimed).map((e) => [e.seat, e.claimed_lamports])),
      };
      const ch = this.channel(roundId);
      const prev = ch.last;
      ch.last = next;
      if (!prev) continue; // first observation: subscribers got a snapshot
      const commitment = row.finalized_phase === row.phase ? "finalized" : "confirmed";
      if (prev.status !== next.status || prev.phase !== next.phase) this.emit(roundId, "round.phase", { status: next.status, phase: next.phase }, commitment);
      if (prev.wallets.join() !== next.wallets.join()) this.emit(roundId, "roster.changed", { participant_count: next.wallets.length, wallets: next.wallets });
      if (!prev.pair && next.pair) this.emit(roundId, "pair.selected", { asset_x: row.asset_x!, asset_y: row.asset_y! });
      if (!TERMINAL.has(prev.phase as any) && TERMINAL.has(row.phase)) {
        const snaps = (await this.db.query("select * from snapshots where round_pubkey = $1", [row.round_pubkey])).rows as SnapshotRow[];
        const result = roundResult(row, entries, snaps, new Map(), now);
        this.emit(roundId, row.phase === "finalized" ? "round.finalized" : "round.cancelled", result, commitment);
      }
      for (const e of entries)
        if (next.claims.has(e.seat) && !prev.claims.has(e.seat))
          this.emit(roundId, "claim.updated", { seat: e.seat, wallet: e.wallet, claimed: true, claimed_lamports: e.claimed_lamports }, commitment);
    }
  }

  /** NOTIFY payload from market-gateway: {round_id, tick}. */
  private onMarket(payload: string) {
    let m: { round_id: string; tick: any };
    try {
      m = JSON.parse(payload);
    } catch {
      return;
    }
    const q = m.tick?.baseline_proven === false && m.tick?.quality === "LIVE" ? "BASELINE_PENDING" : m.tick?.quality;
    if (q && this.lastQuality.get(m.round_id) !== q) {
      this.lastQuality.set(m.round_id, q);
      this.emit(m.round_id, "market.quality", { quality: q });
    }
    this.emit(m.round_id, "market.tick", m.tick);
  }

  get clientCount() {
    return this.clients.size;
  }

  queueDepths(): number[] {
    return [...this.clients].map((c) => c.queueDepth);
  }
}

export class Client {
  readonly subs = new Set<string>();
  lastSeen = Date.now();
  private queue: Envelope[] = [];
  private subscribeTimes: number[] = [];
  private errors = 0;
  private closed = false;

  constructor(
    private hub: Hub,
    private socket: WebSocket,
  ) {
    socket.on("message", (data, isBinary) => {
      if (isBinary || (data as Buffer).length > 1024) return this.error("BadMessage", "text messages up to 1 KiB");
      void this.hub.onMessage(this, data.toString());
    });
    socket.on("pong", () => (this.lastSeen = Date.now()));
    socket.on("close", () => (this.closed = true));
  }

  allowSubscribe() {
    const now = Date.now();
    this.subscribeTimes = this.subscribeTimes.filter((t) => now - t < 10_000);
    this.subscribeTimes.push(now);
    return this.subscribeTimes.length <= 10;
  }

  push(e: Envelope) {
    if (this.closed) return;
    if (e.type === "market.tick") {
      // Superseded ticks are dropped; nothing else is.
      const i = this.queue.findIndex((q) => q.type === "market.tick" && q.round_id === e.round_id);
      if (i >= 0) {
        this.queue.splice(i, 1);
        wsDroppedTicks.inc();
      }
    }
    this.queue.push(e);
    if (this.queue.length > this.hub.opts.queueMax) {
      this.queue = [];
      this.send({ ...e, type: "error", data: { code: "SlowConsumer", message: "queue limit exceeded; reconnect and resubscribe" } });
      this.close(1013, "slow consumer");
      return;
    }
    this.flush();
  }

  private flush() {
    while (this.queue.length && this.socket.bufferedAmount < 64 * 1024) this.send(this.queue.shift()!);
    if (this.queue.length) setTimeout(() => this.flush(), 20);
  }

  private send(e: Envelope) {
    if (!this.closed && this.socket.readyState === 1) this.socket.send(JSON.stringify(e));
  }

  error(code: string, message: string) {
    this.send({ version: 1, type: "error", round_id: null, epoch: this.hub.epoch, seq: "0", server_time_ms: String(Date.now()), commitment: "confirmed", data: { code, message } });
    if (++this.errors >= 5) this.close(1008, "too many protocol errors");
  }

  get queueDepth() {
    return this.queue.length;
  }

  close(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    wsForcedCloses.inc({ code: String(code) });
    this.socket.close(code, reason);
  }
}

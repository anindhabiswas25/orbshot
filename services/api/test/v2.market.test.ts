// ORB-LAB-001 §B: /v2/stream market:<round_id> fan-out. Snapshot first,
// ordered live ticks, foreign program/cluster ticks dropped, reordered
// NOTIFY ignored, latest-only coalescing for slow clients, no v1 channel.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { MarketHub, MAX_BUFFERED } from "../src/market-v2.ts";
import { readFileSync } from "node:fs";

const EX = JSON.parse(readFileSync(new URL("../../../packages/contracts/examples/market-tick.json", import.meta.url), "utf8"));
const sampleTick = (over: Record<string, unknown> = {}) => ({ ...structuredClone(EX.live), ...over });

const KEY = { cluster: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", programId: "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig" };

function fakeDb(snapshot: unknown = null) {
  const listener = Object.assign(new EventEmitter(), { listened: [] as string[], query: async (q: string) => void listener.listened.push(q), release() {} });
  return { listener, db: { connect: async () => listener, query: async () => ({ rows: snapshot ? [{ tick: snapshot }] : [] }) } as any };
}
const sock = () => ({ readyState: 1, bufferedAmount: 0, sent: [] as any[], send(d: string) { this.sent.push(JSON.parse(d)); } });
const tick = (seq: number, over: Record<string, unknown> = {}) => JSON.stringify(sampleTick({ sequence: String(seq), ...over }));

test("market hub: LISTENs only on orb_market_v2; snapshot then live ticks in order", async () => {
  const { db, listener } = fakeDb(sampleTick({ sequence: "3" }));
  const hub = new MarketHub(db, KEY);
  await hub.start();
  assert.deepEqual(listener.listened, ["LISTEN orb_market_v2"]);
  const s = sock();
  await hub.subscribe(s, "17");
  assert.equal(s.sent[0].sequence, "3", "snapshot from market_latest_v2 first");
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(4) });
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(4) });
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(2) });
  listener.emit("notification", { channel: "orb_market", payload: tick(9) });
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(5, { program_id: "11111111111111111111111111111111" }) });
  listener.emit("notification", { channel: "orb_market_v2", payload: "{not json" });
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(6, { round_id: "18", topic: "market:18" }) });
  listener.emit("notification", { channel: "orb_market_v2", payload: tick(7) });
  assert.deepEqual(s.sent.map((t) => t.sequence), ["3", "4", "7"]);
  assert.equal(hub.stats.rejected, 2);
  await hub.stop();
});

test("market hub: a slow socket gets the latest tick only (bounded)", async () => {
  const { db, listener } = fakeDb();
  const hub = new MarketHub(db, KEY);
  await hub.start();
  const s = sock();
  await hub.subscribe(s, "17");
  s.bufferedAmount = MAX_BUFFERED + 1;
  for (let i = 1; i <= 50; i++) listener.emit("notification", { channel: "orb_market_v2", payload: tick(i) });
  assert.equal(s.sent.length, 0);
  s.bufferedAmount = 0;
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(s.sent.map((t) => t.sequence), ["50"]);
  assert.equal(hub.stats.coalesced, 49);
  hub.unsubscribeAll(s);
  assert.equal(hub.subscriberCount(), 0);
  await hub.stop();
});

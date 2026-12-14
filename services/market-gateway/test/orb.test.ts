// T13 (unit part): the live orb uses the round's two certified feeds from the
// same registry entries the settlement uses, rejects look-alike, stale and
// out-of-order updates, flags display delay, freezes at t_end and never
// synthesizes a source timestamp. Every tick matches ws.schema.json MarketTick.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { coordinate } from "@orbshot/sdk";
import { Orb, type AxisConfig, type MarketTick, type RoundView } from "../src/orb.ts";

const schemaDir = new URL("./", import.meta.resolve("@orbshot/contracts/schemas/common.schema.json"));
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const f of readdirSync(schemaDir)) ajv.addSchema(JSON.parse(readFileSync(new URL(f, schemaDir), "utf8")));
const marketTick = ajv.getSchema("https://orbshot.dev/schemas/ws.schema.json#/$defs/MarketTick")!;

// Devnet BTC ER account (see packages/sdk/test/market.test.ts), re-addressed per test.
const CAPTURE = Buffer.from(
  "eaa10e24acef0fe800000000000000000000000000000000000000000000000000000000000000000159642ec3906a38d1267d4aafac36a5e2a47e6d38ed7e5b5843dd287e5e21ab650c7c910e42040000000000000000000008000000bcda1f6b00000000bcda1f6b000000000000000000000000000000000000000032781d4f0000000000",
  "hex",
);
const OWNER = "PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd";
const BTC = "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr";
const SOL = "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu";

function account(feed: string, price: bigint, slot: bigint): Buffer {
  const b = Buffer.from(CAPTURE);
  new PublicKey(feed).toBuffer().copy(b, 41);
  b.writeBigInt64LE(price, 73);
  b.writeBigUInt64LE(slot, 125);
  return b;
}

const T0 = 1_800_000_000;
const cfg: [AxisConfig, AxisConfig] = [
  { assetId: 1, exponent: -8, cellStepPpb: 200_000n, erFeed: BTC, erFeedOwner: OWNER },
  { assetId: 3, exponent: -8, cellStepPpb: 500_000n, erFeed: SOL, erFeedOwner: OWNER },
];
const round = (o: Partial<RoundView> = {}): RoundView => ({
  pubkey: "R", roundId: 7n, status: "scheduled", assetX: 1, assetY: 3, t0: T0, tLock: T0 + 12, tEnd: T0 + 18, openPrices: null, ...o,
});
const ms = (s: number) => s * 1000;

/** Feeds both axes; `at` is local time = chain time in these tests. */
function feed(o: Orb, at: number, px: bigint, py: bigint, slot: bigint) {
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, px, slot), at, at), null);
  assert.equal(o.onAccount(1, SOL, OWNER, account(SOL, py, slot), at, at), null);
}
function tick(o: Orb, at: number): MarketTick | null {
  const t = o.tick(at, at);
  if (!t) return null;
  assert.ok(marketTick(t.tick), ajv.errorsText(marketTick.errors));
  o.published(t.key, at);
  return t.tick;
}

test("pair mapping must match the round's pair", () => {
  assert.throws(() => new Orb(round({ assetY: 2 }), cfg), /pair/);
  assert.throws(() => new Orb(round(), [cfg[1], cfg[0]]), /pair/);
});

test("rejects look-alike, malformed, non-positive and out-of-order updates", () => {
  const o = new Orb(round(), cfg);
  const at = ms(T0 - 5);
  const fake = Keypair.generate().publicKey.toBase58();
  assert.equal(o.onAccount(0, fake, OWNER, account(fake, 1n, 1n), at, at), "address");
  assert.equal(o.onAccount(0, BTC, fake, account(BTC, 1n, 1n), at, at), "owner");
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 1n, 1n).subarray(0, 100), at, at), "layout");
  assert.equal(o.onAccount(0, BTC, OWNER, account(SOL, 1n, 1n), at, at), "feed_id", "embedded id must be the pinned feed");
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 0n, 1n), at, at), "price");
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 5n, 10n), at, at), null);
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 6n, 10n), at, at), "stale_slot", "duplicate slot");
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 6n, 9n), at, at), "stale_slot", "out of order");
  assert.deepEqual(o.rejected, { address: 1, owner: 1, layout: 1, feed_id: 1, price: 1, stale_slot: 2 });
});

test("coordinates: none before t0, provisional baseline at t0, signed opening once proven", () => {
  const o = new Orb(round(), cfg);
  assert.equal(o.tick(ms(T0 - 2), ms(T0 - 2)), null, "nothing until both axes have a value");
  feed(o, ms(T0 - 2), 10_000_000_000_000n, 15_000_000_000n, 1n);
  const pre = tick(o, ms(T0 - 2))!;
  assert.equal(pre.phase, "pre_start");
  assert.equal(pre.x.coordinate, null);
  assert.equal(pre.x.exponent, -8, "registry exponent, not the ER account's +8");
  assert.equal(pre.x.source_timestamp_us, null, "never synthesized");

  feed(o, ms(T0), 10_000_000_000_000n, 15_000_000_000n, 2n);
  const start = tick(o, ms(T0))!;
  assert.equal(start.phase, "active");
  assert.equal(start.baseline_proven, false);
  assert.deepEqual([start.x.coordinate, start.y.coordinate], ["0", "0"], "(0,0) at t0 by definition");

  feed(o, ms(T0 + 3), 10_000_400_000_000n, 14_992_500_000n, 3n);
  const moved = tick(o, ms(T0 + 3))!;
  assert.equal(moved.x.coordinate, coordinate(10_000_000_000_000n, 10_000_400_000_000n, 200_000n).toString());
  assert.equal(moved.x.coordinate, "200000"); // +0.004% / 0.02% per cell = 0.2 cell
  assert.equal(moved.y.coordinate, "-1000000"); // -0.05% / 0.05% per cell = -1 cell

  // The signed opening differs slightly from the provisional one: re-based at once.
  o.update(round({ openPrices: [9_999_800_000_000n, 15_000_000_000n] }));
  const proven = tick(o, ms(T0 + 3) + 10)!;
  assert.equal(proven.baseline_proven, true);
  assert.equal(proven.x.coordinate, coordinate(9_999_800_000_000n, 10_000_400_000_000n, 200_000n).toString());
});

test("10 Hz cap for price-only changes; quality and phase changes go out at once", () => {
  const o = new Orb(round(), cfg);
  const t = ms(T0 + 1);
  feed(o, t, 100n, 100n, 1n);
  assert.ok(tick(o, t));
  feed(o, t + 40, 101n, 100n, 2n);
  assert.equal(o.tick(t + 40, t + 40), null, "40 ms after the last publish");
  assert.equal(tick(o, t + 100)!.x.mantissa, "101");
  assert.equal(o.tick(t + 150, t + 150), null, "nothing new");

  // Only X keeps updating: Y ages past the skew limit, then the age limit.
  feed(o, t + 160, 102n, 100n, 3n);
  o.onAccount(0, BTC, OWNER, account(BTC, 103n, 4n), t + 700, t + 700);
  assert.equal(tick(o, t + 700)!.quality, "DEGRADED");
  const stale = tick(o, t + 1200)!;
  assert.equal(stale.quality, "STALE");
  assert.equal(stale.y.age_ms, 1040, "display delay is reported");
  assert.equal(stale.y.mantissa, "100", "frozen, not extrapolated");
  assert.equal(o.status(t + 1200, t + 1200).quality, "STALE");
});

test("freezes at t_end: later updates are dropped and one ended tick is published", () => {
  const o = new Orb(round(), cfg);
  feed(o, ms(T0 + 17), 100n, 100n, 1n);
  assert.equal(tick(o, ms(T0 + 17))!.phase, "locked");
  const end = ms(T0 + 18);
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 999n, 2n), end, end), "after_end");
  const last = tick(o, end)!;
  assert.equal(last.phase, "ended");
  assert.equal(last.x.mantissa, "100");
  assert.equal(o.tick(end + 5000, end + 5000), null, "nothing after the ended tick, even as quality would age to STALE");
});

test("metrics: one-hot quality/phase, tick age, idle clears", async () => {
  const m = await import("../src/metrics.ts");
  m.status({ quality: "LIVE", phase: "active" });
  m.published(30, 55);
  let text = await m.registry.metrics();
  assert.match(text, /orbshot_market_quality\{quality="LIVE"\} 1/);
  assert.match(text, /orbshot_market_quality\{quality="STALE"\} 0/);
  assert.match(text, /orbshot_market_phase\{phase="active"\} 1/);
  assert.match(text, /orbshot_market_tick_age_ms\{axis="y"\} 55/);
  assert.match(text, /orbshot_market_ticks_published_total 1/);
  m.status(null);
  text = await m.registry.metrics();
  assert.match(text, /orbshot_market_phase\{phase="active"\} 0/);
  assert.match(text, /^orbshot_market_seconds_since_publish 0$/m);
});

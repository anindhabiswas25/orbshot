// T13 / ORB-ENG-002 §6 (unit part): the live orb uses the round's two
// certified feeds from the same registry entries the settlement uses (Pyth Pro
// stream for LIVE, ER accounts as INDICATIVE fallback), rejects look-alike,
// stale and out-of-order updates, has no coordinate before the verified
// opening, freezes at t_end, reports the verified close only from chain, and
// never synthesizes a source timestamp. Every tick matches ws.schema.json.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { coordinate, type PythStreamFeed } from "@orbshot/sdk";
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
  { assetId: 1, symbol: "BTC", lazerFeedId: 1, exponent: -8, cellStepPpb: 200_000n, erFeed: BTC, erFeedOwner: OWNER },
  { assetId: 3, symbol: "SOL", lazerFeedId: 6, exponent: -8, cellStepPpb: 500_000n, erFeed: SOL, erFeedOwner: OWNER },
];
const round = (o: Partial<RoundView> = {}): RoundView => ({
  pubkey: "R", roundId: 7n, status: "scheduled", assetX: 1, assetY: 3, t0: T0, tLock: T0 + 12, tEnd: T0 + 18,
  openPrices: null, openEvidenceHash: null, closePrices: null, finalXY: null, ...o,
});
const OPEN: [bigint, bigint] = [10_000_000_000_000n, 15_000_000_000n];
const proven = (o: Partial<RoundView> = {}) => round({ openPrices: OPEN, openEvidenceHash: "cd".repeat(32), ...o });
const ms = (s: number) => s * 1000;

/** ER update of both axes; `at` is local time = chain time in these tests. */
function feed(o: Orb, at: number, px: bigint, py: bigint, slot: bigint) {
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, px, slot), at, at), null);
  assert.equal(o.onAccount(1, SOL, OWNER, account(SOL, py, slot), at, at), null);
}
/** Pyth stream update of both axes with source time `srcMs`, received at `at`. */
function stream(o: Orb, at: number, px: bigint, py: bigint, srcMs = at) {
  const f = (id: number, price: bigint): PythStreamFeed => ({ lazerFeedId: id, price, exponent: -8, sourceTimestampUs: BigInt(srcMs) * 1000n });
  assert.deepEqual(o.onPyth([f(1, px), f(6, py), f(2, 1n)], at, at), []);
}
function tick(o: Orb, at: number): MarketTick | null {
  const t = o.tick(at, at);
  if (!t) return null;
  assert.ok(marketTick(t.tick), ajv.errorsText(marketTick.errors));
  o.published(t.key, at, t.tick);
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
  // Pyth: wrong exponent, non-positive, duplicate/older source time; other feeds ignored.
  const f = (price: bigint, exponent: number, us: bigint): PythStreamFeed => ({ lazerFeedId: 1, price, exponent, sourceTimestampUs: us });
  assert.deepEqual(o.onPyth([f(5n, -6, 10n)], at, at), ["exponent"]);
  assert.deepEqual(o.onPyth([f(0n, -8, 10n)], at, at), ["price"]);
  assert.deepEqual(o.onPyth([f(5n, -8, 10n)], at, at), []);
  assert.deepEqual(o.onPyth([f(6n, -8, 10n), f(6n, -8, 9n)], at, at), ["stale_slot", "stale_slot"]);
  assert.deepEqual(o.onPyth([{ lazerFeedId: 99, price: 1n, exponent: -8, sourceTimestampUs: 99n }], at, at), []);
  assert.deepEqual(o.rejected, { address: 1, owner: 1, layout: 1, feed_id: 1, price: 2, stale_slot: 4, exponent: 1 });
});

test("no coordinate before t0 or before the verified opening: no provisional baseline", () => {
  const o = new Orb(round(), cfg);
  assert.equal(o.tick(ms(T0 - 2), ms(T0 - 2)), null, "nothing until both axes have a value");
  stream(o, ms(T0 - 2), OPEN[0], OPEN[1]);
  const pre = tick(o, ms(T0 - 2))!;
  assert.equal(pre.phase, "pre_start");
  assert.equal(pre.quality, "LIVE");
  assert.equal(pre.source, "pyth_pro");
  assert.equal(pre.x.coordinate, null);
  assert.equal(pre.x.exponent, -8, "registry exponent");
  assert.equal(pre.x.source_timestamp_us, String(BigInt(ms(T0 - 2)) * 1000n));

  // Active, opening not yet verified: BASELINE_PENDING, no coordinate even though prices move.
  stream(o, ms(T0 + 1), 10_000_400_000_000n, 14_992_500_000n);
  const pending = tick(o, ms(T0 + 1))!;
  assert.equal(pending.quality, "BASELINE_PENDING");
  assert.deepEqual(pending.quality_reasons, ["baseline_not_verified"]);
  assert.deepEqual([pending.x.coordinate, pending.y.coordinate, pending.coordinate_status], [null, null, "unavailable"]);
  assert.equal(pending.baseline_evidence_hash, null);

  // The verified opening arrives: coordinates against it, never against an earlier price.
  o.update(proven());
  const live = tick(o, ms(T0 + 1) + 10)!;
  assert.equal(live.quality, "LIVE");
  assert.equal(live.baseline_proven, true);
  assert.equal(live.baseline_evidence_hash, "cd".repeat(32));
  assert.equal(live.x.coordinate, coordinate(OPEN[0], 10_000_400_000_000n, 200_000n).toString());
  assert.equal(live.x.coordinate, "200000"); // +0.004% / 0.02% per cell = 0.2 cell
  assert.equal(live.y.coordinate, "-1000000"); // -0.05% / 0.05% per cell = -1 cell
  assert.equal(live.x.return_ppb, "40000");
  assert.equal(live.coordinate_status, "indicative");
});

test("ER fallback is INDICATIVE with no source time; Pyth wins when fresh", () => {
  const o = new Orb(proven(), cfg);
  const t = ms(T0 + 1);
  feed(o, t, 10_000_000_000_000n, 15_000_000_000n, 1n);
  const er = tick(o, t)!;
  assert.equal(er.source, "magicblock_er");
  assert.equal(er.quality, "INDICATIVE");
  assert.deepEqual(er.quality_reasons, ["no_source_timestamp"]);
  assert.deepEqual([er.x.source_timestamp_us, er.x.source_age_ms, er.pair_skew_ms], [null, null, null]);
  assert.equal(er.x.source_slot, "1");

  stream(o, t + 200, 10_000_000_000_000n, 15_000_000_000n, t + 150);
  const py = tick(o, t + 200)!;
  assert.equal(py.source, "pyth_pro");
  assert.equal(py.quality, "LIVE");
  assert.equal(py.x.source_age_ms, 50);
  assert.equal(py.x.age_ms, 0);

  // The stream stops; ER keeps updating: back to INDICATIVE from ER, never mixed axes.
  for (let k = 2; k <= 15; k++) feed(o, t + 100 * k, 10_000_000_000_000n + BigInt(k), 15_000_000_000n, BigInt(k));
  const back = tick(o, t + 1500)!;
  assert.equal(back.source, "magicblock_er");
  assert.equal(back.x.source_timestamp_us, null);
});

test("10 Hz cap for price-only changes; quality changes go out at once; stale freezes", () => {
  const o = new Orb(proven(), cfg);
  const t = ms(T0 + 1);
  stream(o, t, 100n, 100n);
  assert.ok(tick(o, t));
  stream(o, t + 40, 101n, 100n);
  assert.equal(o.tick(t + 40, t + 40), null, "40 ms after the last publish");
  assert.equal(tick(o, t + 100)!.x.mantissa, "101");
  assert.equal(o.tick(t + 150, t + 150), null, "nothing new");

  // Only X keeps updating: Y's source age passes the limit -> STALE, frozen, ages reported.
  o.onPyth([{ lazerFeedId: 1, price: 103n, exponent: -8, sourceTimestampUs: BigInt(t + 1050) * 1000n }], t + 1050, t + 1050);
  const stale = tick(o, t + 1050)!;
  assert.equal(stale.quality, "STALE");
  assert.deepEqual(stale.quality_reasons, ["receipt_stale", "source_stale"]);
  assert.equal(stale.y.mantissa, "100", "frozen, not extrapolated");
  assert.equal(stale.y.age_ms, 1010, "display delay is reported");
  assert.equal(stale.y.source_age_ms, 1010);
  assert.equal(o.status(t + 1050, t + 1050).quality, "STALE");
});

test("at t_end: frozen VERIFYING_RESULT, then VERIFIED_CLOSE from the chain only", () => {
  const o = new Orb(proven(), cfg);
  stream(o, ms(T0 + 17), 10_000_400_000_000n, 15_000_000_000n);
  const locked = tick(o, ms(T0 + 17))!;
  assert.equal(locked.phase, "locked");
  const end = ms(T0 + 18);
  assert.deepEqual(o.onPyth([{ lazerFeedId: 1, price: 999n, exponent: -8, sourceTimestampUs: BigInt(end) * 1000n }], end, end), ["after_end"]);
  assert.equal(o.onAccount(0, BTC, OWNER, account(BTC, 999n, 2n), end, end), "after_end");

  const verifying = tick(o, end)!;
  assert.equal(verifying.quality, "VERIFYING_RESULT");
  assert.equal(verifying.phase, "ended");
  assert.equal(verifying.x.mantissa, "10000400000000", "last observation, not a new value");
  assert.equal(verifying.coordinate_status, "indicative");
  assert.equal(o.tick(end + 5000, end + 5000), null, "nothing more while verifying, even as feeds age");

  // The program accepted the signed close: its coordinate, not the live one.
  o.update(proven({ status: "settling", closePrices: [10_000_200_000_000n, 15_000_750_000_000n], finalXY: [100_000n, 100_000n] }));
  const closed = tick(o, end + 6000)!;
  assert.equal(closed.quality, "VERIFIED_CLOSE");
  assert.equal(closed.source, "signed_close");
  assert.equal(closed.coordinate_status, "verified_close");
  assert.deepEqual([closed.x.coordinate, closed.y.coordinate], ["100000", "100000"]);
  assert.equal(closed.x.mantissa, "10000200000000");
  assert.equal(closed.x.source_timestamp_us, String(BigInt(T0 + 18) * 1_000_000n));
  assert.equal(o.tick(end + 7000, end + 7000), null, "one verified close tick");
});

test("a cancelled round without a close is UNAVAILABLE", () => {
  const o = new Orb(proven(), cfg);
  stream(o, ms(T0 + 2), 100n, 100n);
  tick(o, ms(T0 + 2));
  o.update(proven({ status: "cancelled" }));
  const t = tick(o, ms(T0 + 3))!;
  assert.equal(t.quality, "UNAVAILABLE");
  assert.deepEqual(t.quality_reasons, ["round_cancelled"]);
  assert.deepEqual([t.x.coordinate, t.coordinate_status], [null, "unavailable"]);
});

test("metrics: one-hot quality/phase, tick age, idle clears", async () => {
  const m = await import("../src/metrics.ts");
  m.status({ quality: "LIVE", phase: "active" });
  m.published({ x: { age_ms: 30, source_age_ms: 80 }, y: { age_ms: 55, source_age_ms: null }, source: "pyth_pro", pair_skew_ms: 10 });
  let text = await m.registry.metrics();
  assert.match(text, /orbshot_market_quality\{quality="LIVE"\} 1/);
  assert.match(text, /orbshot_market_quality\{quality="STALE"\} 0/);
  assert.match(text, /orbshot_market_phase\{phase="active"\} 1/);
  assert.match(text, /orbshot_market_tick_age_ms\{axis="y"\} 55/);
  assert.match(text, /orbshot_market_ticks_published_total 1/);
  assert.match(text, /orbshot_market_source_age_ms\{axis="x"\} 80/);
  assert.doesNotMatch(text, /orbshot_market_source_age_ms\{axis="y"\}/, "unknown source age is absent, not 0");
  assert.match(text, /orbshot_market_source\{source="pyth_pro"\} 1/);
  m.status(null);
  text = await m.registry.metrics();
  assert.match(text, /orbshot_market_phase\{phase="active"\} 0/);
  assert.match(text, /^orbshot_market_seconds_since_publish 0$/m);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import {
  acceptUpdate, assessFeeds, betterFeed, coordinate, decodeErFeed, liveCoordinate, parsePythStreamUpdate, returnPpb, type AxisState,
} from "../src/index.ts";

// BTC feed 71wtTRDY… captured from devnet ER (owner PriCems5…), 2026-12-14.
const BTC = Buffer.from(
  "eaa10e24acef0fe800000000000000000000000000000000000000000000000000000000000000000159642ec3906a38d1267d4aafac36a5e2a47e6d38ed7e5b5843dd287e5e21ab650c7c910e42040000000000000000000008000000bcda1f6b00000000bcda1f6b000000000000000000000000000000000000000032781d4f0000000000",
  "hex",
);

test("decodes price at 73, publish time and posted slot", () => {
  const u = decodeErFeed(BTC);
  assert.equal(u.price, 4681758768140n); // $46,817.58768140 at exponent -8
  // Not maintained on devnet: ~68 min behind the wall clock at capture and
  // unchanged across 108 updates. Never use it as a source timestamp.
  assert.equal(u.publishTimeS, 1797249724n);
  assert.equal(u.postedSlot, 0x4f1d7832n);
  assert.equal(new PublicKey(u.feedId).toBase58(), "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr", "embedded feed id is the account address");
});

test("rejects wrong length or discriminator", () => {
  assert.throws(() => decodeErFeed(BTC.subarray(0, 133)));
  const bad = Buffer.from(BTC);
  bad[0] = 0;
  assert.throws(() => decodeErFeed(bad));
});

test("drops duplicate, out-of-order and non-positive updates (ER slot, Pyth source time)", () => {
  const er = { sourceTimestampUs: null, postedSlot: 100n };
  assert.equal(acceptUpdate(null, { price: 5n, postedSlot: 1n }), true);
  assert.equal(acceptUpdate(er, { price: 11n, postedSlot: 100n }), false);
  assert.equal(acceptUpdate(er, { price: 11n, postedSlot: 99n }), false);
  assert.equal(acceptUpdate(er, { price: 0n, postedSlot: 101n }), false);
  assert.equal(acceptUpdate(er, { price: 11n, postedSlot: 101n }), true);
  const py = { sourceTimestampUs: 2_000_000n, postedSlot: null };
  assert.equal(acceptUpdate(py, { price: 11n, sourceTimestampUs: 2_000_000n }), false);
  assert.equal(acceptUpdate(py, { price: 11n, sourceTimestampUs: 1_800_000n }), false);
  assert.equal(acceptUpdate(py, { price: 11n, sourceTimestampUs: 2_200_000n }), true);
  // An update with no comparable ordering key is never accepted over a known one.
  assert.equal(acceptUpdate(py, { price: 11n, postedSlot: 5n }), false);
});

const ax = (o: Partial<AxisState>): AxisState => ({
  assetId: 1, price: 1n, source: "pyth_pro", sourceTimestampUs: 1_000_000n, postedSlot: null, receivedMs: 1_000, ...o,
});

test("quality: LIVE needs both axes, known fresh source ages and pair skew in bounds", () => {
  const live = assessFeeds(ax({}), ax({ sourceTimestampUs: 1_100_000n, receivedMs: 1_100 }), 1_200);
  assert.equal(live.quality, "LIVE");
  assert.deepEqual(live.sourceAgeMs, [200, 100]);
  assert.equal(live.pairSkewMs, 100);
  assert.deepEqual(assessFeeds(null, ax({}), 1_200).reasons, ["axis_missing"]);
  assert.equal(assessFeeds(null, ax({}), 1_200).quality, "UNAVAILABLE");
  // Receipt age and source age are separate; either one stale is STALE.
  assert.deepEqual(assessFeeds(ax({}), ax({}), 2_001).reasons, ["receipt_stale", "source_stale"]);
  assert.deepEqual(assessFeeds(ax({ sourceTimestampUs: 0n, receivedMs: 1_500 }), ax({ receivedMs: 1_500 }), 1_600).reasons, ["source_stale"]);
});

test("quality: no source timestamp is INDICATIVE, never converted from receipt time", () => {
  const er = (receivedMs: number): AxisState => ax({ source: "magicblock_er", sourceTimestampUs: null, postedSlot: 7n, receivedMs });
  const a = assessFeeds(er(1_000), er(1_050), 1_100);
  assert.equal(a.quality, "INDICATIVE");
  assert.deepEqual(a.reasons, ["no_source_timestamp"]);
  assert.deepEqual(a.sourceAgeMs, [null, null]);
  assert.equal(a.pairSkewMs, null);
  assert.equal(assessFeeds(er(1_000), er(1_000), 2_500).quality, "STALE");
  // Mixed sources are never LIVE.
  assert.ok(assessFeeds(ax({}), er(1_000), 1_100).reasons.includes("mixed_sources"));
});

test("quality: source time ahead of the clock, or axes out of step, is INDICATIVE", () => {
  assert.deepEqual(assessFeeds(ax({ sourceTimestampUs: 1_400_000n }), ax({}), 1_100).reasons, ["clock_skew"]);
  assert.equal(assessFeeds(ax({ sourceTimestampUs: 1_200_000n }), ax({}), 1_100).quality, "LIVE"); // within tolerance
  const skewed = assessFeeds(ax({ sourceTimestampUs: 1_000_000n }), ax({ sourceTimestampUs: 2_100_000n, receivedMs: 2_100 }), 2_150);
  assert.equal(skewed.quality, "STALE"); // x is 1.15 s old
  const skew2 = assessFeeds(
    ax({ sourceTimestampUs: 1_000_000n }),
    ax({ sourceTimestampUs: 2_001_000n, receivedMs: 2_000 }),
    1_950,
    { maxAgeMs: 5_000, maxSourceAgeMs: 5_000, maxSkewMs: 1_000, clockToleranceMs: 250 },
  );
  assert.deepEqual(skew2.reasons, ["pair_skew"]);
  assert.ok(betterFeed("LIVE", "INDICATIVE") && betterFeed("INDICATIVE", "STALE") && !betterFeed("UNAVAILABLE", "STALE"));
});

test("Pyth stream: parsed feeds with all properties only", () => {
  const msg = {
    type: "streamUpdated",
    subscriptionId: 1,
    parsed: {
      timestampUs: "1797346213200000",
      priceFeeds: [
        { priceFeedId: 1, price: "4510072675216", exponent: -8, feedUpdateTimestamp: 1797346213200000 },
        { priceFeedId: 13, price: "4524245", exponent: -8 }, // no source time: dropped
        { priceFeedId: 14, exponent: -8, feedUpdateTimestamp: 1797346213200000 }, // no price: dropped
      ],
    },
  };
  assert.deepEqual(parsePythStreamUpdate(msg), [
    { lazerFeedId: 1, price: 4510072675216n, exponent: -8, sourceTimestampUs: 1797346213200000n },
  ]);
  assert.deepEqual(parsePythStreamUpdate({ type: "subscribed", subscriptionId: 1 }), []);
});

test("return_ppb truncates toward zero like the program", () => {
  assert.equal(returnPpb(3n, 4n), 333_333_333n);
  assert.equal(returnPpb(3n, 2n), -333_333_333n);
  assert.equal(returnPpb(0n, 2n), null);
});

test("live coordinate uses the settlement formula; out-of-domain is null", () => {
  assert.equal(liveCoordinate(100_000n, 100_100n, 200_000n), coordinate(100_000n, 100_100n, 200_000n));
  assert.equal(liveCoordinate(100n, 300n, 200_000n), null);
});

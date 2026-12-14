import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { acceptUpdate, decodeErFeed, quality, liveCoordinate, coordinate } from "../src/index.ts";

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

test("drops duplicate, out-of-order and non-positive updates", () => {
  const prev = { assetId: 1, price: 10n, publishTimeS: 1n, postedSlot: 100n, receivedMs: 0 };
  assert.equal(acceptUpdate(null, { price: 5n, postedSlot: 1n }), true);
  assert.equal(acceptUpdate(prev, { price: 11n, postedSlot: 100n }), false);
  assert.equal(acceptUpdate(prev, { price: 11n, postedSlot: 99n }), false);
  assert.equal(acceptUpdate(prev, { price: 0n, postedSlot: 101n }), false);
  assert.equal(acceptUpdate(prev, { price: 11n, postedSlot: 101n }), true);
});

test("quality: LIVE, DEGRADED on skew, STALE on age, UNAVAILABLE without both axes", () => {
  const ax = (receivedMs: number) => ({ assetId: 1, price: 1n, publishTimeS: 0n, postedSlot: 1n, receivedMs });
  assert.equal(quality(ax(1000), ax(1100), 1200), "LIVE");
  assert.equal(quality(ax(1000), ax(1700), 1800), "DEGRADED");
  assert.equal(quality(ax(1000), ax(1100), 2101), "STALE");
  assert.equal(quality(null, ax(1100), 1200), "UNAVAILABLE");
});

test("live coordinate uses the settlement formula; out-of-domain is null", () => {
  assert.equal(liveCoordinate(100_000n, 100_100n, 200_000n), coordinate(100_000n, 100_100n, 200_000n));
  assert.equal(liveCoordinate(100n, 300n, 200_000n), null);
});

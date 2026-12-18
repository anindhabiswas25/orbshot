// ORB-LAB-001 §B: live market arithmetic, the 30 ordered pairs, the signed
// boundary payload (mirror of the program's parse/check_payload), the
// frozen tick contract and the client ordering rules.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { coordinate as settlementCoordinate } from "../src/math.ts";
import { liveCoordinate } from "../src/market.ts";
import {
  checkBoundaryPayload, coordinateMicro, launchProfile, MarketFeed, parsePythPayload, PayloadError, PYTH_PAYLOAD_MAGIC, resolvePair, returnPpbOf,
  validateMarketTick, type MarketTickV2,
} from "../src/v2/index.ts";

const V = JSON.parse(readFileSync(new URL("../../../fixtures/scoring_vectors.json", import.meta.url), "utf8"));

test("coordinate: all 15 stored vectors (settlement mirror, v1 liveCoordinate and v2 coordinateMicro)", () => {
  assert.equal(V.coordinate.length, 15);
  let ok = 0;
  for (const c of V.coordinate) {
    const [o, cl, st] = [BigInt(c.open), BigInt(c.close), BigInt(c.step_ppb)];
    if ("ok" in c.expect) {
      ok++;
      assert.equal(settlementCoordinate(o, cl, st), BigInt(c.expect.ok));
      assert.equal(liveCoordinate(o, cl, st), BigInt(c.expect.ok));
      assert.equal(coordinateMicro(o, cl, st), BigInt(c.expect.ok), JSON.stringify(c));
    } else {
      assert.throws(() => settlementCoordinate(o, cl, st));
      assert.equal(liveCoordinate(o, cl, st), null);
      // The display formula is defined on positive prices; the settlement's
      // domain errors (|return| > 100 %, step bounds) are not reproduced as
      // values but its zero/negative-price errors are.
      if (o <= 0n || cl <= 0n) assert.equal(coordinateMicro(o, cl, st), null);
    }
  }
  assert.equal(ok, 8);
});

test("coordinate: truncation toward zero, sub-cell changes, no clipping, flat window", () => {
  assert.equal(coordinateMicro(1_000_000n, 999_999n, 1_000_000n), -1000n); // -1e-6 return at 0.1 % step = -0.001 cell
  assert.equal(coordinateMicro(3n, 2n, 1_000_000n), -333_333_333n); // trunc toward zero, not floor
  assert.equal(coordinateMicro(300_000_000n, 300_000_001n, 1_000_000n), 3n); // smaller than a cell, still exact
  assert.equal(coordinateMicro(100n, 1_000n, 400_000n), 22_500_000_000n); // 9x price: 22,500 cells, no clipping
  for (const p of [1n, 123_456_789n, 10n ** 15n]) assert.equal(coordinateMicro(p, p, 500_000n), 0n);
  assert.equal(returnPpbOf(200n, 199n), -5_000_000n);
  assert.equal(coordinateMicro(0n, 1n, 1n), null);
});

test("pairs: all 30 ordered pairs of the six certified assets resolve by asset id; identical and unknown are refused", () => {
  const rules = launchProfile();
  const ids = rules.assets.map((a) => a.assetId);
  assert.deepEqual(rules.assets.map((a) => a.ticker), ["BTC", "ETH", "SOL", "DOGE", "XRP", "BNB"]);
  let n = 0;
  for (const x of ids)
    for (const y of ids) {
      if (x === y) {
        assert.throws(() => resolvePair(rules, x, y), /identical/);
        continue;
      }
      const [ax, ay] = resolvePair(rules, x, y);
      assert.equal(ax.assetId, x);
      assert.equal(ay.assetId, y);
      assert.equal(ax.lazerFeedId, rules.assets.find((a) => a.assetId === x)!.lazerFeedId);
      n++;
    }
  assert.equal(n, 30);
  assert.throws(() => resolvePair(rules, 1, 7), /not in the bound rules/);
  // Order matters: (BTC, ETH) is not (ETH, BTC).
  assert.notDeepEqual(resolvePair(rules, 1, 2).map((a) => a.lazerFeedId), resolvePair(rules, 2, 1).map((a) => a.lazerFeedId));
});

// ------------------------------------------------------------ payload

function payload(p: { ts: bigint; channel?: number; feeds: { id: number; price: bigint; exp?: number; conf: bigint; upd: bigint; props?: number[] }[]; extra?: number }) {
  const b: number[] = [];
  const u32 = (v: number) => b.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
  const u64 = (v: bigint) => {
    for (let i = 0n; i < 8n; i++) b.push(Number((BigInt.asUintN(64, v) >> (8n * i)) & 255n));
  };
  u32(PYTH_PAYLOAD_MAGIC);
  u64(p.ts);
  b.push(p.channel ?? 3, p.feeds.length);
  for (const f of p.feeds) {
    u32(f.id);
    const props = f.props ?? [0, 4, 5, 12];
    b.push(props.length);
    for (const id of props) {
      b.push(id);
      if (id === 0) u64(f.price);
      else if (id === 4) b.push((f.exp ?? -8) & 255, ((f.exp ?? -8) >> 8) & 255);
      else if (id === 5) u64(f.conf);
      else if (id === 12) (b.push(1), u64(f.upd));
    }
  }
  for (let i = 0; i < (p.extra ?? 0); i++) b.push(0);
  return Uint8Array.from(b);
}

test("payload: parse mirrors the program (exact layout, fail closed)", () => {
  const ts = 1_797_436_468_000_000n;
  const good = payload({ ts, feeds: [{ id: 1, price: 8_700_000_000_000n, conf: 1_000_000n, upd: ts - 150_000n }, { id: 6, price: 15_000_000_000n, conf: 100_000n, upd: ts - 50_000n }] });
  const p = parsePythPayload(good);
  assert.equal(p.timestampUs, ts);
  assert.equal(p.channel, 3);
  assert.deepEqual(p.feeds.map((f) => [f.feedId, f.price, f.exponent]), [[1, 8_700_000_000_000n, -8], [6, 15_000_000_000n, -8]]);
  const bad = (x: Uint8Array, code: string) => assert.throws(() => parsePythPayload(x), (e: unknown) => e instanceof PayloadError && e.code === code);
  bad(good.slice(0, good.length - 1), "InvalidOracleProof");
  bad(payload({ ts, feeds: [{ id: 1, price: 1n, conf: 0n, upd: ts }, { id: 6, price: 1n, conf: 0n, upd: ts }], extra: 1 }), "InvalidOracleProof");
  bad(payload({ ts, feeds: [{ id: 1, price: 1n, conf: 0n, upd: ts }] }), "WrongFeed");
  bad(payload({ ts, feeds: [{ id: 1, price: 1n, conf: 0n, upd: ts, props: [0, 4, 5] }, { id: 6, price: 1n, conf: 0n, upd: ts }] }), "InvalidOracleProof");
  bad(payload({ ts, feeds: [{ id: 1, price: 1n, conf: 0n, upd: ts, props: [0, 0, 4, 5, 12] }, { id: 6, price: 1n, conf: 0n, upd: ts }] }), "InvalidOracleProof");
  const wrongMagic = good.slice();
  wrongMagic[0] = wrongMagic[0]! ^ 1;
  bad(wrongMagic, "InvalidOracleProof");
});

test("payload: boundary checks mirror check_payload (timestamp, order by asset id, exponent, staleness, confidence)", () => {
  const rules = launchProfile();
  const ts = 1_797_436_468_000_000n;
  const mk = (f: Partial<{ x: number; y: number; ts: bigint; upd: bigint; conf: bigint; exp: number; ch: number; price: bigint }> = {}) =>
    parsePythPayload(payload({ ts: f.ts ?? ts, channel: f.ch, feeds: [
      { id: f.x ?? 6, price: f.price ?? 15_000_000_000n, exp: f.exp, conf: f.conf ?? 1_000_000n, upd: f.upd ?? ts - 100_000n },
      { id: f.y ?? 13, price: 18_000_000n, conf: 1_000n, upd: ts - 100_000n },
    ] }));
  // SOL (asset 3, feed 6) on X, DOGE (asset 4, feed 13) on Y.
  checkBoundaryPayload(rules, mk(), ts, 3, 4);
  const code = (f: () => void) => {
    try {
      f();
      return null;
    } catch (e) {
      return (e as PayloadError).code;
    }
  };
  assert.equal(code(() => checkBoundaryPayload(rules, mk(), ts + 1n, 3, 4)), "WrongTimestamp");
  assert.equal(code(() => checkBoundaryPayload(rules, mk(), ts, 4, 3)), "WrongFeed", "Y/X order is significant");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ exp: -6 }), ts, 3, 4)), "InvalidPrice");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ upd: ts - 2_000_001n }), ts, 3, 4)), "StalePrice");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ upd: ts + 1n }), ts, 3, 4)), "StalePrice");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ conf: 150_000_001n }), ts, 3, 4)), "BadConfidence");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ ch: 1 }), ts, 3, 4)), "InvalidOracleProof");
  assert.equal(code(() => checkBoundaryPayload(rules, mk({ price: 0n }), ts, 3, 4)), "InvalidPrice");
});

// ------------------------------------------------------------ tick contract

const EXAMPLES = JSON.parse(readFileSync(new URL("../../contracts/examples/market-tick.json", import.meta.url), "utf8"));
const sampleTick = (over: Partial<MarketTickV2> = {}): MarketTickV2 => ({ ...structuredClone(EXAMPLES.live), ...over });

test("tick: every frozen example validates", () => {
  for (const k of ["live", "baseline_pending", "verified_close"]) assert.equal(validateMarketTick(EXAMPLES[k]), null, k);
});

test("tick: the frozen sample validates; contract violations are rejected", () => {
  assert.equal(validateMarketTick(sampleTick()), null);
  assert.equal(validateMarketTick(sampleTick({ baseline: { status: "provisional", payload_sha256: "ab".repeat(32), evidence_pubkey: null, confirmed_slot: null } })), null);
  const pend = sampleTick({ quality: "BASELINE_PENDING", baseline: { status: "pending", payload_sha256: null, evidence_pubkey: null, confirmed_slot: null } });
  assert.match(validateMarketTick(pend)!, /coordinate/);
  assert.equal(validateMarketTick({ ...pend, x: { ...pend.x, coordinate: null, return_ppb: null }, y: { ...pend.y, coordinate: null, return_ppb: null } }), null);
  assert.equal(validateMarketTick({ ...sampleTick(), wallet: "x" }), "unexpected field");
  assert.equal(validateMarketTick(sampleTick({ topic: "market:18" })), "topic");
  assert.equal(validateMarketTick(sampleTick({ sequence: "-1" })), "identity numbers");
  assert.equal(validateMarketTick(sampleTick({ y: sampleTick().x })), "identical assets");
  assert.match(validateMarketTick(sampleTick({ quality: "VERIFIED_CLOSE" }))!, /close/);
  const leaky = sampleTick({ quality_reasons: ['{"selection":[40]}'] });
  assert.equal(validateMarketTick(leaky), null, "reasons are opaque strings");
  assert.equal(validateMarketTick({ ...sampleTick(), x: { ...sampleTick().x, owner: "x" } } as unknown), "axis fields");
});

test("feed: duplicates, reversed, other-round and cross-epoch ticks", () => {
  const f = new MarketFeed("17");
  let clock = 1_000;
  const t = (seq: string, epoch = "epochAAAA", round = "17") => sampleTick({ sequence: seq, epoch, round_id: round, topic: `market:${round}`, timing: { ...sampleTick().timing, server_time_ms: clock++ } });
  assert.equal(f.offer(t("5")), "accepted");
  assert.equal(f.offer(t("5")), "duplicate");
  assert.equal(f.offer(t("4")), "older");
  assert.equal(f.offer(t("9", "epochAAAA", "18")), "other_round");
  assert.equal(f.offer(t("6")), "accepted");
  assert.equal(f.offer(t("1", "epochBBBB")), "epoch_reset", "gateway restart: new epoch resets");
  assert.equal(f.offer(t("2", "epochBBBB")), "accepted");
  assert.equal(f.offer(t("7", "epochAAAA")), "older", "a delayed tick of a retired epoch is never applied");
  const stale = sampleTick({ sequence: "1", epoch: "epochCCCC", timing: { ...sampleTick().timing, server_time_ms: 5 } });
  assert.equal(f.offer(stale), "older", "an unknown epoch older on the server clock is refused");
  assert.equal(f.offer({ ...t("8"), type: "x" }), "invalid");
  assert.equal(f.latest?.sequence, "2");
  assert.equal(f.latest?.epoch, "epochBBBB");
  assert.deepEqual(f.counts, { accepted: 4, duplicate: 1, older: 3, other_round: 1, invalid: 1, epoch_reset: 1 });
});

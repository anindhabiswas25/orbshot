// ORB-LAB-001 §B: the V2 orb. Baseline pending → no coordinate; provisional
// and chain-confirmed baselines; mismatch; stale and unavailable; freeze at
// t_end; verified close only from chain; duplicates and reversals dropped;
// identical inputs give identical outputs (two players and an observer).
import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinateMicro, launchProfile, resolvePair, validateMarketTick } from "@orbshot/sdk/v2";
import { exponentsOf, FeedBook, parseStream, RoundOrb, type FeedObs } from "../src/v2/orb.ts";

const rules = launchProfile();
const T0 = 1_797_436_468n;
const meta = (status = "SCHEDULED") => ({
  cluster: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", programId: "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig", roundId: 17n,
  roundPubkey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", rulesHash: "ab".repeat(32), status, t0: T0, tLock: T0 + 12n, tEnd: T0 + 18n,
  assets: resolvePair(rules, 3, 4), // SOL (feed 6) on X, DOGE (feed 13) on Y
});
const ms = (s: bigint, plus = 0) => Number(s) * 1000 + plus;
const obs = (feedId: number, price: bigint, atMs: number, conf = 1_000n): FeedObs => ({ feedId, price, exponent: -8, confidence: conf, sourceUs: BigInt(atMs) * 1000n, publishUs: BigInt(atMs) * 1000n, receivedMs: atMs + 30 });

function setup() {
  const book = new FeedBook(exponentsOf(rules));
  const orb = new RoundOrb(meta());
  return { book, orb };
}

test("pre-start and BASELINE_PENDING carry no coordinate; a verified baseline gives the settlement's integer coordinate", () => {
  const { book, orb } = setup();
  book.offer(obs(6, 15_000_000_000n, ms(T0, -500)));
  book.offer(obs(13, 18_000_000n, ms(T0, -500)));
  let t = orb.tick(book, ms(T0, -400), "epoch0001", 1n);
  assert.equal(validateMarketTick(t), null);
  assert.equal(t.phase, "PRE_START");
  assert.equal(t.x.coordinate, null);
  assert.equal(t.x.price, "15000000000", "a real price point reaches the client before anyone picks");
  book.offer(obs(6, 15_027_000_000n, ms(T0, 100)));
  book.offer(obs(13, 17_999_000n, ms(T0, 100)));
  t = orb.tick(book, ms(T0, 150), "epoch0001", 2n);
  assert.equal(t.quality, "BASELINE_PENDING");
  assert.equal(t.x.coordinate, null);
  assert.equal(t.y.coordinate, null);
  assert.equal(validateMarketTick(t), null);
  orb.baseline = { status: "provisional", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "cd".repeat(32), evidencePubkey: null, confirmedSlot: null };
  t = orb.tick(book, ms(T0, 200), "epoch0001", 3n);
  assert.equal(t.quality, "LIVE");
  assert.equal(t.baseline.status, "provisional");
  assert.equal(t.x.coordinate, String(coordinateMicro(15_000_000_000n, 15_027_000_000n, 700_000n)));
  assert.equal(t.y.coordinate, String(coordinateMicro(18_000_000n, 17_999_000n, 900_000n)));
  assert.equal(validateMarketTick(t), null);
  orb.baseline = { status: "chain_confirmed", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "cd".repeat(32), evidencePubkey: meta().roundPubkey, confirmedSlot: 5n };
  t = orb.tick(book, ms(T0, 250), "epoch0001", 4n);
  assert.equal(t.baseline.status, "chain_confirmed");
  assert.equal(t.baseline.confirmed_slot, "5");
});

test("baseline mismatch withdraws the coordinate (UNAVAILABLE)", () => {
  const { book, orb } = setup();
  book.offer(obs(6, 15_000_000_000n, ms(T0, 100)));
  book.offer(obs(13, 18_000_000n, ms(T0, 100)));
  orb.baseline = { status: "mismatch", prices: [1n, 1n], payloadSha256: "cd".repeat(32), evidencePubkey: meta().roundPubkey, confirmedSlot: 5n };
  const t = orb.tick(book, ms(T0, 200), "epoch0001", 1n);
  assert.equal(t.quality, "UNAVAILABLE");
  assert.deepEqual(t.quality_reasons, ["baseline_mismatch"]);
  assert.equal(t.x.coordinate, null);
});

test("feed stops: STALE (last observation kept, visible) then UNAVAILABLE (withdrawn); clock keeps running", () => {
  const { book, orb } = setup();
  orb.baseline = { status: "chain_confirmed", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "cd".repeat(32), evidencePubkey: meta().roundPubkey, confirmedSlot: 5n };
  book.offer(obs(6, 15_001_000_000n, ms(T0, 1000)));
  book.offer(obs(13, 18_000_000n, ms(T0, 1000)));
  assert.equal(orb.tick(book, ms(T0, 1100), "e0000001", 1n).quality, "LIVE");
  const stale = orb.tick(book, ms(T0, 2500), "e0000001", 2n);
  assert.equal(stale.quality, "STALE");
  assert.notEqual(stale.x.coordinate, null);
  assert.equal(stale.freshness.stale, true);
  const gone = orb.tick(book, ms(T0, 7000), "e0000001", 3n);
  assert.equal(gone.quality, "UNAVAILABLE");
  assert.equal(gone.x.coordinate, null);
  assert.equal(gone.phase, "PICKING");
  assert.equal(validateMarketTick(gone), null);
});

test("duplicates and reversed updates are dropped; nothing is interpolated", () => {
  const book = new FeedBook(exponentsOf(rules));
  assert.equal(book.offer(obs(6, 100n, 1000)), true);
  assert.equal(book.offer(obs(6, 101n, 1000)), false);
  assert.equal(book.offer(obs(6, 99n, 900)), false);
  assert.equal(book.offer({ ...obs(6, 99n, 1100), exponent: -6 }), false, "unexpected exponent");
  assert.equal(book.offer(obs(99, 1n, 1200)), false, "feed outside the rules");
  assert.deepEqual(book.dropped, { duplicate: 1, older: 1, invalid: 2 });
  assert.equal(book.get(6)!.price, 100n);
});

test("t_end freezes the last pre-boundary observation (VERIFYING_RESULT); VERIFIED_CLOSE only from chain evidence", () => {
  const { book, orb } = setup();
  orb.baseline = { status: "chain_confirmed", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "cd".repeat(32), evidencePubkey: meta().roundPubkey, confirmedSlot: 5n };
  book.offer(obs(6, 15_010_000_000n, ms(T0, 17_900)));
  book.offer(obs(13, 18_010_000n, ms(T0, 17_900)));
  // The gateway freezes before a post-boundary update enters the book.
  orb.freeze(book);
  book.offer(obs(6, 16_000_000_000n, ms(T0, 18_100)));
  const v = orb.tick(book, ms(T0, 18_200), "e0000001", 1n);
  assert.equal(v.phase, "VERIFYING");
  assert.equal(v.quality, "VERIFYING_RESULT");
  assert.equal(v.x.price, "15010000000", "frozen value, not the post-t_end price");
  assert.equal(v.close, null);
  const cx = coordinateMicro(15_000_000_000n, 15_012_000_000n, 700_000n)!;
  const cy = coordinateMicro(18_000_000n, 18_020_000n, 900_000n)!;
  orb.meta = { ...orb.meta, status: "SETTLING" };
  orb.setClose({ prices: [15_012_000_000n, 18_020_000n], xy: [cx, cy], payloadSha256: "ef".repeat(32), evidencePubkey: meta().roundPubkey, slot: 9n });
  const c = orb.tick(book, ms(T0, 21_000), "e0000001", 2n);
  assert.equal(c.quality, "VERIFIED_CLOSE");
  assert.equal(c.source, "signed_close");
  assert.equal(c.x.coordinate, cx.toString());
  assert.equal(c.close?.confirmed_slot, "9");
  assert.equal(orb.closeCheck?.equal, true, "independent recomputation equals the program's x, y");
  assert.equal(validateMarketTick(c), null);
});

test("cancelled round: UNAVAILABLE, no coordinate", () => {
  const { book, orb } = setup();
  book.offer(obs(6, 15_000_000_000n, ms(T0, 100)));
  book.offer(obs(13, 18_000_000n, ms(T0, 100)));
  orb.meta = { ...orb.meta, status: "CANCELLED" };
  const t = orb.tick(book, ms(T0, 200), "e0000001", 1n);
  assert.equal(t.phase, "CANCELLED");
  assert.equal(t.quality, "UNAVAILABLE");
  assert.equal(t.x.coordinate, null);
});

test("two players and an observer at the same sequence see byte-identical ticks (pure function of inputs)", () => {
  const mk = () => {
    const { book, orb } = setup();
    orb.baseline = { status: "chain_confirmed", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "cd".repeat(32), evidencePubkey: meta().roundPubkey, confirmedSlot: 5n };
    book.offer(obs(6, 15_003_000_000n, ms(T0, 500)));
    book.offer(obs(13, 17_990_000n, ms(T0, 500)));
    return orb.tick(book, ms(T0, 600), "e0000001", 7n);
  };
  assert.equal(JSON.stringify(mk()), JSON.stringify(mk()));
});

test("Pyth stream parse keeps confidence and publish time; malformed feeds are dropped, never filled", () => {
  const m = { type: "streamUpdated", subscriptionId: 1, parsed: { timestampUs: "1797436468200000", priceFeeds: [
    { priceFeedId: 6, price: "15000000000", exponent: -8, confidence: 120000, feedUpdateTimestamp: 1797436468150000 },
    { priceFeedId: 13, price: "x", exponent: -8, feedUpdateTimestamp: 1797436468150000 },
    { priceFeedId: 1, price: "1", exponent: -8 },
  ] } };
  const out = parseStream(m, 5);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { feedId: 6, price: 15_000_000_000n, exponent: -8, sourceUs: 1797436468150000n, publishUs: 1797436468200000n, receivedMs: 5, confidence: 120000n });
  assert.deepEqual(parseStream({ type: "subscribed" }, 1), []);
});

test("followed after t_end (gateway restart in settlement): VERIFYING_RESULT without a coordinate, never a point from post-boundary prices", () => {
  const book = new FeedBook(exponentsOf(rules));
  const orb = new RoundOrb(meta("SETTLING"));
  orb.baseline = { status: "chain_confirmed", prices: [15_000_000_000n, 18_000_000n], payloadSha256: "00".repeat(32), evidencePubkey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", confirmedSlot: 1n };
  // Only post-boundary prices are in the book (a moved market).
  book.offer(obs(6, 16_000_000_000n, ms(T0, 25_000)));
  book.offer(obs(13, 19_000_000n, ms(T0, 25_000)));
  orb.followedLate();
  const t = orb.tick(book, Number(orb.meta.tEnd) * 1000 + 30_000, "epoch0001", 1n);
  assert.equal(t.phase, "VERIFYING");
  assert.equal(t.quality, "VERIFYING_RESULT");
  assert.equal(t.x.coordinate, null);
  assert.equal(t.y.coordinate, null);
  assert.equal(validateMarketTick(t), null);
});

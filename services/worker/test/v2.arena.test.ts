// ORB-ENG-004 arena scheduler: queue policy (§2.2), admission budget
// (§2.1), fenced leadership, offer uniqueness, ORE binding uniqueness and
// the replay barrier (§4.4), against real Postgres.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { admissionWindow, allocate, deploySafe, requiredSlots, U64_MAX, type Candidate } from "../src/v2/allocator.ts";
import {
  abandonRound, acquireLease, expireOffers, Fenced, joinQueue, leaveQueue, myTicket, offerFor, openSigning, publishResults, QueueError,
  reconcileRoster, replay, setPhase,
} from "../src/v2/arena.ts";
import { since } from "../src/v2/outbox.ts";
import { phaseOf } from "../src/v2/scheduler.ts";
import type { Db } from "../src/db.ts";
import { hasDb, testDb } from "./helpers.ts";

// ------------------------------------------------------------------ pure policy

const W = Array.from({ length: 40 }, () => Keypair.generate().publicKey.toBase58());
const fresh = (i: number): Candidate => ({ ticketId: `f${i}`, wallet: W[i]!, seq: BigInt(100 + i), replay: false, consecutive: 0, lastAdmittedAt: null });
const again = (i: number, consecutive: number, last = 1000): Candidate => ({ ticketId: `r${i}`, wallet: W[20 + i]!, seq: BigInt(10 + i), replay: true, consecutive, lastAdmittedAt: last });

test("allocator: no contention admits everyone, FIFO then replayers", () => {
  const a = allocate([again(0, 1), fresh(1), fresh(0)], 20);
  assert.deepEqual(a.offered.map((c) => c.ticketId), ["f0", "f1", "r0"]);
  assert.equal(a.displaced.length + a.waiting.length, 0);
});

test("allocator: contention reserves five seats for the oldest waiting wallets", () => {
  const reps = Array.from({ length: 20 }, (_, i) => again(i, 1 + (i % 4), 1000 + i));
  const news = Array.from({ length: 8 }, (_, i) => fresh(i));
  const a = allocate([...reps, ...news], 20);
  assert.equal(a.offered.length, 20);
  assert.deepEqual(a.offered.filter((c) => !c.replay).map((c) => c.ticketId), ["f0", "f1", "f2", "f3", "f4"], "exactly five oldest fresh");
  assert.equal(a.displaced.length, 5, "five replayers rotate out");
  // The longest streaks rotate out first.
  assert.ok(a.displaced.every((d) => d.consecutive === 4));
  assert.deepEqual(a.waiting.map((c) => c.ticketId), ["f5", "f6", "f7"]);
});

test("allocator: fewer than five fresh → replayers fill; surplus returns to FIFO", () => {
  const reps = Array.from({ length: 19 }, (_, i) => again(i, 1));
  const a = allocate([...reps, fresh(0), fresh(1)], 20);
  assert.equal(a.offered.filter((c) => !c.replay).length, 2);
  assert.equal(a.offered.filter((c) => c.replay).length, 18);
  assert.equal(a.displaced.length, 1);
  const b = allocate([again(0, 1), again(1, 1), ...Array.from({ length: 25 }, (_, i) => fresh(i))], 20);
  assert.equal(b.offered.filter((c) => c.replay).length, 2, "replayers keep places that fresh wallets cannot take under the reserve");
  assert.equal(b.waiting.length, 7);
});

test("allocator: ties break by oldest prior admission, then wallet bytes", () => {
  const x = again(0, 2, 500);
  const y = again(1, 2, 900);
  // 6 seats, 5 reserved for fresh wallets: exactly one replayer keeps a place.
  const a = allocate([x, y, ...Array.from({ length: 5 }, (_, i) => fresh(i))], 6);
  assert.deepEqual(a.displaced.map((d) => d.ticketId), ["r0"], "older admission rotates out first");
  const p = { ...again(2, 2, 700) };
  const q = { ...again(3, 2, 700) };
  const r = allocate([p, q, ...Array.from({ length: 5 }, (_, i) => fresh(i))], 6);
  // Equal streak and admission time: the larger wallet bytes rotate out.
  const bytes = (w: string) => Buffer.from(new PublicKey(w).toBytes());
  const larger = Buffer.compare(bytes(p.wallet), bytes(q.wallet)) > 0 ? p : q;
  assert.deepEqual(r.displaced.map((d) => d.ticketId), [larger.ticketId]);
  assert.deepEqual(allocate([q, p, ...Array.from({ length: 5 }, (_, i) => fresh(i))], 6).displaced[0]!.ticketId, r.displaced[0]!.ticketId, "order-independent");
});

test("admission budget and deploy guard (§2.1)", () => {
  const b = { preparationS: 10, marketFinalizeS: 8, mappingReadyS: 6, deployBatchS: 8, retryAllowanceS: 6, fastSlotS: 0.4, guardSlots: 8n };
  // (15 + 10 + 18 + max(8,6) + 8 + 6) / 0.4 = 162.5 → 163 + 8
  assert.equal(requiredSlots(b), 171n);
  assert.equal(requiredSlots(b, 20), 58n, "recalculated with remaining work");
  assert.deepEqual(admissionWindow({ endSlot: U64_MAX }, 1n, 171n).ok, false, "unset end slot has no countdown");
  assert.equal((admissionWindow({ endSlot: U64_MAX }, 1n, 171n) as any).reason, "BOARD_UNSET");
  assert.equal(admissionWindow({ endSlot: 1000n }, 829n, 171n).ok, true);
  assert.equal((admissionWindow({ endSlot: 1000n }, 830n, 171n) as any).reason, "ORE_WINDOW_UNSAFE");
  assert.equal(deploySafe({ endSlot: 1000n }, 991n, 8n), true);
  assert.equal(deploySafe({ endSlot: 1000n }, 992n, 8n), false);
});

test("phase mapping follows chain status", () => {
  assert.equal(phaseOf("OPEN", false, false).phase, "signing");
  assert.equal(phaseOf("FINALIZED", false, true).phase, "awaiting_ore");
  assert.equal(phaseOf("FINALIZED", true, true).phase, "settling");
  assert.equal(phaseOf("CANCELLED", false, false).phase, "settling", "cancelled before deploy needs no ORE outcome");
});

// ------------------------------------------------------------------ database

let db: Db;
const key = { cluster: "testnet-genesis", programId: "EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N" };
before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

test("lease: one leader; takeover after expiry bumps the fencing epoch", { skip: !hasDb }, async () => {
  const e1 = await acquireLease(db, key, "w1", 200);
  assert.ok(e1);
  assert.equal(await acquireLease(db, key, "w2", 200), null, "second worker cannot lead");
  assert.equal(await acquireLease(db, key, "w1", 200), e1, "renewal keeps the epoch");
  await new Promise((r) => setTimeout(r, 250));
  const e2 = await acquireLease(db, key, "w2", 60_000);
  assert.ok(e2 && BigInt(e2) > BigInt(e1!), "takeover increments the epoch");
  // The paused former leader is fenced out of every scheduling write.
  await assert.rejects(setPhase(db, key, e1!, "paused"), Fenced);
  await setPhase(db, key, e2!, "waiting", "INSUFFICIENT_DEMAND");
});

test("queue: one active ticket per wallet, presence, leave", { skip: !hasDb }, async () => {
  const w = W[0]!;
  const t1 = await joinQueue(db, key, w);
  const t2 = await joinQueue(db, key, w, { extras: 2 });
  assert.equal(t1.ticket_id, t2.ticket_id, "idempotent join");
  assert.equal(t2.extras_preference, 2);
  await assert.rejects(joinQueue(db, key, w, { extras: 4 }), (e: QueueError) => e.code === "INVALID_REQUEST");
  assert.equal(t2.rank, 1);
  assert.ok(await leaveQueue(db, key, w));
  assert.equal((await myTicket(db, key, w))!.state, "left");
  const t3 = await joinQueue(db, key, w);
  assert.notEqual(t3.ticket_id, t1.ticket_id, "rejoin goes to the tail with a new ticket");
  await leaveQueue(db, key, w);
});

test("signing: offers per seat, binding unique per ORE round, expiry, chain wins, barrier, replay", { skip: !hasDb }, async () => {
  const epoch = (await acquireLease(db, key, "w2", 60_000))!;
  const players = W.slice(1, 5);
  for (const w of players) await joinQueue(db, key, w);
  await assert.rejects(replay(db, key, W[1]!), (e: QueueError) => e.code === "SETTLEMENT_PENDING", "no replay before any result");

  const o = await openSigning(db, key, epoch, { roundId: 7n, officialRound: 509207n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20, offerSeconds: 1 });
  assert.equal(o.offers.length, 4);
  assert.deepEqual(o.offers.map((x) => x.seat), [0, 1, 2, 3]);
  assert.equal(new Set(o.offers.map((x) => x.nonce)).size, 4, "unique grant nonces");
  await assert.rejects(
    openSigning(db, key, epoch, { roundId: 8n, officialRound: 509207n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20 }),
    /still active/,
    "a second active round is refused",
  );
  // DB uniqueness: the same seat cannot be offered twice, nor an ORE round bound twice.
  await assert.rejects(
    db.query(`insert into offers (id, cluster, program_id, round_id, ticket_id, wallet, seat, grant_nonce, state, expires_at, epoch)
              select gen_random_uuid(), cluster, program_id, round_id, ticket_id, 'x', seat, 1, 'offered', now(), epoch from offers where seat = 0 limit 1`),
    /offers_active_seat/,
  );
  await assert.rejects(
    db.query(`insert into arena_rounds (cluster, program_id, round_id, official_round, rules_hash, epoch, offer_deadline, deploy_before_slot)
              values ($1,$2,99,509207,'x',1,now(),1)`, [key.cluster, key.programId]),
    /arena_rounds_official/,
  );

  // Offer access is owner-only.
  await assert.rejects(offerFor(db, key, o.offers[0]!.offerId, W[2]!), (e: QueueError) => e.code === "FORBIDDEN");
  const mine = await offerFor(db, key, o.offers[0]!.offerId, o.offers[0]!.wallet);
  assert.equal(String(mine.official_round), "509207");

  // Three wallets fund on chain; the fourth lets the offer lapse.
  const funded = o.offers.slice(0, 3).map((x) => x.wallet);
  const rec = await reconcileRoster(db, key, 7n, funded);
  assert.equal(rec.confirmed, 3);
  await new Promise((r) => setTimeout(r, 1100));
  const expired = await expireOffers(db, key, epoch, 7n);
  assert.deepEqual(expired, [o.offers[3]!.wallet]);
  assert.equal((await myTicket(db, key, o.offers[3]!.wallet))!.state, "waiting", "lapsed offer returns to the queue");
  // A late chain confirmation still wins over the expired row.
  const late = await reconcileRoster(db, key, 7n, [...funded, o.offers[3]!.wallet]);
  assert.equal(late.confirmed, 4);

  // Results only from finalized state, only for the active round.
  await assert.rejects(publishResults(db, key, epoch, 7n, {}, false), (e: QueueError) => e.code === "SETTLEMENT_PENDING");
  await publishResults(db, key, epoch, 7n, { kind: "FINALIZED" }, true);
  const ev = await since(db, "arena", 0n, null);
  const types = ev.map((e) => e.type);
  assert.ok(types.indexOf("arena.results") < types.indexOf("replay.available"), "finalized results precede replay.available");
  assert.ok(ev.every((e, i) => i === 0 || BigInt(e.sequence) > BigInt(ev[i - 1]!.sequence)), "monotonic per-topic sequence");

  // Replay: participants only, everyone together, streak carried.
  const t = await replay(db, key, funded[0]!, 1);
  assert.equal(t.replay, true);
  await assert.rejects(replay(db, key, W[30]!), (e: QueueError) => e.code === "FORBIDDEN");
  // Private events reach only their wallet.
  const priv = await since(db, `queue.me:${funded[0]}`, 0n, W[30]!);
  assert.equal(priv.length, 0);
  assert.ok((await since(db, `queue.me:${funded[0]}`, 0n, funded[0]!)).some((e) => e.type === "seat.offered"));

  // create_round failure path abandons cleanly without debits.
  const e2 = (await acquireLease(db, key, "w2", 60_000))!;
  for (const w of W.slice(5, 8)) await joinQueue(db, key, w);
  await openSigning(db, key, e2, { roundId: 8n, officialRound: 509208n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20 });
  await abandonRound(db, key, e2, 8n, "create_round rejected");
  assert.equal((await myTicket(db, key, W[5]!))!.state, "waiting");
});

test("settlement components: resolved rows are immutable", { skip: !hasDb }, async () => {
  await db.query(`insert into settlement_components (cluster, program_id, round_id, wallet, component, amount_paid, resolved) values ('c','p',1,'w','market',100,true)`);
  await assert.rejects(db.query(`update settlement_components set amount_paid = 200 where wallet='w'`), /immutable/);
  await db.query(`update settlement_components set commitment='finalized' where wallet='w'`);
  await assert.rejects(db.query(`update quotes set extras = 1`).then(() => db.query(`insert into quotes (quote_hash, offer_id, wallet, extras, max_debit, grant_max_debit, body, expires_at) values (repeat('a',64), (select id from offers limit 1), 'w', 0, 1, 2, '{}', now())`)), /grant_max_debit|check/);
});

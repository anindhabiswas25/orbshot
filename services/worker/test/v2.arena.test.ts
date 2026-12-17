// ORB-ENG-004 arena scheduler: queue policy (§2.2), admission budget
// (§2.1), fenced leadership, offer uniqueness, ORE binding uniqueness and
// the replay barrier (§4.4), against real Postgres.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { admissionWindow, allocate, deploySafe, RESERVED_FRESH, requiredSlots, U64_MAX, type Candidate } from "../src/v2/allocator.ts";
import {
  abandonRound, acquireLease, activateOffers, expireOffers, Fenced, joinQueue, leaveQueue, myTicket, offerFor, openSigning, publishResults, QueueError,
  reconcileRoster, replay, setPhase,
} from "../src/v2/arena.ts";
import { since } from "../src/v2/outbox.ts";
import { AUX_OUTCOME_MISSING, CAPTURE_OVERDUE_SLOTS, phaseOf, recoveryReason } from "../src/v2/scheduler.ts";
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

test("allocator: beta contention reserves exactly one seat for the oldest waiting wallet", () => {
  // Five replayers want back in, three fresh wallets wait: one fresh seat.
  const reps = Array.from({ length: 5 }, (_, i) => again(i, 1 + (i % 4), 1000 + i));
  const news = Array.from({ length: 3 }, (_, i) => fresh(i));
  const a = allocate([...reps, ...news], 5);
  assert.equal(RESERVED_FRESH, 1);
  assert.equal(a.offered.length, 5);
  assert.deepEqual(a.offered.filter((c) => !c.replay).map((c) => c.ticketId), ["f0"], "exactly the oldest fresh wallet");
  assert.equal(a.displaced.length, 1, "one replayer rotates out");
  assert.equal(a.displaced[0]!.consecutive, 4, "the longest streak rotates out first");
  assert.deepEqual(a.waiting.map((c) => c.ticketId), ["f1", "f2"], "the rest keep their FIFO place, free");
});

test("allocator: the sixth ready wallet keeps waiting; no reserve without contention", () => {
  const six = Array.from({ length: 6 }, (_, i) => fresh(i));
  const a = allocate(six, 5);
  assert.deepEqual(a.offered.map((c) => c.ticketId), ["f0", "f1", "f2", "f3", "f4"], "oldest ready first");
  assert.deepEqual(a.waiting.map((c) => c.ticketId), ["f5"], "sixth wallet queues, never charged");
  // No fresh wallet waiting: replayers fill every seat, surplus re-queues.
  const b = allocate(Array.from({ length: 7 }, (_, i) => again(i, 1, 100 + i)), 5);
  assert.equal(b.offered.length, 5);
  assert.equal(b.displaced.length, 2);
  // Fresh-only surplus beyond the reserved seat stays in FIFO behind replayers' kept places.
  const c = allocate([again(0, 1), again(1, 1), ...Array.from({ length: 9 }, (_, i) => fresh(i))], 5);
  assert.equal(c.offered.filter((x) => x.replay).length, 2, "replayers keep places beyond the single reserve");
  assert.deepEqual(c.offered.filter((x) => !x.replay).map((x) => x.ticketId), ["f0", "f1", "f2"]);
  assert.equal(c.waiting.length, 6);
  assert.throws(() => allocate(six, 21), /seats out of range/, "never above internal capacity 20");
});

test("allocator: capacity-20 (non-beta) profile still reserves one seat", () => {
  const reps = Array.from({ length: 20 }, (_, i) => again(i, 1 + (i % 4), 1000 + i));
  const a = allocate([...reps, ...Array.from({ length: 8 }, (_, i) => fresh(i))], 20);
  assert.equal(a.offered.length, 20);
  assert.deepEqual(a.offered.filter((c) => !c.replay).map((c) => c.ticketId), ["f0"]);
  assert.equal(a.displaced.length, 1);
});

test("allocator: ties break by oldest prior admission, then wallet bytes", () => {
  const x = again(0, 2, 500);
  const y = again(1, 2, 900);
  // 2 seats, 1 reserved for the fresh wallet: exactly one replayer keeps a place.
  const a = allocate([x, y, fresh(0)], 2);
  assert.deepEqual(a.displaced.map((d) => d.ticketId), ["r0"], "older admission rotates out first");
  const p = { ...again(2, 2, 700) };
  const q = { ...again(3, 2, 700) };
  const r = allocate([p, q, fresh(0)], 2);
  // Equal streak and admission time: the larger wallet bytes rotate out.
  const bytes = (w: string) => Buffer.from(new PublicKey(w).toBytes());
  const larger = Buffer.compare(bytes(p.wallet), bytes(q.wallet)) > 0 ? p : q;
  assert.deepEqual(r.displaced.map((d) => d.ticketId), [larger.ticketId]);
  assert.deepEqual(allocate([q, p, fresh(0)], 2).displaced[0]!.ticketId, r.displaced[0]!.ticketId, "order-independent");
});

test("admission budget and deploy guard (§2.1)", () => {
  const b = { preparationS: 10, marketFinalizeS: 8, mappingReadyS: 6, deployBatchS: 8, retryAllowanceS: 6, fastSlotS: 0.4, guardSlots: 8n };
  // Sequential: mapping is requested after FINALIZED. (15 + 10 + 18 + 8 + 6 + 8 + 6) / 0.4 = 177.5 → 178 + 8
  assert.equal(requiredSlots(b), 186n);
  assert.equal(requiredSlots({ ...b, mappingConcurrent: true }), 171n, "max only when concurrency is evidenced");
  // Seal landing (+1 s) and contention of 4 extra mining wallets at 0.5 s each (+2 s): 74 s / 0.4 = 185 + 8.
  assert.equal(requiredSlots({ ...b, sealS: 1, contentionPerWalletS: 0.5, miningWallets: 5 }), 193n);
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
  assert.equal(phaseOf("FINALIZED", false, false).phase, "awaiting_ore", "a normal result waits for the outcome even with no deployment");
  assert.equal(phaseOf("FINALIZED", false, false, true).phase, "settling", "devnet lab binds no official round");
});

test("RECOVERY: stalled, expired and uncertain rounds are classified; healthy ones are not", () => {
  const base = { status: "SCHEDULED", aux: 0, has: () => false, miningDeployed: 0n, officialRound: 10n, offerDeadline: 100n, prepDeadline: 200n, settleDeadline: 300n };
  const at = (unix: bigint, slot = 1_000n) => ({ unix, slot });
  const board = { roundId: 11n, startSlot: 1_000n };
  assert.equal(recoveryReason(base, at(300n), board), null, "at the settle deadline: still healthy");
  assert.equal(recoveryReason(base, at(301n), board), "SETTLEMENT_DEADLINE_PASSED");
  assert.equal(recoveryReason({ ...base, status: "OPEN" }, at(130n), board), null);
  assert.equal(recoveryReason({ ...base, status: "OPEN" }, at(131n), board), "LOBBY_SEAL_OVERDUE");
  assert.equal(recoveryReason({ ...base, status: "PREPARING" }, at(201n), board), "PREPARATION_EXPIRED");
  // Deployed, outcome not captured, the official round has reset.
  const fin = { ...base, status: "FINALIZED", miningDeployed: 5n };
  assert.equal(recoveryReason(fin, at(999n, 1_000n + CAPTURE_OVERDUE_SLOTS), board), null, "within the capture allowance");
  assert.equal(recoveryReason(fin, at(999n, 1_001n + CAPTURE_OVERDUE_SLOTS), board), "ORE_OUTCOME_CAPTURE_OVERDUE");
  assert.equal(recoveryReason(fin, at(999n, 1_000n), { roundId: 12n, startSlot: 1_000n }), "ORE_OUTCOME_CAPTURE_OVERDUE", "a further reset is overdue");
  assert.equal(recoveryReason(fin, at(999n, 5_000n), { roundId: 10n, startSlot: 0n }), null, "official round still running: awaiting_ore, not recovery");
  assert.equal(recoveryReason({ ...fin, has: () => true }, at(999n, 99_999n), board), null, "outcome captured");
  // Rules v3 / ORB-QA-003: a normal result needs the verified outcome even with zero deployments.
  assert.equal(recoveryReason({ ...fin, miningDeployed: 0n }, at(999n, 99_999n), board), "ORE_OUTCOME_CAPTURE_OVERDUE", "finalized with nothing deployed still needs the outcome");
  assert.equal(recoveryReason({ ...fin, status: "CANCELLED", miningDeployed: 0n }, at(999n, 99_999n), board), null, "cancelled before any deployment: no ORE dependency");
  assert.equal(recoveryReason({ ...fin, aux: AUX_OUTCOME_MISSING, has: () => true }, at(999n), board), "ORE_OUTCOME_MISSING");
  assert.equal(recoveryReason({ ...base, status: "UNKNOWN" }, at(0n), board), "UNKNOWN_ROUND_STATUS", "fail closed on unknown state");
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
  await setPhase(db, key, e2!, "recovery", "ORE_OUTCOME_CAPTURE_OVERDUE"); // migration 0008
  await assert.rejects(setPhase(db, key, e2!, "bogus"), /check constraint/, "unknown phases are refused");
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
  // The chain's next id is still 8: the retry takes the abandoned row over
  // (devnet lab 2026-12-17: a duplicate-key loop wedged the arena here).
  const again = await openSigning(db, key, e2, { roundId: 8n, officialRound: 509208n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20 });
  assert.ok(again.offers.length >= 3, "the waiting wallets are offered again");
  assert.equal((await db.query(`select state from arena_rounds where cluster=$1 and program_id=$2 and round_id=8`, [key.cluster, key.programId])).rows[0].state, "signing");
  // ...but a live row for the same id is never replaced.
  for (const w of W.slice(8, 10)) await joinQueue(db, key, w);
  await assert.rejects(openSigning(db, key, e2, { roundId: 8n, officialRound: 509209n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20 }), (e: QueueError) => e.code === "CONFLICT");
  // Chain wins over the retried attempt: reconciling the roster confirms each
  // wallet's latest offer and never revives the abandoned attempt's rows.
  await abandonRound(db, key, e2, 8n, "test cleanup");
  const retry = await openSigning(db, key, e2, { roundId: 8n, officialRound: 509208n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 20 });
  const r = await reconcileRoster(db, key, 8n, retry.offers.map((o) => o.wallet));
  assert.equal(r.confirmed, retry.offers.length);
  const live = (await db.query(`select count(*)::int n from offers where cluster=$1 and program_id=$2 and round_id=8 and state='confirmed'`, [key.cluster, key.programId])).rows[0].n;
  assert.equal(live, retry.offers.length);
  await abandonRound(db, key, e2, 8n, "test cleanup");
});

test("settlement components: resolved rows are immutable", { skip: !hasDb }, async () => {
  await db.query(`insert into settlement_components (cluster, program_id, round_id, wallet, component, amount_paid, resolved) values ('c','p',1,'w','market',100,true)`);
  await assert.rejects(db.query(`update settlement_components set amount_paid = 200 where wallet='w'`), /immutable/);
  await db.query(`update settlement_components set commitment='finalized' where wallet='w'`);
  await assert.rejects(db.query(`update quotes set extras = 1`).then(() => db.query(`insert into quotes (quote_hash, offer_id, wallet, extras, max_debit, grant_max_debit, body, expires_at) values (repeat('a',64), (select id from offers limit 1), 'w', 0, 1, 2, '{}', now())`)), /grant_max_debit|check/);
});

test("beta signing: five seats, allowlist enforced by the service, sixth wallet waits free", { skip: !hasDb }, async () => {
  const k2 = { cluster: "beta-genesis", programId: key.programId };
  const epoch = (await acquireLease(db, k2, "wb", 60_000))!;
  const ws = Array.from({ length: 7 }, () => Keypair.generate().publicKey.toBase58());
  for (const w of ws) await joinQueue(db, k2, w);
  const unlisted = ws[2]!;
  const listed = new Set(ws.filter((w) => w !== unlisted));
  // Too few allowlisted wallets: nothing is offered, the queue is untouched.
  await assert.rejects(
    openSigning(db, k2, epoch, { roundId: 1n, officialRound: 1n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 5, minPlayers: 2, allowlisted: async () => new Set([ws[0]!]) }),
    (e: QueueError) => e.code === "INSUFFICIENT_DEMAND",
  );
  assert.equal((await myTicket(db, k2, ws[0]!))!.state, "waiting");
  const o = await openSigning(db, k2, epoch, {
    roundId: 1n, officialRound: 1n, rulesHash: "ab".repeat(32), deployBeforeSlot: 900n, seats: 5, minPlayers: 2,
    allowlisted: async (cands) => new Set(cands.filter((w) => listed.has(w))),
  });
  assert.equal(o.offers.length, 5, "beta seat limit");
  assert.ok(!o.offers.some((x) => x.wallet === unlisted), "unlisted wallet is never offered a seat");
  assert.deepEqual(o.offers.map((x) => x.wallet), ws.filter((w) => w !== unlisted).slice(0, 5), "oldest ready first");
  const sixth = ws[6]!;
  assert.equal((await myTicket(db, k2, sixth))!.state, "waiting", "sixth allowlisted wallet keeps its free place");
  assert.equal((await myTicket(db, k2, unlisted))!.state, "waiting");
});

test("seat window (ORB-LAB-001 §A.5): offers are invisible until create_round confirms, then expire exactly at the on-chain deadline", { skip: !hasDb }, async () => {
  const k3 = { cluster: "window-genesis", programId: key.programId };
  const epoch = (await acquireLease(db, k3, "ww", 60_000))!;
  const ws = Array.from({ length: 6 }, () => Keypair.generate().publicKey.toBase58());
  for (const w of ws) await joinQueue(db, k3, w);
  const o = await openSigning(db, k3, epoch, { roundId: 3n, officialRound: 3n, rulesHash: "ab".repeat(32), deployBeforeSlot: 0n, seats: 5, minPlayers: 2, defer: true });
  assert.equal(o.offers.length, 5, "five seats");
  assert.equal((await myTicket(db, k3, ws[5]!))!.state, "waiting", "sixth ready wallet queues, free");
  // Pending: not delivered, not quotable, no event.
  assert.equal((await myTicket(db, k3, ws[0]!))!.offer, null);
  await assert.rejects(offerFor(db, k3, o.offers[0]!.offerId, ws[0]!), (e: QueueError) => e.code === "CONFLICT");
  assert.equal((await since(db, `queue.me:${ws[0]}`, 0n, ws[0]!)).filter((e) => e.type === "seat.offered").length, 0);
  // create_round confirmed: the chain's offer_deadline is the one deadline.
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 15);
  const a = await activateOffers(db, k3, epoch, 3n, deadline, 3n);
  assert.equal(a.activated, 5);
  const t = (await myTicket(db, k3, ws[0]!))!;
  assert.equal(new Date(t.offer!.expires_at).getTime(), Number(deadline) * 1000, "expires_at == on-chain offer_deadline");
  const ev = (await since(db, `queue.me:${ws[0]}`, 0n, ws[0]!)).filter((e) => e.type === "seat.offered");
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.payload.expires_at, new Date(Number(deadline) * 1000).toISOString());
  assert.equal((await activateOffers(db, k3, epoch, 3n, deadline, 3n)).activated, 0, "idempotent (leader restart)");
  assert.ok(await offerFor(db, k3, o.offers[0]!.offerId, ws[0]!));
  // An abandoned round expires pending offers too; nobody is debited.
  for (const w of ws.slice(0, 5)) await db.query(`update queue_tickets set state='waiting' where wallet=$1`, [w]);
  await db.query(`update arena_state set active_round_id=null where cluster=$1`, [k3.cluster]);
  await openSigning(db, k3, epoch, { roundId: 4n, officialRound: 4n, rulesHash: "ab".repeat(32), deployBeforeSlot: 0n, seats: 5, minPlayers: 2, defer: true }).catch(() => null);
  await abandonRound(db, k3, epoch, 4n, "create_round failed");
  const left = await db.query(`select count(*)::int n from offers where cluster=$1 and round_id=4 and state='pending'`, [k3.cluster]);
  assert.equal(left.rows[0].n, 0);
});

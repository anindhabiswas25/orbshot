// Arena scheduler state in Postgres (ORB-ENG-004 §2.2, §6.1, §6.3).
//
// Leadership: one row per (cluster, program, arena) carries a lease and a
// fencing `epoch`. Taking over an expired (or foreign) lease increments the
// epoch; every scheduling write runs `fence()` under `for update`, so a
// paused former leader whose lease lapsed can never write again, and a
// second worker cannot open a second active round.
//
// Money never depends on these rows: an offer is only a signed admission
// grant, and a confirmed on-chain entry wins over any row (reconcile()).

import { randomBytes, randomUUID } from "node:crypto";
import { inTx, type Db, type Tx } from "../db.ts";
import { allocate, type Candidate } from "./allocator.ts";
import { emit } from "./outbox.ts";

export interface ArenaKey {
  cluster: string;
  programId: string;
  arena?: number;
}
const k = (key: ArenaKey): [string, string, number] => [key.cluster, key.programId, key.arena ?? 0];

export class Fenced extends Error {
  constructor(readonly held: string, readonly current: string) {
    super(`fenced: epoch ${held} superseded by ${current}`);
  }
}
export class QueueError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
  }
}

export async function ensureArena(db: Db | Tx, key: ArenaKey) {
  await db.query(`insert into arena_state (cluster, program_id, arena) values ($1,$2,$3) on conflict do nothing`, k(key));
}

/**
 * Acquire or renew leadership. Returns the epoch to fence writes with, or
 * null if another live leader holds the lease.
 */
export async function acquireLease(db: Db, key: ArenaKey, leader: string, ttlMs: number): Promise<string | null> {
  await ensureArena(db, key);
  const r = await db.query(
    `update arena_state set
        epoch = case when leader = $4 and lease_until > now() then epoch else epoch + 1 end,
        leader = $4, lease_until = now() + ($5 || ' milliseconds')::interval, updated_at = now()
      where cluster = $1 and program_id = $2 and arena = $3
        and (leader is null or leader = $4 or lease_until is null or lease_until <= now())
      returning epoch`,
    [...k(key), leader, String(ttlMs)],
  );
  return r.rows[0]?.epoch ?? null;
}

export async function releaseLease(db: Db, key: ArenaKey, leader: string) {
  await db.query(`update arena_state set lease_until = now() where cluster=$1 and program_id=$2 and arena=$3 and leader=$4`, [...k(key), leader]);
}

/** Lock the arena row and verify the caller still holds `epoch`. */
export async function fence(c: Tx, key: ArenaKey, epoch: string) {
  const row = (await c.query(`select * from arena_state where cluster=$1 and program_id=$2 and arena=$3 for update`, k(key))).rows[0];
  if (!row) throw new Fenced(epoch, "none");
  if (String(row.epoch) !== String(epoch) || !row.lease_until || new Date(row.lease_until).getTime() <= Date.now()) {
    throw new Fenced(epoch, String(row.epoch));
  }
  return row;
}

export async function arenaState(db: Db | Tx, key: ArenaKey) {
  return (await db.query(`select * from arena_state where cluster=$1 and program_id=$2 and arena=$3`, k(key))).rows[0] ?? null;
}

// ------------------------------------------------------------------ queue

export interface TicketView {
  ticket_id: string;
  wallet: string;
  state: string;
  rank: number | null;
  ahead: number | null;
  presence_until: string;
  extras_preference: number;
  replay: boolean;
  offer: null | { offer_id: string; round_id: string; seat: number; expires_at: string; state: string };
}

async function view(c: Db | Tx, key: ArenaKey, t: any): Promise<TicketView> {
  let rank: number | null = null;
  if (t.state === "waiting") {
    const r = await c.query(
      `select count(*)::int as n from queue_tickets where cluster=$1 and program_id=$2 and arena=$3 and state='waiting' and presence_until > now() and seq < $4`,
      [...k(key), t.seq],
    );
    rank = r.rows[0].n + 1;
  }
  const offer = (
    await c.query(
      `select id, round_id, seat, expires_at, state from offers where ticket_id = $1 and state in ('offered','quoted','signed') order by created_at desc limit 1`,
      [t.id],
    )
  ).rows[0];
  return {
    ticket_id: String(t.id), wallet: t.wallet, state: t.state, rank, ahead: rank === null ? null : rank - 1,
    presence_until: new Date(t.presence_until).toISOString(), extras_preference: t.extras_preference, replay: t.replay,
    offer: offer ? { offer_id: offer.id, round_id: String(offer.round_id), seat: offer.seat, expires_at: new Date(offer.expires_at).toISOString(), state: offer.state } : null,
  };
}

/** Fund-free join; idempotent per wallet (returns the active ticket). */
export async function joinQueue(db: Db, key: ArenaKey, wallet: string, opts: { extras?: number; presenceS?: number; replay?: boolean } = {}) {
  const extras = opts.extras ?? 0;
  if (!Number.isInteger(extras) || extras < 0 || extras > 3) throw new QueueError("INVALID_REQUEST", "extras must be 0..3", 422);
  return inTx(db, async (c) => {
    await ensureArena(c, key);
    const presence = `${opts.presenceS ?? 60} seconds`;
    const existing = (
      await c.query(`select * from queue_tickets where cluster=$1 and program_id=$2 and arena=$3 and wallet=$4 and state in ('waiting','offered') for update`, [...k(key), wallet])
    ).rows[0];
    if (existing) {
      const t = (
        await c.query(`update queue_tickets set presence_until = now() + $2::interval, extras_preference = $3, updated_at = now() where id = $1 returning *`, [existing.id, presence, extras])
      ).rows[0];
      return view(c, key, t);
    }
    const prev = (
      await c.query(`select consecutive_rounds, last_admitted_at from queue_tickets where cluster=$1 and program_id=$2 and arena=$3 and wallet=$4 order by id desc limit 1`, [...k(key), wallet])
    ).rows[0];
    const t = (
      await c.query(
        `insert into queue_tickets (cluster, program_id, arena, wallet, state, presence_until, extras_preference, replay, consecutive_rounds, last_admitted_at)
         values ($1,$2,$3,$4,'waiting', now() + $5::interval, $6, $7, $8, $9) returning *`,
        [...k(key), wallet, presence, extras, !!opts.replay, opts.replay ? (prev?.consecutive_rounds ?? 0) : 0, prev?.last_admitted_at ?? null],
      )
    ).rows[0];
    await emit(c, { topic: `queue.me:${wallet}`, type: "queue.updated", privateTo: wallet, payload: { state: "waiting", ticket_id: String(t.id) } });
    return view(c, key, t);
  });
}

export async function myTicket(db: Db, key: ArenaKey, wallet: string): Promise<TicketView | null> {
  const t = (
    await db.query(`select * from queue_tickets where cluster=$1 and program_id=$2 and arena=$3 and wallet=$4 order by id desc limit 1`, [...k(key), wallet])
  ).rows[0];
  return t ? view(db, key, t) : null;
}

export async function heartbeat(db: Db, key: ArenaKey, wallet: string, presenceS = 60) {
  const r = await db.query(
    `update queue_tickets set presence_until = now() + $5::interval, updated_at = now()
      where cluster=$1 and program_id=$2 and arena=$3 and wallet=$4 and state in ('waiting','offered') returning *`,
    [...k(key), wallet, `${presenceS} seconds`],
  );
  if (!r.rows[0]) throw new QueueError("NOT_FOUND", "no active ticket", 404);
  return view(db, key, r.rows[0]);
}

/** Leave the queue. A signed/confirmed seat is unaffected (chain wins). */
export async function leaveQueue(db: Db, key: ArenaKey, wallet: string) {
  return inTx(db, async (c) => {
    const t = (
      await c.query(`update queue_tickets set state='left', updated_at=now() where cluster=$1 and program_id=$2 and arena=$3 and wallet=$4 and state in ('waiting','offered') returning *`, [...k(key), wallet])
    ).rows[0];
    if (t) await c.query(`update offers set state='declined', updated_at=now() where ticket_id=$1 and state in ('offered','quoted')`, [t.id]);
    return !!t;
  });
}

/**
 * Replay interest. Allowed only after the previous round's finalized result
 * (or full refund) was published, and only for its participants.
 */
export async function replay(db: Db, key: ArenaKey, wallet: string, extras = 0) {
  const a = await arenaState(db, key);
  if (!a || a.phase !== "results" || !a.replay_round_id) throw new QueueError("SETTLEMENT_PENDING", a?.blocking_reason ?? "replay opens after the finalized result");
  const was = await db.query(
    `select 1 from offers where cluster=$1 and program_id=$2 and round_id=$3 and wallet=$4 and state='confirmed'`,
    [key.cluster, key.programId, a.replay_round_id, wallet],
  );
  if (!was.rowCount) throw new QueueError("FORBIDDEN", "replay is for the previous round's participants; join the queue instead", 403);
  return joinQueue(db, key, wallet, { extras, replay: true });
}

// ------------------------------------------------------------------ rounds and offers

export interface OpenSigning {
  roundId: bigint;
  officialRound: bigint;
  rulesHash: string;
  deployBeforeSlot: bigint;
  seats: number;
  offerSeconds?: number;
  minPlayers?: number;
  /**
   * Service-side allowlist (the program checks it again at join): returns
   * the subset of wallets with an active on-chain entry. Unlisted wallets
   * are never offered a seat and keep waiting.
   */
  allowlisted?: (wallets: string[]) => Promise<Set<string>>;
  /**
   * Seat window (ORB-LAB-001 §A.5): create the offers 'pending' (not
   * delivered, not quotable) and deliver them with activateOffers() once
   * create_round is confirmed, with expires_at = the on-chain offer
   * deadline. The scheduler always defers; false keeps the direct form.
   */
  defer?: boolean;
}

/**
 * Open the 15 s signing window: bind the official round (unique), allocate
 * seats by policy and issue one offer per seat. Fenced; all-or-nothing.
 */
export async function openSigning(db: Db, key: ArenaKey, epoch: string, o: OpenSigning) {
  return inTx(db, async (c) => {
    const a = await fence(c, key, epoch);
    if (a.active_round_id) throw new QueueError("CONFLICT", `round ${a.active_round_id} is still active`);
    const cands = (
      await c.query(
        `select id, wallet, seq, replay, consecutive_rounds, last_admitted_at from queue_tickets
          where cluster=$1 and program_id=$2 and arena=$3 and state='waiting' and presence_until > now()
          order by seq for update skip locked`,
        k(key),
      )
    ).rows.map(
      (r): Candidate => ({
        ticketId: String(r.id), wallet: r.wallet, seq: BigInt(r.seq), replay: r.replay, consecutive: r.consecutive_rounds,
        lastAdmittedAt: r.last_admitted_at ? new Date(r.last_admitted_at).getTime() : null,
      }),
    );
    const listed = o.allowlisted ? await o.allowlisted(cands.map((c) => c.wallet)) : null;
    const eligible = listed ? cands.filter((c) => listed.has(c.wallet)) : cands;
    if (eligible.length < (o.minPlayers ?? 2)) throw new QueueError("INSUFFICIENT_DEMAND", `${eligible.length} ready allowlisted wallets`);
    const alloc = allocate(eligible, o.seats);
    // Deferred offers get their real deadline from chain at activation; until then they are invisible.
    const expires = new Date(Date.now() + ((o.offerSeconds ?? 15) + (o.defer ? 60 : 0)) * 1000);
    // An abandoned attempt (create_round never landed, state 'cancelled') leaves
    // the chain's next round id unused: the retry takes that row over. A live
    // row for this id is never replaced.
    const ins = await c.query(
      `insert into arena_rounds (cluster, program_id, round_id, official_round, rules_hash, epoch, offer_deadline, deploy_before_slot)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (cluster, program_id, round_id) do update
         set official_round = excluded.official_round, rules_hash = excluded.rules_hash, epoch = excluded.epoch,
             offer_deadline = excluded.offer_deadline, deploy_before_slot = excluded.deploy_before_slot, state = 'signing', created_at = now()
       where arena_rounds.state = 'cancelled'
       returning round_id`,
      [key.cluster, key.programId, o.roundId.toString(), o.officialRound.toString(), o.rulesHash, epoch, expires, o.deployBeforeSlot.toString()],
    );
    if (!ins.rows[0]) throw new QueueError("CONFLICT", `round ${o.roundId} already has a live arena row`, 409);
    const offers: { offerId: string; wallet: string; seat: number; nonce: bigint; ticketId: string }[] = [];
    for (const [seat, cand] of alloc.offered.entries()) {
      const nonce = randomBytes(8).readBigUInt64LE() & ((1n << 63n) - 1n);
      const offerId = randomUUID();
      await c.query(
        `insert into offers (id, cluster, program_id, round_id, ticket_id, wallet, seat, grant_nonce, state, expires_at, epoch)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [offerId, key.cluster, key.programId, o.roundId.toString(), cand.ticketId, cand.wallet, seat, nonce.toString(), o.defer ? "pending" : "offered", expires, epoch],
      );
      await c.query(`update queue_tickets set state='offered', updated_at=now() where id=$1`, [cand.ticketId]);
      if (!o.defer) await emit(c, {
        topic: `queue.me:${cand.wallet}`, type: "seat.offered", privateTo: cand.wallet, roundId: o.roundId,
        payload: { offer_id: offerId, seat, expires_at: expires.toISOString(), official_round_id: o.officialRound.toString() },
      });
      offers.push({ offerId, wallet: cand.wallet, seat, nonce, ticketId: cand.ticketId });
    }
    for (const d of alloc.displaced) await c.query(`update queue_tickets set seq = nextval('queue_seq'), updated_at=now() where id=$1`, [d.ticketId]);
    await c.query(
      `update arena_state set phase='signing', active_round_id=$4::numeric, next_round_id=greatest(next_round_id, $4::numeric + 1), blocking_reason=null, updated_at=now()
        where cluster=$1 and program_id=$2 and arena=$3`,
      [...k(key), o.roundId.toString()],
    );
    await c.query(`insert into audit_events (actor, action, target, epoch, detail) values ($1,'open_signing',$2,$3,$4)`, [
      a.leader, o.roundId.toString(), epoch, JSON.stringify({ official_round: o.officialRound.toString(), seats: offers.length }),
    ]);
    if (!o.defer) await emit(c, { topic: "arena", type: "round.offering", roundId: o.roundId, stage: "signing", payload: { seats: offers.length, offer_deadline: expires.toISOString() } });
    return { offers, displaced: alloc.displaced.map((d) => d.wallet), expiresAt: expires };
  });
}

/**
 * Deliver the pending offers of a round whose create_round is confirmed:
 * the window is exactly the chain's [now, offer_deadline) — one
 * authoritative deadline, never shortened by confirmation time on our side
 * (the offer is first usable when the round exists). Idempotent.
 */
export async function activateOffers(db: Db, key: ArenaKey, epoch: string, roundId: bigint, offerDeadlineUnix: bigint, officialRound: bigint) {
  return inTx(db, async (c) => {
    await fence(c, key, epoch);
    const deadline = new Date(Number(offerDeadlineUnix) * 1000);
    await c.query(`update arena_rounds set offer_deadline=$4 where cluster=$1 and program_id=$2 and round_id=$3`, [key.cluster, key.programId, roundId.toString(), deadline]);
    const rows = (
      await c.query(
        `update offers set state='offered', expires_at=$4, updated_at=now() where cluster=$1 and program_id=$2 and round_id=$3 and state='pending' returning id, wallet, seat`,
        [key.cluster, key.programId, roundId.toString(), deadline],
      )
    ).rows;
    for (const r of rows)
      await emit(c, {
        topic: `queue.me:${r.wallet}`, type: "seat.offered", privateTo: r.wallet, roundId,
        payload: { offer_id: r.id, seat: r.seat, expires_at: deadline.toISOString(), official_round_id: officialRound.toString() },
      });
    if (rows.length) await emit(c, { topic: "arena", type: "round.offering", roundId, stage: "signing", payload: { seats: rows.length, offer_deadline: deadline.toISOString() } });
    return { activated: rows.length, deadline };
  });
}

/** Offer lookup for quote/join (owner-only). */
export async function offerFor(db: Db, key: ArenaKey, offerId: string, wallet: string) {
  const o = (
    await db.query(
      `select o.*, r.official_round, r.rules_hash, r.deploy_before_slot, r.state as round_state from offers o
        join arena_rounds r using (cluster, program_id, round_id) where o.id = $1 and o.cluster=$2 and o.program_id=$3`,
      [offerId, key.cluster, key.programId],
    )
  ).rows[0];
  if (!o) throw new QueueError("NOT_FOUND", "offer not found", 404);
  if (o.wallet !== wallet) throw new QueueError("FORBIDDEN", "offer belongs to another wallet", 403);
  if (o.state === "pending") throw new QueueError("CONFLICT", "offer is not active until the round is confirmed on chain");
  if (o.state === "expired" || o.state === "declined" || new Date(o.expires_at).getTime() <= Date.now()) throw new QueueError("OFFER_EXPIRED", "offer expired; no debit was taken");
  return o;
}

/**
 * Expire unaccepted offers. Expired wallets return to the queue at their
 * original place unless their presence lapsed.
 */
export async function expireOffers(db: Db, key: ArenaKey, epoch: string, roundId: bigint) {
  return inTx(db, async (c) => {
    await fence(c, key, epoch);
    const r = await c.query(
      `update offers set state='expired', updated_at=now()
        where cluster=$1 and program_id=$2 and round_id=$3 and state in ('pending','offered','quoted','signed') and expires_at <= now() returning ticket_id, wallet, seat`,
      [key.cluster, key.programId, roundId.toString()],
    );
    for (const o of r.rows) {
      await c.query(`update queue_tickets set state = case when presence_until > now() then 'waiting' else 'expired' end, updated_at=now() where id=$1 and state='offered'`, [o.ticket_id]);
      await emit(c, { topic: `queue.me:${o.wallet}`, type: "seat.expired", privateTo: o.wallet, roundId, payload: { seat: o.seat } });
    }
    return r.rows.map((o) => o.wallet as string);
  });
}

/**
 * Reconcile offers with the on-chain roster (chain wins): wallets with a
 * confirmed Entry become `confirmed`/`admitted` even if the API missed the
 * signature; consecutive-round streaks advance only for admitted wallets.
 */
export async function reconcileRoster(db: Db, key: ArenaKey, roundId: bigint, chainWallets: string[]) {
  return inTx(db, async (c) => {
    const rows = (
      await c.query(`select id, ticket_id, wallet, state from offers where cluster=$1 and program_id=$2 and round_id=$3 order by created_at desc for update`, [key.cluster, key.programId, roundId.toString()])
    ).rows;
    const funded = new Set(chainWallets);
    // Only each wallet's latest offer: an abandoned attempt for the same round
    // id leaves expired rows that must not be revived (devnet lab 2026-12-17).
    const seen = new Set<string>();
    for (const o of rows) {
      if (seen.has(o.wallet)) continue;
      seen.add(o.wallet);
      if (funded.has(o.wallet) && o.state !== "confirmed") {
        await c.query(`update offers set state='confirmed', updated_at=now() where id=$1`, [o.id]);
        await c.query(
          `update queue_tickets set state='admitted', admitted_round_id=$2, consecutive_rounds = case when replay then consecutive_rounds + 1 else 1 end,
              last_admitted_at = now(), updated_at=now() where id=$1`,
          [o.ticket_id, roundId.toString()],
        );
        await emit(c, { topic: `queue.me:${o.wallet}`, type: "entry.confirmed", privateTo: o.wallet, roundId, payload: { offer_id: o.id } });
      }
    }
    const unknown = chainWallets.filter((w) => !rows.some((o) => o.wallet === w));
    return { confirmed: chainWallets.length - unknown.length, unknownWallets: unknown };
  });
}

export async function setPhase(db: Db, key: ArenaKey, epoch: string, phase: string, blockingReason: string | null = null) {
  return inTx(db, async (c) => {
    const a = await fence(c, key, epoch);
    if (a.phase === phase && a.blocking_reason === blockingReason) return;
    await c.query(`update arena_state set phase=$4, blocking_reason=$5, updated_at=now() where cluster=$1 and program_id=$2 and arena=$3`, [...k(key), phase, blockingReason]);
    const type = phase === "awaiting_ore" ? "arena.awaiting_ore" : phase === "settling" ? "arena.settling" : `arena.${phase}`;
    await emit(c, { topic: "arena", type, roundId: a.active_round_id, stage: phase, payload: { blocking_reason: blockingReason } });
  });
}

/**
 * Result barrier passed on chain (Round COMPLETED at finalized commitment):
 * record the result, open replay for every participant together.
 */
export async function publishResults(db: Db, key: ArenaKey, epoch: string, roundId: bigint, result: Record<string, unknown>, finalized: boolean) {
  if (!finalized) throw new QueueError("SETTLEMENT_PENDING", "results are published only from finalized state");
  return inTx(db, async (c) => {
    const a = await fence(c, key, epoch);
    if (String(a.active_round_id) !== roundId.toString()) throw new QueueError("CONFLICT", `round ${roundId} is not the active round`);
    await c.query(`update arena_rounds set state='completed' where cluster=$1 and program_id=$2 and round_id=$3`, [key.cluster, key.programId, roundId.toString()]);
    // Waiting replayers who did not play this round lose their streak.
    await c.query(
      `update queue_tickets set consecutive_rounds = 0 where cluster=$1 and program_id=$2 and arena=$3 and state='waiting' and replay = false`,
      k(key),
    );
    await c.query(
      `update arena_state set phase='results', active_round_id=null, last_result_round_id=$4, replay_round_id=$4, blocking_reason=null, updated_at=now()
        where cluster=$1 and program_id=$2 and arena=$3`,
      [...k(key), roundId.toString()],
    );
    await enqueueCleanup(c, key, roundId, "completed");
    await emit(c, { topic: "arena", type: "arena.results", roundId, stage: "results", commitment: "finalized", payload: result });
    await emit(c, { topic: "arena", type: "replay.available", roundId, stage: "results", commitment: "finalized", payload: {} });
  });
}

/** Cancelled before funding completed (no chain round or fully refunded). */
export async function abandonRound(db: Db, key: ArenaKey, epoch: string, roundId: bigint, reason: string) {
  return inTx(db, async (c) => {
    await fence(c, key, epoch);
    await c.query(`update arena_rounds set state='cancelled' where cluster=$1 and program_id=$2 and round_id=$3`, [key.cluster, key.programId, roundId.toString()]);
    const offers = (
      await c.query(
        `update offers set state='expired', updated_at=now() where cluster=$1 and program_id=$2 and round_id=$3 and state in ('pending','offered','quoted','signed') returning ticket_id`,
        [key.cluster, key.programId, roundId.toString()],
      )
    ).rows;
    for (const o of offers) await c.query(`update queue_tickets set state='waiting', updated_at=now() where id=$1 and state='offered'`, [o.ticket_id]);
    await c.query(`update arena_state set phase='waiting', active_round_id=null, blocking_reason=$4, updated_at=now() where cluster=$1 and program_id=$2 and arena=$3`, [...k(key), reason]);
    await enqueueCleanup(c, key, roundId, "abandoned");
    await emit(c, { topic: "arena", type: "round.cancelled", roundId, stage: "waiting", payload: { reason } });
  });
}

export async function queueTotals(db: Db, key: ArenaKey) {
  const r = await db.query(
    `select count(*) filter (where state='waiting' and presence_until > now())::int as waiting,
            count(*) filter (where state='offered')::int as offered
       from queue_tickets where cluster=$1 and program_id=$2 and arena=$3`,
    k(key),
  );
  return r.rows[0] as { waiting: number; offered: number };
}

/**
 * Durable cleanup queue (round_cleanup): every completed or abandoned round
 * is queued in the same transaction that clears the active pointer, so a
 * crash right after publication cannot lose its rent reclaim.
 */
export async function enqueueCleanup(c: Db | Tx, key: ArenaKey, roundId: bigint, reason: string) {
  await c.query(`insert into round_cleanup (cluster, program_id, round_id, reason) values ($1,$2,$3,$4) on conflict do nothing`, [key.cluster, key.programId, roundId.toString(), reason]);
}

export async function dueCleanup(db: Db, key: ArenaKey, limit = 5): Promise<{ round_id: string; attempts: number }[]> {
  return (
    await db.query(
      `select round_id::text, attempts from round_cleanup where cluster=$1 and program_id=$2 and state='pending' and next_attempt_at <= now() order by round_id limit $3`,
      [key.cluster, key.programId, limit],
    )
  ).rows;
}

export async function markCleanup(db: Db, key: ArenaKey, roundId: string, u: { state: "pending" | "done" | "blocked"; error?: string | null; retryMs?: number; detail?: unknown }) {
  await db.query(
    `update round_cleanup set state=$4, attempts = attempts + 1, last_error=$5, next_attempt_at = now() + ($6 || ' milliseconds')::interval,
            done_at = case when $4 = 'done' then now() else done_at end, detail = coalesce($7::jsonb, detail)
      where cluster=$1 and program_id=$2 and round_id=$3`,
    [key.cluster, key.programId, roundId, u.state, u.error ?? null, String(u.retryMs ?? 0), u.detail === undefined ? null : JSON.stringify(u.detail)],
  );
}

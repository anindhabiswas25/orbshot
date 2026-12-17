// Arena scheduler (ORB-ENG-004 §2.1, §6.1): single fenced leader drives
// demand → ORE window check → signing → chain round → keeper → result
// barrier → replay. Chain state decides every transition; the DB only
// carries the free queue and offers.

import type { Keypair } from "@solana/web3.js";
import { type CoreReader, hex } from "@orbshot/sdk/v2";
import type { Db } from "../db.ts";
import { alert } from "../db.ts";
import { admissionWindow, requiredSlots, type StageBudget } from "./allocator.ts";
import {
  abandonRound, acquireLease, activateOffers, arenaState, dueCleanup, expireOffers, Fenced, markCleanup, openSigning, QueueError, publishResults, queueTotals, reconcileRoster, setPhase, type ArenaKey,
} from "./arena.ts";
import type { Keeper } from "./keeper.ts";

export interface SchedulerDeps {
  db: Db;
  key: ArenaKey;
  leader: string;
  reader: CoreReader;
  /** Reader at `finalized` commitment, for the result barrier. */
  finalizedReader: CoreReader;
  keeper: Keeper;
  admission: Keypair;
  budget: StageBudget;
  /** Optional operator cap; never above the active rules' max_players. */
  seats?: number;
  leaseMs?: number;
  /**
   * Market readiness gate (ORB-LAB-001 §A.1): no paid offer is issued unless
   * the V2 market gateway reports ready (fresh row, no open incident).
   */
  marketReady?: () => Promise<{ ready: boolean; reason: string | null }>;
  /**
   * Devnet lab composition (resolved from the chain-pinned lab profile, never
   * from a request): no official ORE, binds binding_high_water + 1, extras 0.
   */
  lab?: { officialRoundFor(bindingHighWater: bigint): bigint };
}

export type TickOutcome =
  | { kind: "not_leader" }
  | { kind: "fenced" }
  | { kind: "waiting"; reason: string; swept?: unknown }
  | { kind: "signing"; roundId: bigint; offers: number }
  | { kind: "progress"; roundId: bigint; status: string; sent: number; actions?: string[]; failed?: string[]; external?: string[]; planned?: string[]; permissions?: Record<string, boolean> }
  | { kind: "results"; roundId: bigint };
// (a "waiting" outcome may carry `swept`: the rent-reclaim pass of that tick)

export async function schedulerTick(d: SchedulerDeps): Promise<TickOutcome> {
  // The lease must outlive the longest tick: a confirmation may wait 45 s
  // (Keeper confirmMs) and the preparation chain runs several passes. A 15 s
  // lease fenced the only leader mid create_round (devnet lab, 2026-12-17).
  const epoch = await acquireLease(d.db, d.key, d.leader, d.leaseMs ?? 60_000);
  if (!epoch) return { kind: "not_leader" };
  try {
    const g = await d.reader.global();
    const a = await arenaState(d.db, d.key);
    const dbActive = a?.active_round_id ? BigInt(a.active_round_id) : null;

    // 1. An on-chain active round always wins.
    if (g.arena.hasActive) {
      const rid = g.arena.activeRound;
      const s = await d.reader.snapshot(rid);
      if (s) {
        await reconcileRoster(d.db, d.key, rid, s.round.roster.filter((w) => !!w).map((w) => w!.toBase58()));
        if (s.round.status !== "OPEN") await expireOffers(d.db, d.key, epoch, rid);
        // A leader that died between create_round and delivery: deliver now (idempotent, chain deadline).
        else await activateOffers(d.db, d.key, epoch, rid, s.round.offerDeadline, s.round.officialRound);
        const rec = recoveryReason(s.round, g.clock, g.board);
        const phase = rec ? { phase: "recovery", reason: rec } : phaseOf(s.round.status, s.round.has("OUTCOME"), s.round.miningDeployed > 0n, d.keeper.marketOnlyLab);
        if (rec && a?.phase !== "recovery") await alert(d.db, "arena_recovery", "critical", `round ${rid}: ${rec}`);
        await setPhase(d.db, d.key, epoch, phase.phase, phase.reason);
      }
      const step = await d.keeper.step(rid);
      return {
        kind: "progress", roundId: rid, status: step.status, sent: step.results.filter((r) => r.result.signature).length,
        actions: step.results.map((r) => `${r.action.kind}${r.action.seat !== undefined ? `#${r.action.seat}` : ""}`),
        failed: step.results.filter((r) => r.result.status === "failed").map((r) => `${r.action.kind}:${String(r.result.error ?? r.result.stage ?? "").slice(0, 80)}`),
        external: step.external.map((a) => a.kind),
        planned: step.actions.map((a) => a.kind),
        permissions: step.permissions,
      };
    }

    // 2. Chain shows no active round but DB does: wait for the barrier at finalized.
    if (dbActive !== null) {
      const fin = await d.finalizedReader.global();
      if (!fin.arena.hasActive && fin.arena.lastResultRound >= dbActive) {
        // Receipts first: every component the result covers is promoted to finalized.
        await d.keeper.finalizeReceipts(d.finalizedReader, dbActive);
        const s = await d.finalizedReader.snapshot(dbActive);
        const r = s?.round;
        await publishResults(d.db, d.key, epoch, dbActive, r ? { kind: r.status, winning_square: r.winningSquare, winners: r.winnerCount, market_paid: r.claimedTotal, mining_sol_paid: r.miningSolPaid, ore_paid: r.orePaid } : { kind: "closed" }, true);
        return { kind: "results", roundId: dbActive };
      }
      if (!fin.arena.hasActive && fin.config.nextRoundId <= dbActive) {
        // create_round never landed: offers die, nobody was debited. A leader
        // fenced mid-send may leave the transaction in flight, and finalized
        // lags confirmation: abandon only after the attempt's own deadline
        // (offer window + 60 s, past any blockhash it could have used).
        const row = (await d.db.query(`select offer_deadline < now() as past from arena_rounds where cluster=$1 and program_id=$2 and round_id=$3`, [d.key.cluster, d.key.programId, dbActive.toString()])).rows[0];
        if (row && !row.past) return { kind: "waiting", reason: "create_round unconfirmed" };
        await abandonRound(d.db, d.key, epoch, dbActive, "create_round did not land");
        return { kind: "waiting", reason: "create_round did not land" };
      }
      return { kind: "waiting", reason: "awaiting finalized result" };
    }

    // 3. Idle: admit only on demand, safe ORE window, healthy pin, no pause.
    if (g.config.pause & 1) return idle(d, epoch, "PAUSED");
    let officialRound: bigint;
    let deployBeforeSlot: bigint;
    const rules = await d.reader.activeRules();
    if (d.lab) {
      // Market-only lab binary: no ORE pin, board or mining window exists.
      officialRound = d.lab.officialRoundFor(g.arena.bindingHighWater);
      deployBeforeSlot = 0n;
    } else {
      const pin = await d.reader.orePin(g.config.oreProgramSlot);
      if (!pin.ok) {
        await alert(d.db, "ore_pin_drift", "critical", `ORE ProgramData slot ${pin.slot} != pinned ${g.config.oreProgramSlot}`);
        return idle(d, epoch, "PROVIDER_CHANGED");
      }
      if (!g.board) return idle(d, epoch, "BOARD_UNSET");
      if (g.board.roundId <= g.arena.bindingHighWater) return idle(d, epoch, "ORE_ROUND_ALREADY_BOUND");
      const need = requiredSlots(d.budget);
      const w = admissionWindow(g.board, g.clock.slot, need);
      if (!w.ok) return idle(d, epoch, w.reason);
      officialRound = g.board.roundId;
      deployBeforeSlot = g.board.endSlot - d.budget.guardSlots;
    }
    const totals = await queueTotals(d.db, d.key);
    if (totals.waiting < rules.minPlayers) return idle(d, epoch, "INSUFFICIENT_DEMAND");
    if (d.marketReady) {
      const m = await d.marketReady();
      if (!m.ready) return idle(d, epoch, `MARKET_NOT_READY${m.reason ? `: ${m.reason}` : ""}`);
    }

    const roundId = g.config.nextRoundId;
    const opened = await openSigning(d.db, d.key, epoch, {
      roundId, officialRound, rulesHash: hex(g.config.activeRules), deployBeforeSlot,
      seats: Math.min(d.seats ?? rules.maxPlayers, rules.maxPlayers),
      minPlayers: rules.minPlayers,
      allowlisted: (wallets) => d.reader.allowlisted(wallets),
      defer: true,
    }).catch((e) => {
      if (e instanceof QueueError && e.code === "INSUFFICIENT_DEMAND") return null;
      throw e;
    });
    if (!opened) return idle(d, epoch, "INSUFFICIENT_DEMAND");
    const ix = d.reader.ix.createRound({ admissionSigner: d.admission.publicKey, payer: d.keeper.opts.payer.publicKey, roundId, rulesHash: g.config.activeRules });
    try {
      const sig = await d.keeper.sender.send({ jobId: null, round: null, action: "create_round", ixs: [ix], payer: d.keeper.opts.payer, signers: [d.admission], actionKey: `${d.key.cluster}:${d.key.programId}:${roundId}:create_round:-:${officialRound}` });
      const st = await d.keeper.sender.confirm(sig, 30_000);
      if (st === "failed" || st === "expired") {
        await abandonRound(d.db, d.key, epoch, roundId, `create_round ${st}`);
        return { kind: "waiting", reason: `create_round ${st}` };
      }
      // The window opens now that the round exists: deliver the offers with
      // the chain's own offer_deadline (the program enforces the same value).
      const s = await d.reader.snapshot(roundId);
      if (!s) {
        await abandonRound(d.db, d.key, epoch, roundId, "create_round not visible");
        return { kind: "waiting", reason: "create_round not visible" };
      }
      if (s.round.officialRound !== officialRound) throw new Error(`round ${roundId} bound ${s.round.officialRound}, expected ${officialRound}`);
      await activateOffers(d.db, d.key, epoch, roundId, s.round.offerDeadline, s.round.officialRound);
    } catch (e) {
      await abandonRound(d.db, d.key, epoch, roundId, `create_round rejected: ${(e as Error).message.slice(0, 120)}`);
      return { kind: "waiting", reason: "create_round rejected" };
    }
    return { kind: "signing", roundId, offers: opened.offers.length };
  } catch (e) {
    if (e instanceof Fenced) return { kind: "fenced" };
    throw e;
  }
}

async function idle(d: SchedulerDeps, epoch: string, reason: string): Promise<TickOutcome> {
  const a = await arenaState(d.db, d.key);
  const phase = a?.phase === "results" ? "results" : "waiting"; // keep replay open while idle
  await setPhase(d.db, d.key, epoch, phase, reason);
  const swept = await sweepClosures(d).catch((e) => ({ error: (e as Error).message.slice(0, 120) }));
  return swept ? { kind: "waiting", reason, swept } : { kind: "waiting", reason };
}

/**
 * Rent reclaim for finished rounds, from the durable round_cleanup queue
 * (completed and abandoned rounds are queued in the same transaction that
 * clears the active pointer). Runs only while the arena is idle, one round
 * per tick, a single keeper pass. Before closing anything it promotes the
 * round's receipts to finalized, so the proof of payment is kept first.
 * A round whose account is gone is done; one the planner cannot advance
 * (nothing to send, account still open) or that keeps failing is marked
 * blocked and alerted, never retried silently forever.
 */
export const CLEANUP_MAX_ATTEMPTS = 60;
export async function sweepClosures(d: SchedulerDeps): Promise<{ round: string; actions: string[]; failed: string[] } | { closed: string[] } | null> {
  const gone: string[] = [];
  for (const row of await dueCleanup(d.db, d.key, 5)) {
    const id = BigInt(row.round_id);
    const receipts = d.finalizedReader ? await d.keeper.finalizeReceipts(d.finalizedReader, id) : undefined;
    const snap = await d.reader.snapshot(id);
    if (!snap) {
      await markCleanup(d.db, d.key, row.round_id, { state: "done", detail: { closed: true, receipts } });
      gone.push(row.round_id);
      continue;
    }
    if (!snap.round.has("COMPLETED")) {
      await markCleanup(d.db, d.key, row.round_id, { state: "pending", error: `round ${snap.round.status}, result not published`, retryMs: 30_000 });
      continue;
    }
    // Keep the round readable after closure: archive the raw accounts from a
    // finalized read of the COMPLETED round, and close nothing until that
    // archive row exists. (Without a finalized reader, e.g. in unit tests,
    // the archive is labelled confirmed.)
    const archived = await d.db.query(`select 1 from round_archive where cluster=$1 and program_id=$2 and round_id=$3`, [d.key.cluster, d.key.programId, row.round_id]);
    if (!archived.rowCount) {
      const src = d.finalizedReader ?? d.reader;
      const done = d.finalizedReader ? (await d.finalizedReader.snapshot(id))?.round.has("COMPLETED") : true;
      const a = done ? await src.archive(id) : null;
      if (!a) {
        await markCleanup(d.db, d.key, row.round_id, { state: "pending", error: "waiting for a finalized COMPLETED read to archive", retryMs: 5_000 });
        continue;
      }
      await d.db.query(
        `insert into round_archive (cluster, program_id, round_id, archive, slot, commitment) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
        [d.key.cluster, d.key.programId, row.round_id, JSON.stringify(a), a.slot, d.finalizedReader ? "finalized" : "confirmed"],
      );
    }
    const step = await d.keeper.step(id, 1);
    const failed = step.results.filter((r) => r.result.status === "failed").map((r) => `${r.action.kind}:${String(r.result.error ?? "").slice(0, 60)}`);
    const runnable = step.actions.filter((a) => a.kind !== "wait");
    const out = {
      round: row.round_id,
      actions: step.results.map((r) => `${r.action.kind}${r.action.seat !== undefined ? `#${r.action.seat}` : ""}:${r.result.status}`),
      failed,
    };
    if (runnable.length === 0 && step.results.length === 0) {
      await markCleanup(d.db, d.key, row.round_id, { state: "blocked", error: "no permissionless close step can run", detail: { external: step.external.map((x) => x.kind) } });
      await alert(d.db, "cleanup_blocked", "warning", `round ${row.round_id}: account open but nothing can close it`);
    } else if (failed.length && row.attempts + 1 >= CLEANUP_MAX_ATTEMPTS) {
      await markCleanup(d.db, d.key, row.round_id, { state: "blocked", error: failed.join("; ").slice(0, 300) });
      await alert(d.db, "cleanup_blocked", "warning", `round ${row.round_id}: ${failed.join("; ").slice(0, 200)}`);
    } else {
      await markCleanup(d.db, d.key, row.round_id, { state: "pending", error: failed.length ? failed.join("; ").slice(0, 300) : null, retryMs: failed.length ? Math.min(60_000, 2_000 * (row.attempts + 1)) : 0 });
    }
    return out;
  }
  return gone.length ? { closed: gone } : null;
}

/** Round aux bit (on chain): ORE closed the bound round before capture; outcome MISSING. */
export const AUX_OUTCOME_MISSING = 64;
/** Slots after the official reset by which the ORE outcome must be on chain. */
export const CAPTURE_OVERDUE_SLOTS = 150n;
/** Grace after the offer deadline before an unsealed lobby counts as stalled. */
export const SEAL_GRACE_S = 30n;

interface RecoveryRound {
  status: string;
  aux: number;
  has(f: "OUTCOME"): boolean;
  miningDeployed: bigint;
  officialRound: bigint;
  offerDeadline: bigint;
  prepDeadline: bigint;
  settleDeadline: bigint;
}

/**
 * RECOVERY (rules v3 §6): the round is stalled, expired or uncertain. Each
 * reason names an overdue permissionless step that the keeper, the rescue
 * keeper or the RPC-only CLI can perform; none moves money by itself and
 * none skips the ORE outcome (only an objective pre-deployment
 * cancellation does, on chain).
 */
export function recoveryReason(r: RecoveryRound, clock: { slot: bigint; unix: bigint }, board: { roundId: bigint; startSlot: bigint } | null): string | null {
  // On-chain basis, not a worker label: record_ore_outcome set OUTCOME_MISSING.
  if (r.aux & AUX_OUTCOME_MISSING) return "ORE_OUTCOME_MISSING";
  switch (r.status) {
    case "OPEN":
      return clock.unix > r.offerDeadline + SEAL_GRACE_S ? "LOBBY_SEAL_OVERDUE" : null;
    case "PREPARING":
      return clock.unix > r.prepDeadline ? "PREPARATION_EXPIRED" : null;
    case "SCHEDULED":
    case "SETTLING":
      return clock.unix > r.settleDeadline ? "SETTLEMENT_DEADLINE_PASSED" : null;
    case "FINALIZED":
    case "CANCELLED": {
      // A normal combined result needs the verified outcome even with zero deployments;
      // only a cancellation with nothing deployed may complete without it.
      const needsOutcome = r.status === "FINALIZED" || r.miningDeployed > 0n;
      if (r.has("OUTCOME") || !needsOutcome || !board || board.roundId <= r.officialRound) return null;
      // The official round has reset: capture is due now, long before ORE's
      // closes_at (end + 1 day). Overdue means the primary keeper is stuck.
      const overdue = board.roundId > r.officialRound + 1n || clock.slot > board.startSlot + CAPTURE_OVERDUE_SLOTS;
      return overdue ? "ORE_OUTCOME_CAPTURE_OVERDUE" : null;
    }
    default:
      return "UNKNOWN_ROUND_STATUS";
  }
}

/** `marketOnlyLab`: the devnet lab binds no official round, so only a deployment waits for ORE. */
export function phaseOf(status: string, outcome: boolean, deployed: boolean, marketOnlyLab = false): { phase: string; reason: string | null } {
  switch (status) {
    case "OPEN": return { phase: "signing", reason: null };
    case "PREPARING": return { phase: "preparing", reason: null };
    case "SCHEDULED":
    case "SETTLING": return { phase: "live", reason: null };
    case "FINALIZED":
    case "CANCELLED":
      return ((status === "FINALIZED" && !marketOnlyLab) || deployed) && !outcome ? { phase: "awaiting_ore", reason: "awaiting official ORE reset" } : { phase: "settling", reason: null };
    default: return { phase: "waiting", reason: `unknown status ${status}` };
  }
}

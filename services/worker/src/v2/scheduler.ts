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
  abandonRound, acquireLease, arenaState, expireOffers, Fenced, openSigning, QueueError, publishResults, queueTotals, reconcileRoster, setPhase, type ArenaKey,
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
}

export type TickOutcome =
  | { kind: "not_leader" }
  | { kind: "fenced" }
  | { kind: "waiting"; reason: string }
  | { kind: "signing"; roundId: bigint; offers: number }
  | { kind: "progress"; roundId: bigint; status: string; sent: number }
  | { kind: "results"; roundId: bigint };

export async function schedulerTick(d: SchedulerDeps): Promise<TickOutcome> {
  const epoch = await acquireLease(d.db, d.key, d.leader, d.leaseMs ?? 15_000);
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
        const rec = recoveryReason(s.round, g.clock, g.board);
        const phase = rec ? { phase: "recovery", reason: rec } : phaseOf(s.round.status, s.round.has("OUTCOME"), s.round.miningDeployed > 0n);
        if (rec && a?.phase !== "recovery") await alert(d.db, "arena_recovery", "critical", `round ${rid}: ${rec}`);
        await setPhase(d.db, d.key, epoch, phase.phase, phase.reason);
      }
      const step = await d.keeper.step(rid);
      return { kind: "progress", roundId: rid, status: step.status, sent: step.results.filter((r) => r.result.signature).length };
    }

    // 2. Chain shows no active round but DB does: wait for the barrier at finalized.
    if (dbActive !== null) {
      const fin = await d.finalizedReader.global();
      if (!fin.arena.hasActive && fin.arena.lastResultRound >= dbActive) {
        const s = await d.finalizedReader.snapshot(dbActive);
        const r = s?.round;
        await publishResults(d.db, d.key, epoch, dbActive, r ? { kind: r.status, winning_square: r.winningSquare, winners: r.winnerCount, market_paid: r.claimedTotal, mining_sol_paid: r.miningSolPaid, ore_paid: r.orePaid } : { kind: "closed" }, true);
        return { kind: "results", roundId: dbActive };
      }
      if (!fin.arena.hasActive && fin.config.nextRoundId <= dbActive) {
        // create_round never landed: offers die, nobody was debited.
        await abandonRound(d.db, d.key, epoch, dbActive, "create_round did not land");
        return { kind: "waiting", reason: "create_round did not land" };
      }
      return { kind: "waiting", reason: "awaiting finalized result" };
    }

    // 3. Idle: admit only on demand, safe ORE window, healthy pin, no pause.
    if (g.config.pause & 1) return idle(d, epoch, "PAUSED");
    const pin = await d.reader.orePin(g.config.oreProgramSlot);
    if (!pin.ok) {
      await alert(d.db, "ore_pin_drift", "critical", `ORE ProgramData slot ${pin.slot} != pinned ${g.config.oreProgramSlot}`);
      return idle(d, epoch, "PROVIDER_CHANGED");
    }
    const rules = await d.reader.activeRules();
    const totals = await queueTotals(d.db, d.key);
    if (totals.waiting < rules.minPlayers) return idle(d, epoch, "INSUFFICIENT_DEMAND");
    if (!g.board) return idle(d, epoch, "BOARD_UNSET");
    if (g.board.roundId <= g.arena.bindingHighWater) return idle(d, epoch, "ORE_ROUND_ALREADY_BOUND");
    const need = requiredSlots(d.budget);
    const w = admissionWindow(g.board, g.clock.slot, need);
    if (!w.ok) return idle(d, epoch, w.reason);

    const roundId = g.config.nextRoundId;
    const opened = await openSigning(d.db, d.key, epoch, {
      roundId, officialRound: g.board.roundId, rulesHash: hex(g.config.activeRules), deployBeforeSlot: g.board.endSlot - d.budget.guardSlots,
      seats: Math.min(d.seats ?? rules.maxPlayers, rules.maxPlayers),
      minPlayers: rules.minPlayers,
      allowlisted: (wallets) => d.reader.allowlisted(wallets),
    }).catch((e) => {
      if (e instanceof QueueError && e.code === "INSUFFICIENT_DEMAND") return null;
      throw e;
    });
    if (!opened) return idle(d, epoch, "INSUFFICIENT_DEMAND");
    const ix = d.reader.ix.createRound({ admissionSigner: d.admission.publicKey, payer: d.keeper.opts.payer.publicKey, roundId, rulesHash: g.config.activeRules });
    try {
      const sig = await d.keeper.sender.send({ jobId: null, round: null, action: "create_round", ixs: [ix], payer: d.keeper.opts.payer, signers: [d.admission], actionKey: `${d.key.cluster}:${d.key.programId}:${roundId}:create_round:-:${g.board.roundId}` });
      const st = await d.keeper.sender.confirm(sig, 30_000);
      if (st === "failed" || st === "expired") await abandonRound(d.db, d.key, epoch, roundId, `create_round ${st}`);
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
  return { kind: "waiting", reason };
}

/** Round aux bit: ORE closed the bound round before its outcome was captured. */
export const AUX_OUTCOME_EXPIRED = 64;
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
  if (r.aux & AUX_OUTCOME_EXPIRED) return "ORE_ROUND_EXPIRED_BEFORE_CAPTURE";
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
      if (r.has("OUTCOME") || r.miningDeployed === 0n || !board || board.roundId <= r.officialRound) return null;
      // The official round has reset: capture is due now, long before ORE's
      // closes_at (end + 1 day). Overdue means the primary keeper is stuck.
      const overdue = board.roundId > r.officialRound + 1n || clock.slot > board.startSlot + CAPTURE_OVERDUE_SLOTS;
      return overdue ? "ORE_OUTCOME_CAPTURE_OVERDUE" : null;
    }
    default:
      return "UNKNOWN_ROUND_STATUS";
  }
}

export function phaseOf(status: string, outcome: boolean, deployed: boolean): { phase: string; reason: string | null } {
  switch (status) {
    case "OPEN": return { phase: "signing", reason: null };
    case "PREPARING": return { phase: "preparing", reason: null };
    case "SCHEDULED":
    case "SETTLING": return { phase: "live", reason: null };
    case "FINALIZED":
    case "CANCELLED":
      return deployed && !outcome ? { phase: "awaiting_ore", reason: "awaiting official ORE reset" } : { phase: "settling", reason: null };
    default: return { phase: "waiting", reason: `unknown status ${status}` };
  }
}

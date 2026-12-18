// Independent rescue keeper for orbshot-core (ORB-QA-003 §2, rules v3 §6).
//
// A second keeper, run on other infrastructure, with its own fee-payer key,
// its own RPC and no API, database or primary worker. Every round is
// planned from chain state with the same SDK planner as the primary keeper.
// It sends only the permissionless steps that protect what players are
// owed and the evidence that must exist before ORE closes the bound
// round, and only after the primary keeper has left such a step pending
// past a grace period. The program validates every step: a duplicate send
// by both keepers fails harmlessly (AlreadySettled, NoEntitlement).
//
// Deadline alerts are printed as JSON lines (severity, kind, round, slots
// left) for the operator's log shipping: ORE closes an official round at
// its `closes_at` slot, after which the outcome can only be recorded as
// missing and an unchecked miner forfeits its rewards.

import type { Connection, PublicKey } from "@solana/web3.js";
import {
  executeStep, ore, planRound, RAUX, type Action, type CoreReader, type ExternalRoutes, type PlanPolicy, type RoundSnapshot, type StepReport, type Submit,
} from "@orbshot/sdk/v2";

/** Steps the rescue keeper may send: payouts, refunds, outcome capture, checkpoints, timeouts, sealing, result. */
export const RESCUE_KINDS: Action["kind"][] = [
  "record_ore_outcome", "checkpoint", "claim_for", "release_unused", "settle_mining_sol", "claim_ore", "cancel_timeout",
  "per:seal_and_return_shot", "register_reveal", "score_entry", "finalize_round", "submit_snapshot", "publish_result",
];
/** Steps with an external hard deadline (ORE closes the round): shorter grace. */
export const URGENT_KINDS: Action["kind"][] = ["record_ore_outcome", "checkpoint"];

export interface RescueOpts {
  /** Seconds a step must stay pending before the rescue keeper sends it (default 30). */
  graceS?: number;
  /** Grace for URGENT_KINDS (default 10). */
  urgentGraceS?: number;
  /** Alert when fewer slots than this remain before ORE closes the bound round (default 9,000 ≈ 1 h). */
  warnSlots?: bigint;
  policy?: PlanPolicy;
}

export interface RescueAlert {
  severity: "warning" | "critical";
  kind: string;
  round: string;
  message: string;
  slots_left?: string;
}

const keyOf = (round: bigint, a: Action) => `${round}:${a.kind}:${a.seat ?? a.kind01 ?? "-"}`;

/**
 * Pure decision for one round: which planned steps are overdue (pending in
 * `firstSeen` for longer than their grace), and which deadline alerts hold.
 * `oreClosesAt` is the bound official round's `closes_at` slot, or null if
 * unknown or already closed. Updates `firstSeen` in place (steps no longer
 * planned are forgotten).
 */
export function rescueDecision(
  s: RoundSnapshot,
  firstSeen: Map<string, number>,
  nowMs: number,
  oreClosesAt: bigint | null,
  o: RescueOpts = {},
): { run: Action["kind"][]; overdue: Action[]; alerts: RescueAlert[] } {
  const r = s.round;
  const id = r.roundId;
  const plan = planRound(s, o.policy).filter((a) => RESCUE_KINDS.includes(a.kind));
  const live = new Set(plan.map((a) => keyOf(id, a)));
  for (const k of [...firstSeen.keys()]) if (k.startsWith(`${id}:`) && !live.has(k)) firstSeen.delete(k);
  const overdue: Action[] = [];
  for (const a of plan) {
    const k = keyOf(id, a);
    if (!firstSeen.has(k)) firstSeen.set(k, nowMs);
    const grace = (URGENT_KINDS.includes(a.kind) ? (o.urgentGraceS ?? 10) : (o.graceS ?? 30)) * 1000;
    if (nowMs - firstSeen.get(k)! >= grace) overdue.push(a);
  }
  const alerts: RescueAlert[] = [];
  const round = id.toString();
  if (r.aux & RAUX.OUTCOME_MISSING) {
    alerts.push({ severity: "critical", kind: "ORE_OUTCOME_MISSING", round, message: "RECOVERY: ORE closed the bound round before its outcome was captured" });
  }
  const needOutcome = o.policy?.marketOnlyLab ? r.miningDeployed > 0n : r.status === "FINALIZED" || r.miningDeployed > 0n;
  const reset = !!s.board && s.board.roundId > r.officialRound;
  if ((r.status === "FINALIZED" || r.status === "CANCELLED") && reset && oreClosesAt !== null) {
    const left = oreClosesAt > s.now.slot ? oreClosesAt - s.now.slot : 0n;
    const uncaptured = needOutcome && !r.has("OUTCOME") && !(r.aux & RAUX.OUTCOME_MISSING);
    const unchecked = s.entries.some((e) => e.miningState === "DEPLOYED");
    if ((uncaptured || unchecked) && left < (o.warnSlots ?? 9_000n)) {
      alerts.push({
        severity: left < 1_500n ? "critical" : "warning", kind: uncaptured ? "ORE_OUTCOME_CAPTURE_DEADLINE" : "ORE_CHECKPOINT_DEADLINE", round,
        message: `${uncaptured ? "outcome not captured" : "deployed miner not checkpointed"}; ORE closes official round ${r.officialRound} at slot ${oreClosesAt}`,
        slots_left: left.toString(),
      });
    }
  }
  if ((r.status === "SCHEDULED" || r.status === "SETTLING") && s.now.unix + 30n >= r.settleDeadline) {
    alerts.push({ severity: "warning", kind: "SETTLEMENT_DEADLINE", round, message: `settlement deadline ${r.settleDeadline}, now ${s.now.unix}` });
  }
  return { run: [...new Set(overdue.map((a) => a.kind))], overdue, alerts };
}

/** `closes_at` of an official ORE round (u64 at offset 648), or null if the account is gone. */
export async function oreClosesAt(conn: Connection, officialRound: bigint): Promise<bigint | null> {
  const a = await conn.getAccountInfo(ore.round(officialRound), "confirmed");
  if (!a || a.data.length < 656) return null;
  return Buffer.from(a.data).readBigUInt64LE(648);
}

export interface RescuePass {
  round: string;
  status: string;
  ran: string[];
  results: { action: string; seat?: number; status: string; signature: string | null; error?: string }[];
  alerts: RescueAlert[];
}

/** One pass over the recent rounds (RPC only). */
export async function rescuePass(
  reader: CoreReader,
  conn: Connection,
  submit: Submit,
  state: Map<string, number>,
  o: RescueOpts & { cluster: string; payer: PublicKey; window?: bigint; routes?: ExternalRoutes; nowMs?: number },
): Promise<RescuePass[]> {
  const out: RescuePass[] = [];
  for (const d of await reader.discover(o.window ?? 20n)) {
    if (d.completed) continue; // close-only rounds are left to the primary's cleanup queue
    const s = await reader.snapshot(d.id);
    if (!s) continue;
    const closes = (s.round.status === "FINALIZED" || s.round.status === "CANCELLED") && s.board && s.board.roundId > s.round.officialRound
      ? await oreClosesAt(conn, s.round.officialRound).catch(() => null)
      : null;
    const dec = rescueDecision(s, state, o.nowMs ?? Date.now(), closes, o);
    let rep: StepReport | null = null;
    if (dec.run.length) {
      rep = await executeStep(reader, d.id, submit, { cluster: o.cluster, payer: o.payer, only: dec.run, routes: o.routes, policy: o.policy });
    }
    if (dec.run.length || dec.alerts.length) {
      out.push({
        round: d.id.toString(), status: s.round.status, ran: dec.run,
        results: (rep?.results ?? []).map((x) => ({ action: x.action.kind, seat: x.action.seat, status: x.result.status, signature: x.result.signature, error: x.result.error })),
        alerts: dec.alerts,
      });
    }
  }
  return out;
}

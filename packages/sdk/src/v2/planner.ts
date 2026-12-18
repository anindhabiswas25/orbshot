// Pure round planner: from decoded chain state, the next permissionless
// actions that move a round toward its single published result (PRD §2.1,
// §4.4, §8). The settlement keeper, the arena scheduler and the CLI
// recovery path all use this one function, so recovery needs nothing but
// RPC reads. It never decides outcomes: every action is validated on chain.

import type { PublicKey } from "@solana/web3.js";
import { RAUX, type EntryAccount, type RoundAccount } from "./layout.ts";
import type { RulesV2 } from "./rules.ts";
import { NO_CELL, seatList, tileMask } from "./spec.ts";

export type ShotLocation = "absent" | "base" | "delegated" | "returned";

export interface RoundSnapshot {
  round: RoundAccount;
  rules: RulesV2;
  entries: EntryAccount[];
  /** Keyed by wallet base58. `returned` = owned by the program again and sealed. */
  shots: Record<string, ShotLocation>;
  evidence: { open: boolean; close: boolean };
  board: { roundId: bigint; endSlot: bigint } | null;
  now: { unix: bigint; slot: bigint };
  deploymentsPaused: boolean;
  orePinOk: boolean;
  /** Program accounts still open after the result (for close-eligible). */
  open?: { vault: boolean; evidenceOpen: boolean; evidenceClose: boolean };
  /** Recorded rent payers of closable children ("shot:<wallet>", "evidence:<kind>"). */
  rentPayers?: Record<string, PublicKey>;
  /**
   * PER permission present for a delegated record, keyed by wallet base58
   * (read on the TEE endpoint). Absent map = unknown: no init is planned.
   */
  permissions?: Record<string, boolean>;
}

/**
 * Server-side planning policy, derived from the resolved deployment profile
 * (never from a request). `marketOnlyLab`: the devnet lab binary
 * (market-only build) binds no official ORE round, so with nothing deployed
 * publish_result needs no ORE outcome — exactly what that binary accepts on
 * chain. The production binary rejects the same publish (OutcomeUnverified),
 * so a wrong policy can stall a round but never skip a check.
 */
export interface PlanPolicy {
  marketOnlyLab?: boolean;
}

export type ActionKind =
  | "seal_lobby" | "cancel_timeout" | "request_pair" | "init_shot" | "schedule_round" | "delegate_shot" | "mark_ready"
  | "per:init_permission" | "per:seal_and_return_shot" | "submit_snapshot" | "register_reveal" | "score_entry" | "finalize_round"
  | "claim_for" | "request_mapping" | "deploy_ore" | "release_unused" | "checkpoint" | "settle_mining_sol" | "claim_ore"
  | "record_ore_outcome" | "publish_result" | "close_shot" | "close_entry" | "close_evidence" | "close_vault" | "close_round" | "wait";

export interface Action {
  kind: ActionKind;
  wallet?: PublicKey;
  seat?: number;
  kind01?: 0 | 1;
  /** Deadline-aware priority: lower runs first (payout recovery and checkpoints before admissions). */
  priority: number;
  reason: string;
}

const P = { cancel: 0, checkpoint: 1, payout: 2, mining: 3, market: 4, prep: 5, close: 8, wait: 9 } as const;

export type MiningDecision = { deploy: true; mask: number } | { deploy: false; skip: string } | { deploy: false; wait: string };

/** Mirror of `ix::mining::decide`. */
export function miningDecision(s: RoundSnapshot, e: EntryAccount): MiningDecision {
  const r = s.round;
  if (r.status === "CANCELLED") return { deploy: false, skip: "MARKET_CANCELLED" };
  if (r.status !== "FINALIZED") return { deploy: false, wait: "market not final" };
  const market = e.market.filter((c) => c !== NO_CELL);
  if (market.length === 0) return { deploy: false, skip: "NO_VALID_SHOT" };
  if (!s.board) return { deploy: false, wait: "board unknown" };
  if (s.board.roundId !== r.officialRound) return { deploy: false, skip: "BOARD_MOVED" };
  const guard = s.rules.deployGuardSlots;
  if (s.board.endSlot === (1n << 64n) - 1n || s.now.slot + guard >= s.board.endSlot) return { deploy: false, skip: "WINDOW_CLOSED" };
  if (s.deploymentsPaused) return { deploy: false, skip: "DEPLOYMENTS_PAUSED" };
  if (!s.orePinOk) return { deploy: false, skip: "PROVIDER_CHANGED" };
  if (!r.has("MAPPED")) return { deploy: false, wait: "mapping VRF pending" };
  const mask = tileMask(r.map, [...market, ...e.extraCells.filter((c) => c !== NO_CELL)]);
  if (mask === 0) return { deploy: false, skip: "NO_MAPPED_PICK" };
  return { deploy: true, mask };
}

export function planRound(s: RoundSnapshot, policy: PlanPolicy = {}): Action[] {
  const r = s.round;
  const out: Action[] = [];
  const now = s.now.unix;
  const add = (a: Action) => out.push(a);
  const byseat = new Map(s.entries.map((e) => [e.seat, e]));
  const bit = (m: number, seat: number) => (m & (1 << seat)) !== 0;
  const funded = seatList(r.masks.funded);
  const shotOf = (e: EntryAccount) => s.shots[e.wallet.toBase58()] ?? "absent";

  if (r.has("COMPLETED")) {
    // Records are keyed by the roster, which outlives the entries. A record
    // still delegated after the result (a round cancelled after delegation)
    // is sealed and returned first, once its t_end has passed on the PER;
    // otherwise its rent stays locked in the delegation program for good
    // (devnet round 2, beta-v3 finding). close_shot needs the round account,
    // so close_round waits until no record is left on chain.
    const roster = r.roster.map((w, seat) => ({ w, seat })).filter((x): x is { w: PublicKey; seat: number } => !!x.w);
    let recordsLeft = false;
    for (const { w, seat } of roster) {
      const loc = s.shots[w.toBase58()] ?? "absent";
      if (loc === "absent") continue;
      recordsLeft = true;
      if (loc === "base" || loc === "returned") add({ kind: "close_shot", wallet: w, seat, priority: P.close, reason: "reclaim record rent" });
      else if (r.tEnd > 0n && now >= r.tEnd) add({ kind: "per:seal_and_return_shot", wallet: w, seat, priority: P.close, reason: "return delegated record before closing" });
    }
    for (const e of s.entries) add({ kind: "close_entry", wallet: e.wallet, seat: e.seat, priority: P.close, reason: "return entry rent to wallet" });
    if (s.open?.evidenceOpen) add({ kind: "close_evidence", kind01: 0, priority: P.close, reason: "reclaim evidence rent" });
    if (s.open?.evidenceClose) add({ kind: "close_evidence", kind01: 1, priority: P.close, reason: "reclaim evidence rent" });
    if (s.open?.vault) add({ kind: "close_vault", priority: P.close, reason: "reclaim vault rent" });
    if (s.entries.length === 0 && !recordsLeft && !s.open?.vault && !s.open?.evidenceOpen && !s.open?.evidenceClose) add({ kind: "close_round", priority: P.close, reason: "all children closed" });
    return out;
  }

  switch (r.status) {
    case "OPEN":
      if (now >= r.offerDeadline || r.entryCount >= s.rules.maxPlayers) add({ kind: "seal_lobby", priority: P.prep, reason: "offer window over or lobby full" });
      else add({ kind: "wait", priority: P.wait, reason: `offer open until ${r.offerDeadline}` });
      return out;
    case "PREPARING":
      if (now >= r.prepDeadline) return [{ kind: "cancel_timeout", priority: P.cancel, reason: "preparation expired" }];
      if (!r.has("PAIR_REQUESTED")) add({ kind: "request_pair", priority: P.prep, reason: "pair VRF" });
      for (const seat of funded) {
        const e = byseat.get(seat);
        if (e && !bit(r.masks.shot, seat)) add({ kind: "init_shot", wallet: e.wallet, seat, priority: P.prep, reason: "blank private record" });
      }
      if (r.has("PAIR_SELECTED") && r.masks.shot === r.masks.funded) add({ kind: "schedule_round", priority: P.prep, reason: "pair fixed, records exist" });
      if (out.length === 0) add({ kind: "wait", priority: P.wait, reason: "pair VRF callback pending" });
      return out;
    case "SCHEDULED":
    case "SETTLING": {
      if (now >= r.settleDeadline) return [{ kind: "cancel_timeout", priority: P.cancel, reason: "settlement deadline" }];
      if (!r.has("READY") && now >= r.t0) return [{ kind: "cancel_timeout", priority: P.cancel, reason: "not ready at t0" }];
      if (now < r.t0) {
        for (const seat of funded) {
          const e = byseat.get(seat)!;
          const loc = shotOf(e);
          if (loc === "base") add({ kind: "delegate_shot", wallet: e.wallet, seat, priority: P.prep, reason: "delegate to TEE validator" });
          else if (loc === "delegated" && !bit(r.masks.delegated, seat)) add({ kind: "mark_ready", wallet: e.wallet, seat, priority: P.prep, reason: "verify delegation" });
        }
      }
      // replace_selection requires the record's private PER permission
      // (require_private): without it no edit is accepted. Created by the
      // program on the PER once the record is delegated.
      if (now < r.tLock && s.permissions) {
        for (const seat of funded) {
          const e = byseat.get(seat)!;
          if (shotOf(e) === "delegated" && s.permissions[e.wallet.toBase58()] === false)
            // Same batch as the open proof: neither may starve the other inside the edit window.
            add({ kind: "per:init_permission", wallet: e.wallet, seat, priority: P.market, reason: "private PER permission" });
        }
      }
      if (now >= r.t0 && !s.evidence.open) add({ kind: "submit_snapshot", kind01: 0, priority: P.market, reason: "open boundary proof" });
      if (now >= r.tEnd) {
        if (!s.evidence.close) add({ kind: "submit_snapshot", kind01: 1, priority: P.market, reason: "close boundary proof" });
        for (const seat of funded) {
          const e = byseat.get(seat)!;
          const loc = shotOf(e);
          if (loc === "delegated") add({ kind: "per:seal_and_return_shot", wallet: e.wallet, seat, priority: P.market, reason: "seal and return record" });
          else if (loc === "returned" && !bit(r.masks.registered, seat)) add({ kind: "register_reveal", wallet: e.wallet, seat, priority: P.market, reason: "copy final picks" });
        }
      }
      if (r.status === "SETTLING") {
        for (const seat of funded) {
          if (bit(r.masks.registered, seat) && !bit(r.masks.scored, seat)) add({ kind: "score_entry", wallet: byseat.get(seat)!.wallet, seat, priority: P.market, reason: "score" });
        }
        if (r.masks.scored === r.masks.funded) add({ kind: "finalize_round", priority: P.market, reason: "all seats scored" });
      }
      if (out.length === 0) add({ kind: "wait", priority: P.wait, reason: now < r.t0 ? "waiting for t0" : "waiting for t_end" });
      return out;
    }
    case "FINALIZED":
    case "CANCELLED": {
      for (const seat of funded) {
        const e = byseat.get(seat);
        if (e && !bit(r.masks.market, seat)) add({ kind: "claim_for", wallet: e.wallet, seat, priority: P.payout, reason: r.status === "CANCELLED" ? "refund" : "market entitlement" });
      }
      const official = r.officialRound;
      const ended = !!s.board && s.board.roundId > official;
      if (r.status === "FINALIZED" && r.masks.mining !== 0 && !r.has("MAP_REQUESTED")) add({ kind: "request_mapping", priority: P.mining, reason: "mapping VRF" });
      for (const e of s.entries) {
        if (!bit(r.masks.mining, e.seat)) continue;
        if (e.miningState === "RESERVED") {
          const d = miningDecision(s, e);
          if (d.deploy) add({ kind: "deploy_ore", wallet: e.wallet, seat: e.seat, priority: P.mining, reason: `deploy mask ${d.mask.toString(2)}` });
          else if ("skip" in d) add({ kind: "release_unused", wallet: e.wallet, seat: e.seat, priority: P.payout, reason: d.skip });
        } else if (e.miningState === "DEPLOYED" && ended) {
          add({ kind: "checkpoint", wallet: e.wallet, seat: e.seat, priority: P.checkpoint, reason: "official round ended" });
        } else if (e.miningState === "CHECKPOINTED") {
          if (!bit(r.masks.sol, e.seat)) add({ kind: "settle_mining_sol", wallet: e.wallet, seat: e.seat, priority: P.payout, reason: "sweep mining SOL" });
          if (!bit(r.masks.ore, e.seat)) add({ kind: "claim_ore", wallet: e.wallet, seat: e.seat, priority: P.payout, reason: "deliver net ORE" });
        }
      }
      const needOutcome = policy.marketOnlyLab ? r.miningDeployed > 0n : r.status === "FINALIZED" || r.miningDeployed > 0n;
      // Missing evidence (ORE closed the round before capture) is recorded on
      // chain and is final: never retried as an outcome, never published as a result.
      const missing = (r.aux & RAUX.OUTCOME_MISSING) !== 0;
      if (needOutcome && !r.has("OUTCOME") && !missing && ended) add({ kind: "record_ore_outcome", priority: P.checkpoint, reason: "official outcome" });
      const pending = out.length > 0;
      if (!pending) {
        if (needOutcome && missing) add({ kind: "wait", priority: P.wait, reason: "RECOVERY: official outcome missing (ORE round closed before capture)" });
        else if (needOutcome && !r.has("OUTCOME")) add({ kind: "wait", priority: P.wait, reason: "awaiting official ORE reset" });
        else add({ kind: "publish_result", priority: P.payout, reason: "every seat cleared" });
      }
      return out.sort((a, b) => a.priority - b.priority);
    }
    default:
      return [{ kind: "wait", priority: P.wait, reason: `unknown status ${r.status}` }];
  }
}

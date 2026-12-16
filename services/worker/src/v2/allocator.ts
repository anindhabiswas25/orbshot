// Queue allocation policy (rules v3, queue policy v2), pure so it can be
// tested exhaustively. The DB layer (arena.ts) feeds it locked, allowlisted
// candidates and applies the result inside one fenced transaction.
//
//   * Seats come from the active rules: 5 in the private beta (internal
//     capacity 20). A sixth ready wallet keeps waiting, for free.
//   * Under contention, reserve RESERVED_FRESH = 1 seat for the oldest ready
//     waiting wallet (FIFO by database sequence). The old 5-seat
//     reservation is removed.
//   * Fill the rest with ready replayers, rotating out the longest
//     consecutive returning players first; ties: oldest prior admission,
//     then stable wallet bytes.
//   * If fewer than RESERVED_FRESH fresh wallets wait, replayers take the
//     remaining places; any surplus places return to FIFO.
//   * Displaced replayers go to the tail (new sequence).

import { PublicKey } from "@solana/web3.js";

export const RESERVED_FRESH = 1;
export const INTERNAL_MAX_SEATS = 20;

export interface Candidate {
  ticketId: string;
  wallet: string;
  seq: bigint;
  /** Joined through replay interest after the previous result. */
  replay: boolean;
  consecutive: number;
  /** ms since epoch of the previous admission, null if never admitted. */
  lastAdmittedAt: number | null;
}

export interface Allocation {
  /** Admitted in seat order (seat = index). */
  offered: Candidate[];
  /** Replayers that lost their place; re-queued at the tail. */
  displaced: Candidate[];
  /** Still waiting, original order kept. */
  waiting: Candidate[];
}

const bytes = (w: string) => {
  try {
    return new PublicKey(w).toBytes();
  } catch {
    return new TextEncoder().encode(w);
  }
};
const cmpBytes = (a: string, b: string) => Buffer.compare(Buffer.from(bytes(a)), Buffer.from(bytes(b)));

/** Rotation order for replayers: who keeps a place first. */
export function replayPriority(a: Candidate, b: Candidate): number {
  if (a.consecutive !== b.consecutive) return a.consecutive - b.consecutive; // longest streak rotates out first
  const la = a.lastAdmittedAt ?? 0;
  const lb = b.lastAdmittedAt ?? 0;
  if (la !== lb) return lb - la; // the oldest prior admission rotates out first
  return cmpBytes(a.wallet, b.wallet);
}

export function allocate(candidates: Candidate[], seats: number, reserved = RESERVED_FRESH): Allocation {
  if (!Number.isInteger(seats) || seats < 0 || seats > INTERNAL_MAX_SEATS) throw new Error("seats out of range");
  const fresh = candidates.filter((c) => !c.replay).sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
  const replay = candidates.filter((c) => c.replay).sort(replayPriority);
  if (fresh.length + replay.length <= seats) {
    return { offered: [...fresh, ...replay], displaced: [], waiting: [] };
  }
  const freshFirst = Math.min(reserved, fresh.length, seats);
  const replayTake = Math.min(replay.length, seats - freshFirst);
  const freshTake = Math.min(fresh.length, seats - replayTake);
  const offered = [...fresh.slice(0, freshTake), ...replay.slice(0, replayTake)];
  return { offered, displaced: replay.slice(replayTake), waiting: fresh.slice(freshTake) };
}

// ------------------------------------------------------------ admission budget (§2.1)

export interface StageBudget {
  /** Measured p99 seconds per stage (20-wallet load). */
  preparationS: number;
  marketFinalizeS: number;
  mappingReadyS: number;
  deployBatchS: number;
  retryAllowanceS: number;
  /** Conservative (fast) observed slot duration. */
  fastSlotS: number;
  guardSlots: bigint;
}

export const OFFER_S = 15;
export const MARKET_S = 18;
export const U64_MAX = (1n << 64n) - 1n;

export function requiredSlots(b: StageBudget, remainingWorkS?: number): bigint {
  const post = Math.max(b.marketFinalizeS, b.mappingReadyS) + b.deployBatchS + b.retryAllowanceS;
  const total = remainingWorkS ?? OFFER_S + b.preparationS + MARKET_S + post;
  return BigInt(Math.ceil(total / b.fastSlotS)) + b.guardSlots;
}

export type WindowCheck = { ok: true; remaining: bigint; required: bigint } | { ok: false; reason: "BOARD_UNSET" | "BOARD_ENDED" | "ORE_WINDOW_UNSAFE"; remaining: bigint; required: bigint };

/** admit only if end_slot - observed_slot >= required_slots. */
export function admissionWindow(board: { endSlot: bigint } | null, slot: bigint, required: bigint): WindowCheck {
  if (!board || board.endSlot === U64_MAX || board.endSlot === 0n) return { ok: false, reason: "BOARD_UNSET", remaining: 0n, required };
  if (slot >= board.endSlot) return { ok: false, reason: "BOARD_ENDED", remaining: 0n, required };
  const remaining = board.endSlot - slot;
  return remaining >= required ? { ok: true, remaining, required } : { ok: false, reason: "ORE_WINDOW_UNSAFE", remaining, required };
}

/** deploy only if current_slot < end_slot - guard_slots. */
export const deploySafe = (board: { endSlot: bigint }, slot: bigint, guard: bigint) =>
  board.endSlot !== U64_MAX && slot + guard < board.endSlot;

// Pure keeper planner: chain state + clocks -> actions still needed.
//
// Everything is derived from canonical on-chain phase, bitmaps and
// timestamps (PRD §11.1), so a restarted or alternate keeper rebuilds the
// same plan. An action leaves the plan only when the chain shows its effect;
// the program's own guards make any duplicate harmless.

export type Phase = "open" | "preparing" | "scheduled" | "settling" | "finalized" | "cancelled";

/** Where a seat's ShotRecord currently lives. */
export type ShotLocation = "missing" | "base" | "delegated";

export interface SeatView {
  seat: number;
  wallet: string;
  shot: ShotLocation;
  /** Decoded from the base copy (for `delegated`, the delegation snapshot). */
  armed: boolean;
  sealed: boolean;
  /** Private permission exists in the PER (null = not checked / unknown). */
  permission: boolean | null;
  claimed: boolean;
  /** Lamports owed at claim time (terminal rounds only). */
  entitlement: bigint;
}

export interface RoundView {
  pubkey: string;
  roundId: bigint;
  phase: Phase;
  entryCount: number;
  minPlayers: number;
  maxPlayers: number;
  lobbyDeadline: number;
  prepDeadline: number;
  t0: number;
  tLock: number;
  tEnd: number;
  settleDeadline: number;
  ready: boolean;
  vrfRequested: boolean;
  pairSelected: boolean;
  shotBitmap: number;
  delegatedBitmap: number;
  registeredBitmap: number;
  scoredBitmap: number;
  openSnapshot: boolean;
  closeSnapshot: boolean;
  outstanding: bigint;
  vaultExists: boolean;
  seats: SeatView[];
}

export interface Clocks {
  /** Base cluster unix time (latest block time). */
  base: number;
  /**
   * Base Clock sysvar at processed commitment: what the next transaction's
   * Clock is about to read. Used only to send snapshot evidence as soon as
   * the program would accept it (its own `clock >= boundary` guard decides).
   */
  baseProcessed?: number;
  /**
   * Wall clock (unix s). Snapshot jobs are planned from it so they are leased
   * at the boundary; the job itself waits until the base Clock has reached
   * the boundary before sending.
   */
  wall?: number;
  /** PER clock, or null if the TEE is unreachable. */
  per: number | null;
}

export type ActionKind =
  | "create_round"
  | "seal_lobby"
  | "cancel_timeout"
  | "request_pair"
  | "init_shot"
  | "schedule_round"
  | "delegate_shot"
  | "init_permission"
  | "mark_ready"
  | "submit_open"
  | "submit_close"
  | "seal_and_return"
  | "register_reveal"
  | "score_entry"
  | "finalize_round"
  | "claim_for"
  | "close_vault"
  | "close_shot";

export interface Action {
  kind: ActionKind;
  /** Seat for per-seat actions. */
  seat?: number;
  /** Batched seats (mark_ready). */
  seats?: number[];
}

/** Seats per mark_ready transaction. Each seat adds two accounts (~67
 *  bytes); 20 seats in one transaction measured 1,554 bytes on devnet,
 *  over the 1,232-byte limit. Groups of 8 stay near 750 bytes. */
export const MARK_READY_GROUP = 8;

/** Job identity: (round, action, seat_key). For mark_ready, `seat` is the
 *  first seat of its group. */
export const seatKey = (a: Action) => (a.seat === undefined ? "-" : String(a.seat));

const bit = (seat: number) => 1 << seat;
const has = (bitmap: number, seat: number) => (bitmap & bit(seat)) !== 0;

/** `autoClaim: false` leaves claim_for to the players (the program lets anyone send it). */
export function planRound(r: RoundView, now: Clocks, opts: { autoClaim: boolean } = { autoClaim: true }): Action[] {
  const out: Action[] = [];
  const t = now.base;
  const perAtLeast = (unix: number) => now.per !== null && now.per >= unix;

  // Records still in the PER are returned whenever the PER clock allows,
  // whatever the round's fate (a cancelled round's records too).
  const returnDelegated = () => {
    if (!perAtLeast(r.tEnd)) return;
    for (const s of r.seats) if (s.shot === "delegated") out.push({ kind: "seal_and_return", seat: s.seat });
  };

  switch (r.phase) {
    case "open": {
      if (r.entryCount >= r.maxPlayers || t >= r.lobbyDeadline) out.push({ kind: "seal_lobby" });
      break;
    }
    case "preparing": {
      if (t >= r.prepDeadline) {
        out.push({ kind: "cancel_timeout" });
        break;
      }
      if (!r.vrfRequested) out.push({ kind: "request_pair" });
      for (const s of r.seats) if (s.shot === "missing" && !has(r.shotBitmap, s.seat)) out.push({ kind: "init_shot", seat: s.seat });
      const allShots = r.entryCount > 0 && r.shotBitmap === (2 ** r.entryCount - 1);
      if (r.pairSelected && allShots) out.push({ kind: "schedule_round" });
      break;
    }
    case "scheduled":
    case "settling": {
      if (t >= r.settleDeadline || (!r.ready && t >= r.t0)) {
        out.push({ kind: "cancel_timeout" });
        returnDelegated();
        break;
      }
      if (t < r.t0) {
        for (const s of r.seats) if (s.shot === "base" && !s.armed) out.push({ kind: "delegate_shot", seat: s.seat });
        const toVerify = r.seats.filter((s) => s.shot === "delegated" && !has(r.delegatedBitmap, s.seat)).map((s) => s.seat);
        // Fixed seat groups keep job identity stable as seats get verified;
        // the program accumulates delegated_bitmap across batches.
        for (let g = 0; g * MARK_READY_GROUP < r.entryCount; g++) {
          const seats = toVerify.filter((s) => Math.floor(s / MARK_READY_GROUP) === g);
          if (seats.length) out.push({ kind: "mark_ready", seat: g * MARK_READY_GROUP, seats });
        }
      }
      // Permissions are needed before players can write; late is still useful
      // until t_lock.
      if (now.per === null || now.per < r.tLock) {
        for (const s of r.seats) if (s.shot === "delegated" && s.permission === false) out.push({ kind: "init_permission", seat: s.seat });
      }
      const te = Math.max(t, now.baseProcessed ?? t, Math.floor(now.wall ?? t));
      if (te >= r.t0 && !r.openSnapshot) out.push({ kind: "submit_open" });
      if (te >= r.tEnd && !r.closeSnapshot) out.push({ kind: "submit_close" });
      returnDelegated();
      if (t >= r.tEnd && r.ready) {
        for (const s of r.seats) {
          if (s.shot === "base" && s.sealed && !has(r.registeredBitmap, s.seat)) out.push({ kind: "register_reveal", seat: s.seat });
          if (r.openSnapshot && r.closeSnapshot && has(r.registeredBitmap, s.seat) && !has(r.scoredBitmap, s.seat))
            out.push({ kind: "score_entry", seat: s.seat });
        }
        const all = 2 ** r.entryCount - 1;
        if (r.phase === "settling" && r.registeredBitmap === all && r.scoredBitmap === all) out.push({ kind: "finalize_round" });
      }
      break;
    }
    case "finalized":
    case "cancelled": {
      returnDelegated();
      // Records back on base are only rent now: reclaim it for the sponsor.
      for (const s of r.seats) if (s.shot === "base") out.push({ kind: "close_shot", seat: s.seat });
      if (!r.vaultExists) break;
      if (opts.autoClaim) for (const s of r.seats) if (!s.claimed && s.entitlement > 0n) out.push({ kind: "claim_for", seat: s.seat });
      if (r.outstanding === 0n) out.push({ kind: "close_vault" });
      break;
    }
  }
  return out;
}

/** Create the next round when none is active and new rounds aren't paused. */
export function planGlobal(activeRound: string | null, paused: string | null, autoCreate: boolean): Action[] {
  return !activeRound && !paused && autoCreate ? [{ kind: "create_round" }] : [];
}

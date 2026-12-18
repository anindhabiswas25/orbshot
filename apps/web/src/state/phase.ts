// Phase machine (ORB-UX-001 §4). A pure derivation from what the services
// and the chain report, so a refresh or reconnect lands in the same phase.
// Guards say which actions a phase permits.

export type Phase =
  | "waiting" | "offered" | "confirming" | "preparing" | "picking" | "locked" | "verifying"
  | "mining" | "settling" | "results" | "recovery" | "cancelled";

export type JoinStage = "idle" | "quoting" | "review" | "signing" | "sending" | "sent" | "confirmed" | "failed" | "declined";

export interface ArenaView {
  phase: string;
  blocking_reason: string | null;
  active_round: null | { round_id: string; status: string; t0: string; t_lock: string; t_end: string; seats: number; funded: number; offer_deadline: string; settle_deadline: string };
  last_result_round_id: string | null;
  queue: { waiting: number; offered: number };
  replay_allowed: boolean;
}
export interface TicketView {
  state: string;
  presence_until?: string;
  rank: number | null;
  ahead: number | null;
  replay: boolean;
  offer: null | { offer_id: string; round_id: string; seat: number; expires_at: string; state: string };
}
export interface RoundView {
  round_id: string;
  status: "OPEN" | "PREPARING" | "SCHEDULED" | "SETTLING" | "FINALIZED" | "CANCELLED" | string;
  completed: boolean;
  t0: string;
  t_lock: string;
  t_end: string;
  settle_deadline: string;
  entry_count: number;
  roster: { seat: number; wallet: string }[];
  asset_x: number | null;
  asset_y: number | null;
}

export interface PhaseInput {
  marketOnly: boolean;
  wallet: string | null;
  arena: ArenaView | null;
  ticket: TicketView | null;
  join: { stage: JoinStage; roundId: string | null };
  round: RoundView | null;
  /** Server-corrected unix seconds (fractional). */
  nowS: number;
  closeVerified: boolean;
  /** Result shows outstanding seats (combined: mining or transfers still open). */
  outstanding: number | null;
  miningStarted: boolean;
}

export interface PhaseOut {
  phase: Phase;
  /** Participating (seated) vs watching. */
  role: "player" | "spectator" | "none";
  roundId: string | null;
  /** Seconds left in the current timed phase, from authoritative times; null when no timer applies. */
  remainingS: number | null;
  detail: string;
}

const RECOVERY_REASONS = new Set(["RECOVERY", "SETTLEMENT_STALLED", "EVIDENCE_EXPIRED", "TRANSFER_STALLED"]);

export function derivePhase(i: PhaseInput): PhaseOut {
  const r = i.round;
  const seated = !!(r && i.wallet && r.roster.some((s) => s.wallet === i.wallet));
  const joinedThis = !!(r && i.join.roundId === r.round_id && (i.join.stage === "sent" || i.join.stage === "confirmed"));
  const mine = seated || joinedThis;
  const role: PhaseOut["role"] = mine ? "player" : r && isLive(r.status) ? "spectator" : "none";

  if (i.arena && i.arena.blocking_reason && RECOVERY_REASONS.has(i.arena.blocking_reason)) {
    return { phase: "recovery", role, roundId: r?.round_id ?? null, remainingS: null, detail: i.arena.blocking_reason };
  }

  // A seat in flight comes first: never show an offer again while a join is uncertain.
  if (i.join.stage === "sending" || (i.join.stage === "sent" && !seated)) {
    return { phase: "confirming", role: "player", roundId: i.join.roundId, remainingS: null, detail: "Join transaction sent; waiting for confirmation" };
  }

  // An open offer to this wallet wins over spectating the round it is for.
  const offer = i.ticket?.offer;
  if (!mine && offer && (offer.state === "offered" || offer.state === "quoted" || offer.state === "signed")) {
    const left = (Date.parse(offer.expires_at) / 1000) - i.nowS;
    if (left > 0) {
      return { phase: "offered", role: "player", roundId: offer.round_id, remainingS: Math.max(0, left), detail: `Seat ${offer.seat + 1} offered` };
    }
  }

  if (r && (mine || role === "spectator")) {
    const t0 = Number(r.t0), tl = Number(r.t_lock), te = Number(r.t_end);
    const timed = t0 > 0;
    switch (r.status) {
      case "OPEN":
        return { phase: mine ? "preparing" : "waiting", role, roundId: r.round_id, remainingS: null, detail: "Seats are being filled" };
      case "PREPARING":
        return { phase: "preparing", role, roundId: r.round_id, remainingS: null, detail: r.asset_x === null ? "Drawing the market pair" : "Preparing private records" };
      case "SCHEDULED":
      case "SETTLING": {
        if (timed && i.nowS < t0) return { phase: "preparing", role, roundId: r.round_id, remainingS: t0 - i.nowS, detail: "Starts soon" };
        if (timed && i.nowS < tl) return { phase: "picking", role, roundId: r.round_id, remainingS: tl - i.nowS, detail: "Edit your shots" };
        if (timed && i.nowS < te) return { phase: "locked", role, roundId: r.round_id, remainingS: te - i.nowS, detail: "Choices are locked" };
        if (!i.closeVerified) return { phase: "verifying", role, roundId: r.round_id, remainingS: null, detail: "Verifying the closing prices" };
        if (!i.marketOnly && i.miningStarted) return { phase: "mining", role, roundId: r.round_id, remainingS: null, detail: "Waiting for the official result" };
        return { phase: "settling", role, roundId: r.round_id, remainingS: null, detail: "Paying the market result" };
      }
      case "FINALIZED":
        // Combined (mining) rounds: the result is final only once every seat has
        // cleared. Unknown (result not served yet) is not zero.
        if (!i.marketOnly && (i.outstanding === null || i.outstanding > 0)) return { phase: "settling", role, roundId: r.round_id, remainingS: null, detail: "Clearing every seat before the combined result" };
        return { phase: "results", role, roundId: r.round_id, remainingS: null, detail: "Final" };
      case "CANCELLED":
        return { phase: "cancelled", role, roundId: r.round_id, remainingS: null, detail: "Cancelled; entries refunded" };
    }
  }

  if (r && (r.status === "FINALIZED" || r.status === "CANCELLED") && i.arena?.phase === "results") {
    return { phase: r.status === "CANCELLED" ? "cancelled" : "results", role: "none", roundId: r.round_id, remainingS: null, detail: "Last result" };
  }
  return { phase: "waiting", role: "none", roundId: null, remainingS: null, detail: waitingDetail(i) };
}

function isLive(status: string) {
  return status === "OPEN" || status === "PREPARING" || status === "SCHEDULED" || status === "SETTLING";
}

function waitingDetail(i: PhaseInput): string {
  if (!i.wallet) return "Waiting for the next round";
  const t = i.ticket;
  if (t && t.state === "waiting") return t.rank && t.rank > 1 ? `In the free queue, position ${t.rank}` : "In the free queue. A round starts when two players are ready.";
  return "Waiting for the next round";
}

// ------------------------------------------------------------------ guards

export const canQueue = (p: Phase, signedIn: boolean, ticketState: string | null) =>
  signedIn && (p === "waiting" || p === "results" || p === "cancelled") && ticketState !== "waiting" && ticketState !== "offered";
export const canSignJoin = (p: Phase, stage: JoinStage, signing: boolean) => signing && p === "offered" && (stage === "review");
export const canEdit = (p: Phase, role: PhaseOut["role"], nowS: number, tLock: number) => p === "picking" && role === "player" && nowS < tLock;
/** Replay only after a finalized completion or a finalized full cancellation. */
export const canReplay = (p: Phase, a: ArenaView | null) => (p === "results" || p === "cancelled") && !!a?.replay_allowed;
export const canLeaveQueue = (ticketState: string | null) => ticketState === "waiting" || ticketState === "offered";

export const PHASE_LABEL: Record<Phase, string> = {
  waiting: "Waiting", offered: "Seat offered", confirming: "Confirming", preparing: "Preparing", picking: "Picking", locked: "Locked",
  verifying: "Verifying", mining: "Mining", settling: "Settling", results: "Results", recovery: "Recovery", cancelled: "Cancelled",
};

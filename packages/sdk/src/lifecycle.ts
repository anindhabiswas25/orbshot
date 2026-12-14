// Mirrors programs/orbshot/src/instructions/lobby.rs cancel_timeout_handler.

export type ChainPhase = "open" | "preparing" | "scheduled" | "settling" | "finalized" | "cancelled";

export interface TimeoutView {
  phase: ChainPhase;
  entryCount: number;
  minPlayers: number;
  ready: boolean;
  lobbyDeadline: number;
  prepDeadline: number;
  t0: number;
  settleDeadline: number;
}

/** Program error the round would be cancelled with at chain time `now`, or null if not eligible. */
export function cancelTimeoutReason(r: TimeoutView, now: number): "InsufficientPlayers" | "PrepExpired" | "NotReady" | "SettlementExpired" | null {
  switch (r.phase) {
    case "open":
      return now >= r.lobbyDeadline && r.entryCount < r.minPlayers ? "InsufficientPlayers" : null;
    case "preparing":
      return now >= r.prepDeadline ? "PrepExpired" : null;
    case "scheduled":
    case "settling":
      if (!r.ready && now >= r.t0) return "NotReady";
      return now >= r.settleDeadline ? "SettlementExpired" : null;
    default:
      return null;
  }
}

/** Public status (contracts RoundStatus) from the chain phase and the base clock. */
export function publicStatus(r: { phase: ChainPhase; ready: boolean; t0: number | null; tEnd: number | null }, now: number) {
  switch (r.phase) {
    case "open":
      return "LOBBY";
    case "preparing":
      return "PREPARING";
    case "scheduled":
      if (!r.ready) return "SCHEDULED";
      if (r.t0 !== null && now < r.t0) return "READY";
      if (r.tEnd !== null && now < r.tEnd) return "ACTIVE";
      return "SETTLING";
    case "settling":
      return "SETTLING";
    case "finalized":
      return "FINALIZED";
    case "cancelled":
      return "CANCELLED";
  }
}

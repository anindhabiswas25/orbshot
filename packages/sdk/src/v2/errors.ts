// orbshot-core program error codes → stable API errors (PRD §7.2).
// Codes are frozen and pinned by fixtures/orbshot-core/parity.json.

export const PROGRAM_ERRORS = [
  "InvalidAccount", "InvalidAddress", "MissingSigner", "Unauthorized", "Paused", "WrongPhase", "OfferExpired", "LobbyFull",
  "AlreadyJoined", "InvalidGrant", "WrongRulesHash", "MaxDebitExceeded", "InsufficientPlayers", "PrepExpired", "NotReady",
  "InvalidSelection", "PicksLocked", "RevisionConflict", "SessionInvalid", "InvalidExecutionLane", "InvalidDelegation",
  "RevealTooEarly", "MissingReveal", "SnapshotTooEarly", "InvalidOracleProof", "WrongFeed", "WrongTimestamp", "StalePrice",
  "BadConfidence", "InvalidPrice", "Overflow", "AlreadySettled", "SettlementExpired", "NoEntitlement", "VaultInsolvent",
  "OutstandingLiability", "InvalidRules", "InvalidVrfCallback", "VrfAlreadyRequested", "OreWindowUnsafe", "OrePositionOpen",
  "OreMismatch", "ProviderChanged", "NotMapped", "ProofIncomplete", "OutcomeUnverified", "SetupCapExceeded", "InvalidStep",
  "InvalidCell", "DuplicateCell", "InvalidShotCount", "WrongCluster", "DeploymentsPaused", "NotDeployable", "CheckpointPending",
  "NotAllowlisted", "InsufficientValid", "OutcomeMissing",
] as const;
export type ProgramErrorName = (typeof PROGRAM_ERRORS)[number];
export const ERROR_BASE = 6000;

export const programErrorName = (code: number): ProgramErrorName | null => PROGRAM_ERRORS[code - ERROR_BASE] ?? null;
export const programErrorCode = (name: ProgramErrorName) => ERROR_BASE + PROGRAM_ERRORS.indexOf(name);

export type ApiErrorCode =
  | "INVALID_SELECTION" | "WRONG_NETWORK" | "QUOTE_CHANGED" | "OFFER_EXPIRED" | "LOBBY_FULL" | "ALREADY_JOINED" | "SESSION_INVALID"
  | "REVISION_CONFLICT" | "PICKS_LOCKED" | "BASELINE_PENDING" | "ORE_WINDOW_UNSAFE" | "ORE_POSITION_OPEN" | "PROVIDER_CHANGED"
  | "TX_UNKNOWN" | "PROOF_INCOMPLETE" | "ALREADY_SETTLED" | "SETTLEMENT_PENDING" | "INVALID_REQUEST" | "UNAUTHORIZED"
  | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "RATE_LIMITED" | "UNAVAILABLE" | "PAUSED" | "IDEMPOTENCY_MISMATCH" | "SETUP_CAP_EXCEEDED" | "OUTCOME_MISSING";

export interface ApiErrorShape {
  code: ApiErrorCode;
  status: number;
  retryable: boolean;
  recovery: string;
}

const E = (code: ApiErrorCode, status: number, retryable: boolean, recovery: string): ApiErrorShape => ({ code, status, retryable, recovery });

export const API_ERRORS: Record<ApiErrorCode, ApiErrorShape> = {
  INVALID_SELECTION: E("INVALID_SELECTION", 422, false, "fix the cell groups and resubmit"),
  WRONG_NETWORK: E("WRONG_NETWORK", 409, false, "switch the wallet to the configured cluster"),
  QUOTE_CHANGED: E("QUOTE_CHANGED", 409, true, "request a new quote"),
  OFFER_EXPIRED: E("OFFER_EXPIRED", 409, false, "rejoin the queue; no debit was taken"),
  LOBBY_FULL: E("LOBBY_FULL", 409, false, "wait in the queue"),
  ALREADY_JOINED: E("ALREADY_JOINED", 409, false, "read /v2/rounds/{id}/me"),
  SESSION_INVALID: E("SESSION_INVALID", 403, false, "sign with the owner wallet or create a new session"),
  REVISION_CONFLICT: E("REVISION_CONFLICT", 409, true, "read the private revision before submitting a newer one"),
  PICKS_LOCKED: E("PICKS_LOCKED", 409, false, "picks are final"),
  BASELINE_PENDING: E("BASELINE_PENDING", 503, true, "retry after the open snapshot"),
  ORE_WINDOW_UNSAFE: E("ORE_WINDOW_UNSAFE", 409, true, "wait for the next eligible official ORE window"),
  ORE_POSITION_OPEN: E("ORE_POSITION_OPEN", 409, true, "settle the previous mining position first"),
  PROVIDER_CHANGED: E("PROVIDER_CHANGED", 503, false, "official program changed; mining paused pending revalidation"),
  TX_UNKNOWN: E("TX_UNKNOWN", 503, true, "reconcile the signature and chain state before retrying"),
  PROOF_INCOMPLETE: E("PROOF_INCOMPLETE", 503, true, "retry when evidence is archived"),
  ALREADY_SETTLED: E("ALREADY_SETTLED", 409, false, "already resolved; read the receipt"),
  SETTLEMENT_PENDING: E("SETTLEMENT_PENDING", 409, true, "replay opens after the finalized result"),
  INVALID_REQUEST: E("INVALID_REQUEST", 400, false, "fix the request"),
  UNAUTHORIZED: E("UNAUTHORIZED", 401, false, "authenticate"),
  FORBIDDEN: E("FORBIDDEN", 403, false, "owner-only resource"),
  NOT_FOUND: E("NOT_FOUND", 404, false, "check the identifier"),
  CONFLICT: E("CONFLICT", 409, true, "re-read state and retry"),
  RATE_LIMITED: E("RATE_LIMITED", 429, true, "back off and retry"),
  UNAVAILABLE: E("UNAVAILABLE", 503, true, "retry later"),
  PAUSED: E("PAUSED", 503, true, "admissions are paused"),
  IDEMPOTENCY_MISMATCH: E("IDEMPOTENCY_MISMATCH", 422, false, "reuse an idempotency key only with identical input"),
  SETUP_CAP_EXCEEDED: E("SETUP_CAP_EXCEEDED", 409, false, "first-time mining setup exceeds the rules cap; join with 0 extras"),
  OUTCOME_MISSING: E("OUTCOME_MISSING", 409, false, "RECOVERY: the official ORE round closed before its outcome was captured; claims stay open, no result or new paid round"),
};

const MAP: Partial<Record<ProgramErrorName, ApiErrorCode>> = {
  InvalidSelection: "INVALID_SELECTION", DuplicateCell: "INVALID_SELECTION", InvalidCell: "INVALID_SELECTION", InvalidShotCount: "INVALID_SELECTION",
  WrongCluster: "WRONG_NETWORK", WrongRulesHash: "QUOTE_CHANGED", MaxDebitExceeded: "QUOTE_CHANGED", InvalidGrant: "QUOTE_CHANGED",
  OfferExpired: "OFFER_EXPIRED", LobbyFull: "LOBBY_FULL", AlreadyJoined: "ALREADY_JOINED", SessionInvalid: "SESSION_INVALID",
  RevisionConflict: "REVISION_CONFLICT", PicksLocked: "PICKS_LOCKED", SnapshotTooEarly: "BASELINE_PENDING", OreWindowUnsafe: "ORE_WINDOW_UNSAFE",
  OrePositionOpen: "ORE_POSITION_OPEN", ProviderChanged: "PROVIDER_CHANGED", ProofIncomplete: "PROOF_INCOMPLETE",
  AlreadySettled: "ALREADY_SETTLED", OutstandingLiability: "SETTLEMENT_PENDING", OutcomeUnverified: "SETTLEMENT_PENDING",
  OutcomeMissing: "OUTCOME_MISSING", Paused: "PAUSED", DeploymentsPaused: "PAUSED", Unauthorized: "FORBIDDEN", SetupCapExceeded: "SETUP_CAP_EXCEEDED",
};

export function apiErrorForProgram(code: number): ApiErrorShape {
  const name = programErrorName(code);
  return API_ERRORS[(name && MAP[name]) || "CONFLICT"];
}

// Mirrors programs/orbshot/src/errors.rs. Anchor numbers custom errors from
// 6000 in declaration order: append only. test/errors.test.ts checks this
// list against the generated IDL.

export const ORBSHOT_ERRORS = [
  "WrongClusterConfig",
  "Paused",
  "WrongPhase",
  "LobbyExpired",
  "LobbyFull",
  "AlreadyJoined",
  "WrongEntryAmount",
  "InsufficientPlayers",
  "WrongRound",
  "InvalidRoster",
  "WrongRulesHash",
  "VrfAlreadyRequested",
  "InvalidVrfCallback",
  "PrepExpired",
  "NotReady",
  "InputClosed",
  "InvalidShotCount",
  "InvalidCell",
  "DuplicateCell",
  "InvalidRevision",
  "UnauthorizedSession",
  "InvalidExecutionLane",
  "RevealTooEarly",
  "InvalidDelegation",
  "MissingReveal",
  "SnapshotTooEarly",
  "InvalidOracleProof",
  "WrongFeed",
  "WrongTimestamp",
  "StalePrice",
  "BadConfidence",
  "InvalidPrice",
  "ArithmeticOverflow",
  "AlreadyFinalized",
  "SettlementExpired",
  "NoEntitlement",
  "AlreadyClaimed",
  "VaultInsolvent",
  "OutstandingLiability",
  "InvalidStep",
  "InvalidRules",
  "MissingShotRecord",
] as const;

export type OrbshotErrorName = (typeof ORBSHOT_ERRORS)[number];

export const ERROR_CODE_OFFSET = 6000;

export function errorCode(name: OrbshotErrorName): number {
  return ERROR_CODE_OFFSET + ORBSHOT_ERRORS.indexOf(name);
}

export function errorName(code: number): OrbshotErrorName | undefined {
  return ORBSHOT_ERRORS[code - ERROR_CODE_OFFSET];
}

/** Thrown by SDK math with the same name the program would return. */
export class OrbshotError extends Error {
  constructor(readonly code: OrbshotErrorName) {
    super(code);
    this.name = "OrbshotError";
  }
}

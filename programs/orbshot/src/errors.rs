use anchor_lang::prelude::*;

/// Stable custom errors (PRD §8.3). Anchor numbers them from 6000 in
/// declaration order, so **only append**; never reorder or remove. The SDK
/// mirrors this list and a test checks it against the generated IDL.
#[error_code]
pub enum OrbshotError {
    #[msg("Client/deployment cluster configuration mismatch")]
    WrongClusterConfig,
    #[msg("Protocol is paused for new rounds and joins")]
    Paused,
    #[msg("Instruction not allowed in the current round phase")]
    WrongPhase,
    #[msg("Lobby deadline has passed")]
    LobbyExpired,
    #[msg("Lobby is full")]
    LobbyFull,
    #[msg("Wallet already joined this round")]
    AlreadyJoined,
    #[msg("Entry amount does not match the rules")]
    WrongEntryAmount,
    #[msg("Not enough players")]
    InsufficientPlayers,
    #[msg("Account belongs to a different round")]
    WrongRound,
    #[msg("Roster is invalid")]
    InvalidRoster,
    #[msg("Rules hash does not match")]
    WrongRulesHash,
    #[msg("VRF already requested for this round")]
    VrfAlreadyRequested,
    #[msg("Invalid VRF callback")]
    InvalidVrfCallback,
    #[msg("Preparation deadline has passed")]
    PrepExpired,
    #[msg("Round is not ready")]
    NotReady,
    #[msg("Shot input window is closed")]
    InputClosed,
    #[msg("Shot list must contain 1 or 2 cells")]
    InvalidShotCount,
    #[msg("Cell out of range or shot list not in ascending order")]
    InvalidCell,
    #[msg("Duplicate cell in shot list")]
    DuplicateCell,
    #[msg("Shot revision is not the next revision")]
    InvalidRevision,
    #[msg("Session is not authorized for this wallet")]
    UnauthorizedSession,
    #[msg("Instruction executed in the wrong lane (base vs PER)")]
    InvalidExecutionLane,
    #[msg("Reveal before the round has closed")]
    RevealTooEarly,
    #[msg("Invalid delegation or permission record")]
    InvalidDelegation,
    #[msg("A required reveal is missing")]
    MissingReveal,
    #[msg("Snapshot submitted before its timestamp")]
    SnapshotTooEarly,
    #[msg("Oracle proof failed verification")]
    InvalidOracleProof,
    #[msg("Wrong price feed")]
    WrongFeed,
    #[msg("Wrong snapshot timestamp")]
    WrongTimestamp,
    #[msg("Price update is too old")]
    StalePrice,
    #[msg("Price confidence is too wide")]
    BadConfidence,
    #[msg("Price outside allowed bounds")]
    InvalidPrice,
    #[msg("Arithmetic overflow")]
    ArithmeticOverflow,
    #[msg("Round already finalized")]
    AlreadyFinalized,
    #[msg("Settlement deadline has passed")]
    SettlementExpired,
    #[msg("No entitlement for this entry")]
    NoEntitlement,
    #[msg("Entitlement already claimed")]
    AlreadyClaimed,
    #[msg("Vault cannot cover tracked liabilities")]
    VaultInsolvent,
    #[msg("Vault still has outstanding liabilities")]
    OutstandingLiability,
    // ---- additions after PRD §8.3 (append only)
    #[msg("Cell step outside allowed bounds")]
    InvalidStep,
    #[msg("Rules failed validation")]
    InvalidRules,
    #[msg("A seat has no blank shot record yet")]
    MissingShotRecord,
}

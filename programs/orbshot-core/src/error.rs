//! Stable program errors. Codes are frozen: append only. The SDK maps them to
//! the API error catalogue (PRD §7.2) in `packages/sdk/src/v2/errors.ts`.

use orbshot_spec::SpecError;
use pinocchio::error::ProgramError;

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum E {
    InvalidAccount = 6000,
    InvalidAddress,
    MissingSigner,
    Unauthorized,
    Paused,
    WrongPhase,
    OfferExpired,
    LobbyFull,
    AlreadyJoined,
    InvalidGrant,
    WrongRulesHash,
    MaxDebitExceeded,
    InsufficientPlayers,
    PrepExpired,
    NotReady,
    InvalidSelection,
    PicksLocked,
    RevisionConflict,
    SessionInvalid,
    InvalidExecutionLane,
    InvalidDelegation,
    RevealTooEarly,
    MissingReveal,
    SnapshotTooEarly,
    InvalidOracleProof,
    WrongFeed,
    WrongTimestamp,
    StalePrice,
    BadConfidence,
    InvalidPrice,
    Overflow,
    AlreadySettled,
    SettlementExpired,
    NoEntitlement,
    VaultInsolvent,
    OutstandingLiability,
    InvalidRules,
    InvalidVrfCallback,
    VrfAlreadyRequested,
    OreWindowUnsafe,
    OrePositionOpen,
    OreMismatch,
    ProviderChanged,
    NotMapped,
    ProofIncomplete,
    OutcomeUnverified,
    SetupCapExceeded,
    InvalidStep,
    InvalidCell,
    DuplicateCell,
    InvalidShotCount,
    WrongCluster,
    DeploymentsPaused,
    NotDeployable,
    CheckpointPending,
    /// Wallet has no active on-chain allowlist entry (private beta).
    NotAllowlisted,
    /// Fewer than two valid predictors: every seat is refunded.
    InsufficientValid,
    /// The bound official ORE round closed before its outcome was captured:
    /// RECOVERY; no normal result and no new funded round.
    OutcomeMissing,
}

impl E {
    /// Every code in order (SDK parity fixture).
    pub const ALL: &'static [E] = &[
        E::InvalidAccount,
        E::InvalidAddress,
        E::MissingSigner,
        E::Unauthorized,
        E::Paused,
        E::WrongPhase,
        E::OfferExpired,
        E::LobbyFull,
        E::AlreadyJoined,
        E::InvalidGrant,
        E::WrongRulesHash,
        E::MaxDebitExceeded,
        E::InsufficientPlayers,
        E::PrepExpired,
        E::NotReady,
        E::InvalidSelection,
        E::PicksLocked,
        E::RevisionConflict,
        E::SessionInvalid,
        E::InvalidExecutionLane,
        E::InvalidDelegation,
        E::RevealTooEarly,
        E::MissingReveal,
        E::SnapshotTooEarly,
        E::InvalidOracleProof,
        E::WrongFeed,
        E::WrongTimestamp,
        E::StalePrice,
        E::BadConfidence,
        E::InvalidPrice,
        E::Overflow,
        E::AlreadySettled,
        E::SettlementExpired,
        E::NoEntitlement,
        E::VaultInsolvent,
        E::OutstandingLiability,
        E::InvalidRules,
        E::InvalidVrfCallback,
        E::VrfAlreadyRequested,
        E::OreWindowUnsafe,
        E::OrePositionOpen,
        E::OreMismatch,
        E::ProviderChanged,
        E::NotMapped,
        E::ProofIncomplete,
        E::OutcomeUnverified,
        E::SetupCapExceeded,
        E::InvalidStep,
        E::InvalidCell,
        E::DuplicateCell,
        E::InvalidShotCount,
        E::WrongCluster,
        E::DeploymentsPaused,
        E::NotDeployable,
        E::CheckpointPending,
        E::NotAllowlisted,
        E::InsufficientValid,
        E::OutcomeMissing,
    ];
}

impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}

impl From<SpecError> for E {
    fn from(e: SpecError) -> Self {
        match e {
            SpecError::InvalidPrice => E::InvalidPrice,
            SpecError::InvalidStep => E::InvalidStep,
            SpecError::InvalidCell => E::InvalidCell,
            SpecError::InvalidShotCount => E::InvalidShotCount,
            SpecError::DuplicateCell => E::DuplicateCell,
            SpecError::InvalidSelection => E::InvalidSelection,
            SpecError::InvalidRoster => E::InvalidAccount,
            SpecError::InvalidRules => E::InvalidRules,
            SpecError::Overflow => E::Overflow,
            SpecError::MapExhausted => E::InvalidVrfCallback,
        }
    }
}

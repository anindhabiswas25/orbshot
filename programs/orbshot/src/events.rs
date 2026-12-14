//! Public events (PRD §8.3). Every event carries `version` and `round_id`.
//! Never put pre-close shot cells, scores before close, salts or private
//! revisions in an event. The indexer attaches signature and event index.

use anchor_lang::prelude::*;

pub const EVENT_VERSION: u8 = 1;

#[event]
pub struct RoundCreated {
    pub version: u8,
    pub round_id: u64,
    pub rules_version: u32,
    pub config_hash: [u8; 32],
    pub entry_lamports: u64,
    pub lobby_deadline: i64,
}

#[event]
pub struct PlayerJoined {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
    pub wallet: Pubkey,
    pub entry_count: u8,
}

#[event]
pub struct LobbySealed {
    pub version: u8,
    pub round_id: u64,
    pub entry_count: u8,
}

#[event]
pub struct PairRequested {
    pub version: u8,
    pub round_id: u64,
    pub caller_seed: [u8; 32],
}

#[event]
pub struct PairSelected {
    pub version: u8,
    pub round_id: u64,
    pub asset_x: u16,
    pub asset_y: u16,
    pub randomness: [u8; 32],
}

#[event]
pub struct RoundScheduled {
    pub version: u8,
    pub round_id: u64,
    pub t0: i64,
    pub t_lock: i64,
    pub t_end: i64,
    pub settlement_deadline: i64,
}

#[event]
pub struct RoundReady {
    pub version: u8,
    pub round_id: u64,
}

/// A seat's private record was delegated (no choices: it is blank).
#[event]
pub struct ShotDelegated {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
}

#[event]
pub struct SnapshotAccepted {
    pub version: u8,
    pub round_id: u64,
    /// 0 = open, 1 = close.
    pub kind: u8,
    pub timestamp_us: u64,
    pub price_x: i64,
    pub price_y: i64,
}

/// Incident: a second, validly signed payload for the same round boundary
/// disagrees with the accepted one. The first proof stays (PRD §5.1); stop new
/// rounds and investigate.
#[event]
pub struct SnapshotConflict {
    pub version: u8,
    pub round_id: u64,
    pub kind: u8,
    pub timestamp_us: u64,
    pub accepted_payload_hash: [u8; 32],
    pub conflicting_payload_hash: [u8; 32],
}

/// Both snapshots accepted: the orb's final position in micro-cells.
#[event]
pub struct OrbSettled {
    pub version: u8,
    pub round_id: u64,
    pub x: i64,
    pub y: i64,
}

/// Emitted only after close, when shot cells become public.
#[event]
pub struct RevealRegistered {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
    pub shot_count: u8,
    pub cells: [u8; 2],
}

#[event]
pub struct EntryScored {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
    pub valid: bool,
    pub score: u64,
}

#[event]
pub struct RoundFinalized {
    pub version: u8,
    pub round_id: u64,
    pub x: i64,
    pub y: i64,
    pub best_score: u64,
    pub valid_bitmap: u32,
    pub winner_bitmap: u32,
}

#[event]
pub struct RoundCancelled {
    pub version: u8,
    pub round_id: u64,
    /// OrbshotError code that caused the cancellation.
    pub reason: u32,
}

#[event]
pub struct ClaimPaid {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
    pub wallet: Pubkey,
    pub lamports: u64,
}

#[event]
pub struct VaultClosed {
    pub version: u8,
    pub round_id: u64,
    pub returned_lamports: u64,
}

#[event]
pub struct ShotClosed {
    pub version: u8,
    pub round_id: u64,
    pub seat: u8,
    pub returned_lamports: u64,
}

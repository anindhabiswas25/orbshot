//! Account model (PRD §8.1). All accounts are base-layer only; none of these
//! is ever delegated to PER. Layout version 1.

use anchor_lang::prelude::*;

use crate::math::MAX_SEATS;
use crate::rules::RulesConfig;

pub const ACCOUNT_VERSION: u8 = 1;

/// Global singleton `[b"config"]`.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub version: u8,
    pub bump: u8,
    pub admin: Pubkey,
    /// `Pubkey::default()` when no rotation is pending.
    pub pending_admin: Pubkey,
    pub treasury: Pubkey,
    /// Blocks new rounds and joins only; existing obligations are unaffected.
    pub paused: bool,
    /// 0 until the first `publish_rules`.
    pub active_rules_version: u32,
    pub next_round_id: u64,
    /// The one nonterminal round, or `Pubkey::default()`.
    pub active_round: Pubkey,
}

/// Immutable published rules `[b"rules", version_u32_le]`.
#[account]
#[derive(InitSpace)]
pub struct Rules {
    pub version_layout: u8,
    pub bump: u8,
    pub config_hash: [u8; 32],
    pub published_at: i64,
    pub rules: RulesConfig,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum RoundStatus {
    /// Lobby accepting joins until full or `lobby_deadline`.
    Open,
    /// Roster frozen; pair selection and private setup (Steps 4-5).
    Preparing,
    /// t0/t_lock/t_end fixed; ACTIVE and LOCKED are derived from the clock.
    Scheduled,
    /// After t_end: snapshots, reveals and scoring (Steps 4-5).
    Settling,
    Finalized,
    Cancelled,
}

impl RoundStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Finalized | Self::Cancelled)
    }
}

/// One round `[b"round", id_u64_le]`. Fixed size: never reallocated.
#[account]
#[derive(InitSpace)]
pub struct Round {
    pub version: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub round_id: u64,
    pub status: RoundStatus,
    /// OrbshotError code (6000+) that cancelled the round, else 0.
    pub cancel_reason: u32,

    // ---- frozen at creation
    pub rules: Pubkey,
    pub rules_version: u32,
    pub rules_hash: [u8; 32],
    pub entry_lamports: u64,
    pub min_players: u8,
    pub max_players: u8,
    /// Paid round + vault rent; receives vault rent back on close.
    pub rent_payer: Pubkey,

    // ---- schedule (unix seconds; 0 = not set yet)
    pub created_at: i64,
    pub lobby_deadline: i64,
    pub sealed_at: i64,
    pub prep_deadline: i64,
    pub t0: i64,
    pub t_lock: i64,
    pub t_end: i64,
    pub settle_deadline: i64,
    pub ready: bool,

    // ---- roster, frozen at seal
    pub entry_count: u8,
    pub roster: [Pubkey; MAX_SEATS as usize],

    // ---- pair (Step 4)
    pub vrf_requested: bool,
    pub pair_selected: bool,
    pub asset_x: u16,
    pub asset_y: u16,
    pub randomness: [u8; 32],

    // ---- settlement evidence (Step 4): [x, y] mantissas, 0 = absent
    pub open_prices: [i64; 2],
    pub close_prices: [i64; 2],
    pub open_timestamp_us: u64,
    pub close_timestamp_us: u64,
    pub x: i64,
    pub y: i64,

    // ---- reveal and scoring (Step 5)
    pub registered_bitmap: u32,
    pub scored_bitmap: u32,
    pub valid_bitmap: u32,
    pub winner_bitmap: u32,
    pub has_best_score: bool,
    pub best_score: u64,

    // ---- accounting (lamports). Never derived from the raw vault balance.
    pub gross_deposits: u64,
    pub refund_liability: u64,
    pub prize_liability: u64,
    pub claimed_total: u64,
    pub valid_count: u8,
    pub winner_count: u8,
    pub per_winner_floor: u64,
    pub remainder: u64,

    // ---- Step 4 additions, carved from `reserved` so the byte layout (and
    // rounds already on chain) is unchanged.
    /// Base clock when `request_pair` ran; 0 = never.
    pub vrf_requested_at: i64,
    /// Base clock when the VRF callback chose the pair; 0 = not yet.
    pub pair_selected_at: i64,

    // ---- Step 5 additions, also carved from `reserved`.
    /// Seats whose blank ShotRecord exists.
    pub shot_bitmap: u32,
    /// Seats whose ShotRecord delegation `mark_ready` has verified on base.
    pub delegated_bitmap: u32,

    /// Room for later steps without reallocating live rounds.
    pub reserved: [u8; 40],
}

impl Round {
    /// Tracked lamports still owed to players.
    pub fn outstanding(&self) -> u64 {
        self.gross_deposits - self.claimed_total
    }
}

/// One seat's private prediction `[b"shot", round, wallet]` (PRD §7). Created
/// blank on base, armed with the frozen schedule and delegated to the TEE
/// validator before t0, written only inside the PER, and returned sealed after
/// t_end. Never contains choices while it is readable on base.
#[account]
#[derive(InitSpace)]
pub struct ShotRecord {
    pub version: u8,
    pub bump: u8,
    pub round: Pubkey,
    pub wallet: Pubkey,
    pub seat: u8,
    pub rules_hash: [u8; 32],
    pub max_shots: u8,
    /// Set by `delegate_shot` together with the schedule, immediately before
    /// delegation. Shot instructions refuse an unarmed record, so they can
    /// never run on a base copy.
    pub armed: bool,
    pub t0: i64,
    pub t_lock: i64,
    pub t_end: i64,
    /// Full-replacement counter; each accepted write is exactly +1.
    pub revision: u32,
    pub count: u8,
    /// Ascending; only `cells[..count]` is meaningful.
    pub cells: [u8; 2],
    /// PER clock of the last accepted write (0 = none).
    pub last_accepted_at: i64,
    pub sealed: bool,
    pub sealed_at: i64,
    /// Paid the record and its permission rent.
    pub rent_payer: Pubkey,
}

/// Which boundary a settlement snapshot describes. `kind as u8` (0 or 1, the
/// Borsh variant index) is the `kind_u8` in the Evidence seeds.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum SnapshotKind {
    /// Exactly `t0 * 1_000_000` µs.
    Open,
    /// Exactly `t_end * 1_000_000` µs.
    Close,
}

/// Write-once settlement evidence `[b"evidence", round, kind_u8]` (PRD §5.1).
/// Everything here came out of a Pyth payload verified on chain; index 0 is
/// the X asset and index 1 the Y asset.
#[account]
#[derive(InitSpace)]
pub struct Evidence {
    pub version: u8,
    pub bump: u8,
    pub round: Pubkey,
    pub kind: SnapshotKind,
    pub timestamp_us: u64,
    /// Signed channel ID (Pyth `ChannelId`; 3 = fixed_rate@200ms).
    pub channel_id: u8,
    pub feed_ids: [u32; 2],
    pub prices: [i64; 2],
    pub exponents: [i16; 2],
    pub confidences: [i64; 2],
    pub feed_update_us: [u64; 2],
    /// SHA-256 of the signed payload (the bytes the Ed25519 signature covers).
    pub payload_hash: [u8; 32],
    /// Trusted Pyth signer that signed the payload.
    pub signer: Pubkey,
    /// Verifier program that checked it.
    pub verifier: Pubkey,
    pub submitter: Pubkey,
    pub submitted_at: i64,
    pub submitted_slot: u64,
}

/// Native SOL escrow `[b"vault", round]`. Program-owned, never delegated.
/// Lamports = rent reserve + tracked deposits (+ any unsolicited donation,
/// which is never counted toward the pool).
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub version: u8,
    pub bump: u8,
    pub round: Pubkey,
    pub rent_payer: Pubkey,
}

/// One wallet's seat `[b"entry", round, wallet]`. Kept as a proof record.
#[account]
#[derive(InitSpace)]
pub struct Entry {
    pub version: u8,
    pub bump: u8,
    pub round: Pubkey,
    pub wallet: Pubkey,
    pub seat: u8,
    pub deposit_lamports: u64,
    pub joined_at: i64,
    pub rent_payer: Pubkey,
    // ---- post-close reveal (Step 5)
    pub revealed: bool,
    pub shot_count: u8,
    pub cells: [u8; 2],
    pub scored: bool,
    pub score: u64,
    // ---- claim
    pub claimed: bool,
    pub claimed_lamports: u64,
    pub reserved: [u8; 32],
}

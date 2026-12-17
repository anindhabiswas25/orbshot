//! Fixed account layouts, version 1. Every field is a byte array or `u8`, so
//! each struct has alignment 1 and is read in place after an exact-length,
//! owner, tag and version check (`validate::load`). Each account starts with
//! `tag, version, bump`. Field order is frozen; new fields only replace
//! `reserved` bytes. Offsets are pinned by `tests/layout.rs` and mirrored in
//! `packages/sdk/src/v2/layout.ts`.

use orbshot_spec::map::TILES;
use orbshot_spec::rules::RULES_LEN;
use orbshot_spec::{MAX_EXTRAS, MAX_MARKET_SHOTS, MAX_SEATS};

pub const VERSION: u8 = 1;

macro_rules! le {
    ($name:ident, $t:ty, $n:expr) => {
        #[repr(transparent)]
        #[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
        pub struct $name(pub [u8; $n]);
        impl $name {
            #[inline(always)]
            pub fn get(&self) -> $t {
                <$t>::from_le_bytes(self.0)
            }
            #[inline(always)]
            pub fn set(&mut self, v: $t) {
                self.0 = v.to_le_bytes();
            }
        }
    };
}
le!(U16, u16, 2);
le!(I16, i16, 2);
le!(U32, u32, 4);
le!(U64, u64, 8);
le!(I64, i64, 8);

pub type Key = [u8; 32];

/// Implemented by every layout: tag byte and exact length.
pub trait Layout: Sized {
    const TAG: u8;
    const LEN: usize = core::mem::size_of::<Self>();
}

macro_rules! layout {
    ($t:ty, $tag:expr) => {
        impl Layout for $t {
            const TAG: u8 = $tag;
        }
    };
}

// ================================================================ Config

#[repr(C)]
pub struct Config {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub pause: u8,
    pub _pad: [u8; 4],
    pub admin: Key,
    pub pending_admin: Key,
    /// Signs wallet-bound admission grants (queue service key).
    pub admission_signer: Key,
    /// Cluster binding (genesis hash) for grants and the mining map.
    pub cluster: Key,
    /// Hash of the active rules; new rounds use it.
    pub active_rules: Key,
    pub next_round_id: U64,
    /// Approved ORE ProgramData deploy slot. 0 = mining disabled. Any
    /// upgrade of the official program changes it and fails closed.
    pub ore_program_slot: U64,
    /// ORE's ProgramData account (BPF upgradeable loader).
    pub ore_programdata: Key,
    pub reserved: [u8; 32],
}
layout!(Config, 1);

// ================================================================ Arena

#[repr(C)]
pub struct Arena {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub has_active: u8,
    /// 0 none, 1 normal result, 2 cancelled.
    pub last_kind: u8,
    pub _pad: [u8; 3],
    pub active_round: U64,
    /// Last bound official ORE round: bindings are strictly increasing, so
    /// two games can never bind one ORE round.
    pub binding_high_water: U64,
    pub last_result_round: U64,
    pub completed: U64,
    pub cancelled: U64,
    pub reserved: [u8; 32],
}
layout!(Arena, 2);

pub const RESULT_NORMAL: u8 = 1;
pub const RESULT_CANCELLED: u8 = 2;

// ================================================================ Rules

#[repr(C)]
pub struct Rules {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 5],
    pub hash: Key,
    pub bytes: [u8; RULES_LEN],
}
layout!(Rules, 3);

// ================================================================ Round

pub mod status {
    pub const OPEN: u8 = 0;
    pub const PREPARING: u8 = 1;
    pub const SCHEDULED: u8 = 2;
    pub const SETTLING: u8 = 3;
    pub const FINALIZED: u8 = 4;
    pub const CANCELLED: u8 = 5;
}

pub mod rflag {
    pub const READY: u8 = 1;
    pub const PAIR_REQUESTED: u8 = 2;
    pub const PAIR_SELECTED: u8 = 4;
    pub const HAS_BEST: u8 = 8;
    pub const MAP_REQUESTED: u8 = 16;
    pub const MAPPED: u8 = 32;
    pub const OUTCOME: u8 = 64;
    pub const COMPLETED: u8 = 128;
}

pub mod aux {
    pub const VAULT_CLOSED: u8 = 1;
    pub const EVIDENCE_OPEN_CLOSED: u8 = 2;
    pub const EVIDENCE_CLOSE_CLOSED: u8 = 4;
    pub const OUTCOME_EMPTY: u8 = 8;
    pub const EVIDENCE_OPEN: u8 = 16;
    pub const EVIDENCE_CLOSE: u8 = 32;
    /// The canonical ORE round account was already closed (expired) when
    /// capture was attempted: the official outcome is MISSING, not verified.
    /// `OUTCOME` stays clear; the round can only end through RECOVERY (no
    /// normal result, no new funded round). Claims of what is owed stay open.
    pub const OUTCOME_MISSING: u8 = 64;
}

/// Per-seat component bitmaps (bit = seat), PRD §4.4.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Masks {
    pub funded: U32,
    pub shot: U32,
    pub delegated: U32,
    pub registered: U32,
    pub scored: U32,
    pub valid: U32,
    pub winner: U32,
    pub mining: U32,
    pub market: U32,
    pub release: U32,
    pub resolved: U32,
    pub no_deploy: U32,
    pub checkpoint: U32,
    pub sol: U32,
    pub ore: U32,
    pub closed: U32,
}

#[repr(C)]
pub struct Round {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub status: u8,
    pub flags: u8,
    pub aux: u8,
    /// Error code − 6000 that cancelled the round, else 0.
    pub cancel_reason: u8,
    pub round_id: U64,
    pub official_round: U64,
    pub rules_hash: Key,
    pub created_slot: U64,
    pub offer_deadline: I64,
    pub prep_deadline: I64,
    pub sealed_at: I64,
    pub t0: I64,
    pub t_lock: I64,
    pub t_end: I64,
    pub settle_deadline: I64,
    pub asset_x: U16,
    pub asset_y: U16,
    pub entry_count: u8,
    pub valid_count: u8,
    pub winner_count: u8,
    pub winning_square: u8,
    pub pair_randomness: Key,
    pub open_prices: [I64; 2],
    pub close_prices: [I64; 2],
    pub open_ts: U64,
    pub close_ts: U64,
    pub x: I64,
    pub y: I64,
    pub best_score: U64,
    pub m: Masks,
    pub gross_deposits: U64,
    pub refund_liability: U64,
    pub prize_liability: U64,
    pub claimed_total: U64,
    pub mining_reserved: U64,
    pub mining_deployed: U64,
    pub mining_released: U64,
    pub mining_sol_paid: U64,
    pub ore_paid: U64,
    pub selection_commit: Key,
    pub map: [u8; TILES],
    pub _pad2: [u8; 7],
    pub map_seed: Key,
    pub ore_entropy: Key,
    pub ore_winner: Key,
    pub rent_payer: Key,
    pub roster: [Key; MAX_SEATS as usize],
    pub reserved: [u8; 64],
}
layout!(Round, 4);

impl Round {
    pub fn has(&self, f: u8) -> bool {
        self.flags & f != 0
    }
    pub fn is_terminal(&self) -> bool {
        self.status == status::FINALIZED || self.status == status::CANCELLED
    }
}

// ================================================================ Vault

#[repr(C)]
pub struct Vault {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 5],
    pub round: Key,
    pub rent_payer: Key,
}
layout!(Vault, 5);

// ================================================================ Entry

pub mod eflag {
    pub const REVEALED: u8 = 1;
    pub const SCORED: u8 = 2;
    pub const MARKET_PAID: u8 = 4;
}

/// Mining lifecycle stored on chain (`SUBMITTED_OFFCHAIN` is a worker status).
pub mod mstate {
    pub const DISABLED: u8 = 0;
    pub const RESERVED: u8 = 1;
    pub const DEPLOYED: u8 = 2;
    pub const SKIPPED: u8 = 3;
    pub const CHECKPOINTED: u8 = 4;
    pub const SETTLED: u8 = 5;
}

/// Immutable skip reasons (PRD §5.4).
pub mod skip {
    pub const NONE: u8 = 0;
    pub const MARKET_CANCELLED: u8 = 1;
    pub const NO_VALID_SHOT: u8 = 2;
    pub const NO_MAPPED_PICK: u8 = 3;
    pub const WINDOW_CLOSED: u8 = 4;
    pub const BOARD_MOVED: u8 = 5;
    pub const DEPLOYMENTS_PAUSED: u8 = 6;
    pub const PROVIDER_CHANGED: u8 = 7;
}

#[repr(C)]
pub struct Entry {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub seat: u8,
    pub extras: u8,
    pub flags: u8,
    pub mining_state: u8,
    pub skip_reason: u8,
    pub wallet: Key,
    pub round: Key,
    /// Round-scoped session key authorized by the wallet's join signature.
    /// It may replace private picks only. Zero = revoked / none.
    pub session_signer: Key,
    pub rent_payer: Key,
    pub grant_nonce: U64,
    pub max_debit: U64,
    pub deposit: U64,
    pub joined_at: I64,
    pub market: [u8; MAX_MARKET_SHOTS],
    pub extra_cells: [u8; MAX_EXTRAS],
    pub auth_bump: u8,
    pub cells_n: u8,
    pub _pad: u8,
    pub score: U64,
    pub market_paid: U64,
    // ---- mining ledger (PRD §4.2), lamports
    pub cap: U64,
    pub unit: U64,
    pub setup_cap: U64,
    pub setup_actual: U64,
    /// Authority rent floor funded by this entry (returned at final sweep).
    pub floor: U64,
    /// Unsolicited lamports already in the authority at join.
    pub pre_balance: U64,
    pub requested_mask: U32,
    pub executed_mask: U32,
    pub deployed: U64,
    pub released: U64,
    pub recovered: U64,
    pub sol_paid: U64,
    pub ore_paid: U64,
    pub ore_gross: U64,
    pub checkpoint_slot: U64,
    pub reserved: [u8; 32],
}
layout!(Entry, 6);

impl Entry {
    pub fn has(&self, f: u8) -> bool {
        self.flags & f != 0
    }
}

// ================================================================ Shot (delegated)

#[repr(C)]
pub struct Shot {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub seat: u8,
    pub armed: u8,
    pub sealed: u8,
    pub extras: u8,
    pub _pad: u8,
    pub round: Key,
    pub wallet: Key,
    pub session_signer: Key,
    pub rules_hash: Key,
    pub t0: I64,
    pub t_lock: I64,
    pub t_end: I64,
    pub revision: U32,
    pub market: [u8; MAX_MARKET_SHOTS],
    pub extra_cells: [u8; MAX_EXTRAS],
    pub _pad2: [u8; 3],
    pub last_accepted_at: I64,
    pub sealed_at: I64,
    pub rent_payer: Key,
}
layout!(Shot, 7);

// ================================================================ Evidence

#[repr(C)]
pub struct Evidence {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub kind: u8,
    pub channel: u8,
    pub _pad: [u8; 3],
    pub round: Key,
    pub timestamp_us: U64,
    pub feed_ids: [U32; 2],
    pub prices: [I64; 2],
    pub exponents: [I16; 2],
    pub _pad2: [u8; 4],
    pub confidences: [I64; 2],
    pub feed_update_us: [U64; 2],
    pub payload_hash: Key,
    pub signer: Key,
    pub submitter: Key,
    pub submitted_slot: U64,
    pub rent_payer: Key,
}
layout!(Evidence, 8);

// ================================================================ WalletMiner

#[repr(C)]
pub struct WalletMiner {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub auth_bump: u8,
    /// One open mining obligation per wallet across rounds.
    pub open: u8,
    pub _pad: [u8; 3],
    pub wallet: Key,
    pub open_round: U64,
    pub rounds: U64,
    pub total_deployed: U64,
    pub total_sol_paid: U64,
    pub total_ore_paid: U64,
    pub rent_payer: Key,
}
layout!(WalletMiner, 9);

// ================================================================ Allow

/// On-chain beta allowlist entry, one per wallet (PDA `["allow", wallet]`).
/// `join_round` requires `allowed == 1`. Removal blocks new joins only: it
/// never touches a funded entry, its refunds or its payouts.
#[repr(C)]
pub struct Allow {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub allowed: u8,
    pub _pad: [u8; 4],
    pub wallet: Key,
    pub updated_slot: U64,
    pub rent_payer: Key,
}
layout!(Allow, 10);

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sizes_are_stable() {
        // Frozen v1 sizes, mirrored by packages/sdk/src/v2/layout.ts.
        assert_eq!(Config::LEN, 248);
        assert_eq!(Arena::LEN, 80);
        assert_eq!(Rules::LEN, 328);
        assert_eq!(Round::LEN, 1264);
        assert_eq!(Vault::LEN, 72);
        assert_eq!(Entry::LEN, 336);
        assert_eq!(Shot::LEN, 220);
        assert_eq!(Evidence::LEN, 248);
        assert_eq!(WalletMiner::LEN, 112);
        assert_eq!(Allow::LEN, 80);
        assert_eq!(core::mem::align_of::<Round>(), 1);
        assert_eq!(core::mem::align_of::<Entry>(), 1);
    }
}

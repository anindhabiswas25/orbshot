//! Canonical rules configuration and config hash (PRD §2.1, §2.2).
//!
//! `config_hash = SHA-256("orbshot:config:v1" || borsh(RulesConfig))`.
//! Field order **is** the hash: changing it changes every hash. The Borsh
//! layout is mirrored in packages/sdk/src/rules.ts and
//! fixtures/reference_model.py and pinned by the config_hash vectors.

use anchor_lang::prelude::*;

use crate::errors::OrbshotError;
use crate::math::{MAX_PRICE, MAX_SEATS, MAX_SHOTS, MAX_STEP_PPB, MIN_STEP_PPB, R};

pub const CONFIG_DOMAIN: &[u8] = b"orbshot:config:v1";
pub const MAX_ASSETS: usize = 8;
pub const MIN_ASSETS: usize = 3; // disclosed reduced pool; full product wants >= 4
pub const MIN_PLAYERS: u8 = 3;
/// Keeps every refund and prize above the rent-exempt minimum of an empty
/// wallet (890,880 lamports), so a claim to a drained wallet cannot fail on rent.
pub const MIN_ENTRY_LAMPORTS: u64 = 1_000_000;

/// Price channel the settlement evidence must come from.
pub const CHANNEL_FIXED_RATE_200MS: u8 = 1;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct AssetProfile {
    /// Orbshot's own asset ID. Not the Lazer feed ID.
    pub asset_id: u16,
    /// ASCII, zero-padded.
    pub ticker: [u8; 8],
    /// Pyth Pro (Lazer) numeric feed ID.
    pub lazer_feed_id: u32,
    /// Fixed price exponent; opening and closing snapshots must match it.
    pub exponent: i8,
    pub cell_step_ppb: u64,
    /// MagicBlock ER price feed account (display only, never settlement).
    pub er_feed: Pubkey,
    pub er_feed_owner: Pubkey,
    pub profile_version: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct RulesConfig {
    pub version: u32,
    pub program_version: u32,
    pub entry_lamports: u64,
    pub min_players: u8,
    pub max_players: u8,
    pub lobby_timeout_s: u32,
    pub prep_timeout_s: u32,
    pub start_lead_s: u32,
    pub prediction_s: u32,
    pub suspense_s: u32,
    pub settlement_window_s: u32,
    pub grid_cols: u8,
    pub grid_rows: u8,
    pub max_shots: u8,
    pub fee_bps: u16,
    pub channel: u8,
    pub max_staleness_us: u64,
    pub max_conf_bps: u16,
    pub max_price_mantissa: u64,
    pub max_abs_return_ppb: u64,
    /// Sorted ascending by `asset_id`, distinct.
    #[max_len(MAX_ASSETS)]
    pub assets: Vec<AssetProfile>,
}

impl RulesConfig {
    pub fn config_hash(&self) -> Result<[u8; 32]> {
        let mut bytes = Vec::with_capacity(512);
        self.serialize(&mut bytes)?;
        Ok(solana_sha256_hasher::hashv(&[CONFIG_DOMAIN, &bytes]).to_bytes())
    }

    /// Bounds a rules version must satisfy before `publish_rules` accepts it.
    pub fn validate(&self) -> core::result::Result<(), OrbshotError> {
        use OrbshotError::{InvalidRules, InvalidStep};
        let ok = self.version >= 1
            && self.entry_lamports >= MIN_ENTRY_LAMPORTS
            && MIN_PLAYERS <= self.min_players
            && self.min_players <= self.max_players
            && self.max_players <= MAX_SEATS
            && self.lobby_timeout_s > 0
            && self.prep_timeout_s > 0
            && self.prediction_s > 0
            && self.settlement_window_s > 0
            && self.grid_cols == 9
            && self.grid_rows == 9
            && (1..=MAX_SHOTS as u8).contains(&self.max_shots)
            && self.fee_bps == 0 // v1: no fee path exists
            && self.channel == CHANNEL_FIXED_RATE_200MS
            && self.max_staleness_us > 0
            && self.max_conf_bps > 0
            && self.max_conf_bps <= 10_000
            && self.max_price_mantissa > 0
            && self.max_price_mantissa <= MAX_PRICE as u64
            && self.max_abs_return_ppb > 0
            && self.max_abs_return_ppb <= R as u64
            && (MIN_ASSETS..=MAX_ASSETS).contains(&self.assets.len());
        if !ok {
            return Err(InvalidRules);
        }
        for (i, a) in self.assets.iter().enumerate() {
            if !(-12..=0).contains(&a.exponent)
                || a.er_feed == Pubkey::default()
                || a.er_feed_owner == Pubkey::default()
                || a.ticker.iter().all(|&b| b == 0)
            {
                return Err(InvalidRules);
            }
            if !(MIN_STEP_PPB..=MAX_STEP_PPB).contains(&a.cell_step_ppb) {
                return Err(InvalidStep);
            }
            if let Some(prev) = i.checked_sub(1).map(|j| &self.assets[j]) {
                if prev.asset_id >= a.asset_id {
                    return Err(InvalidRules); // must be sorted and distinct
                }
            }
            if self.assets[..i].iter().any(|p| p.lazer_feed_id == a.lazer_feed_id) {
                return Err(InvalidRules);
            }
        }
        Ok(())
    }
}

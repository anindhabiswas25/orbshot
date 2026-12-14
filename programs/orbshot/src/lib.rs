//! Orbshot on-chain program.
//!
//! Step 3: the money path (config, rules, lobby, native SOL escrow,
//! timeouts, claims).
//! Step 4: VRF pair selection, scheduling and Pyth settlement evidence.
//! Step 5: private shots in the PER, reveal, scoring and finalization.

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::ephemeral;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod pair;
pub mod rules;
pub mod seeds;
pub mod state;

pub use instructions::*;

declare_id!("7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh");

/// `#[ephemeral]` adds the undelegation callback the delegation program
/// invokes when a ShotRecord is returned to base.
#[ephemeral]
#[program]
pub mod orbshot {
    use super::*;

    // ---- admin (base)
    pub fn initialize_config(ctx: Context<InitializeConfig>, admin: Pubkey, treasury: Pubkey) -> Result<()> {
        instructions::admin::initialize_config_handler(ctx, admin, treasury)
    }

    pub fn publish_rules(ctx: Context<PublishRules>, rules: rules::RulesConfig) -> Result<()> {
        instructions::admin::publish_rules_handler(ctx, rules)
    }

    pub fn set_pause(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        instructions::admin::set_pause_handler(ctx, paused)
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        instructions::admin::propose_admin_handler(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        instructions::admin::accept_admin_handler(ctx)
    }

    // ---- lobby (base)
    pub fn create_round(ctx: Context<CreateRound>, expected_round_id: u64) -> Result<()> {
        instructions::lobby::create_round_handler(ctx, expected_round_id)
    }

    pub fn join_round(ctx: Context<JoinRound>, expected_rules_hash: [u8; 32], entry_lamports: u64) -> Result<()> {
        instructions::lobby::join_round_handler(ctx, expected_rules_hash, entry_lamports)
    }

    pub fn seal_lobby(ctx: Context<RoundTransition>) -> Result<()> {
        instructions::lobby::seal_lobby_handler(ctx)
    }

    pub fn cancel_timeout(ctx: Context<RoundTransition>) -> Result<()> {
        instructions::lobby::cancel_timeout_handler(ctx)
    }

    // ---- randomness, schedule and settlement evidence (base)
    pub fn request_pair(ctx: Context<RequestPair>) -> Result<()> {
        instructions::pair::request_pair_handler(ctx)
    }

    pub fn consume_vrf(ctx: Context<ConsumeVrf>, randomness: [u8; 32]) -> Result<()> {
        instructions::pair::consume_vrf_handler(ctx, randomness)
    }

    pub fn schedule_round(ctx: Context<RoundTransition>) -> Result<()> {
        instructions::pair::schedule_round_handler(ctx)
    }

    /// `message` must stay the first argument (see `instructions::oracle`).
    pub fn submit_snapshot(
        ctx: Context<SubmitSnapshot>,
        message: Vec<u8>,
        kind: state::SnapshotKind,
        ed25519_ix_index: u16,
    ) -> Result<()> {
        instructions::oracle::submit_snapshot_handler(ctx, message, kind, ed25519_ix_index)
    }

    // ---- private shot lane: base setup
    pub fn init_shot(ctx: Context<InitShot>) -> Result<()> {
        instructions::shots::init_shot_handler(ctx)
    }

    pub fn delegate_shot(ctx: Context<DelegateShot>) -> Result<()> {
        instructions::shots::delegate_shot_handler(ctx)
    }

    pub fn mark_ready<'info>(ctx: Context<'info, MarkReady<'info>>, seats: Vec<u8>) -> Result<()> {
        instructions::shots::mark_ready_handler(ctx, seats)
    }

    // ---- private shot lane: PER only
    pub fn init_permission(ctx: Context<InitPermission>) -> Result<()> {
        instructions::shots::init_permission_handler(ctx)
    }

    pub fn replace_shots(ctx: Context<ReplaceShots>, revision: u32, cells: Vec<u8>) -> Result<()> {
        instructions::shots::replace_shots_handler(ctx, revision, cells)
    }

    pub fn seal_and_return_shot(ctx: Context<SealAndReturnShot>) -> Result<()> {
        instructions::shots::seal_and_return_shot_handler(ctx)
    }

    // ---- reveal, scoring, finalization (base)
    pub fn register_reveal(ctx: Context<RegisterReveal>) -> Result<()> {
        instructions::settle::register_reveal_handler(ctx)
    }

    pub fn score_entry(ctx: Context<ScoreEntry>) -> Result<()> {
        instructions::settle::score_entry_handler(ctx)
    }

    pub fn finalize_round(ctx: Context<RoundTransition>) -> Result<()> {
        instructions::settle::finalize_round_handler(ctx)
    }

    // ---- money out (base)
    pub fn claim_for(ctx: Context<ClaimFor>) -> Result<()> {
        instructions::claim::claim_for_handler(ctx)
    }

    pub fn close_vault(ctx: Context<CloseVault>) -> Result<()> {
        instructions::claim::close_vault_handler(ctx)
    }

    /// Rent reclaim for a returned shot record of a terminal round.
    pub fn close_shot(ctx: Context<CloseShot>) -> Result<()> {
        instructions::claim::close_shot_handler(ctx)
    }

    /// Read-only helper: validates `rules` and returns its config hash, so
    /// clients can check their hash against the program's.
    pub fn check_rules(_ctx: Context<CheckRules>, rules: rules::RulesConfig) -> Result<[u8; 32]> {
        rules.validate()?;
        rules.config_hash()
    }
}

#[derive(Accounts)]
pub struct CheckRules {}

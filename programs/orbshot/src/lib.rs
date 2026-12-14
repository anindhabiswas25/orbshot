//! Orbshot on-chain program.
//!
//! Step 3: the money path (config, rules, lobby, native SOL escrow,
//! timeouts, claims). No MagicBlock dependency yet: VRF, oracle evidence and
//! the private shot lane arrive in Steps 4-5.

use anchor_lang::prelude::*;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod rules;
pub mod seeds;
pub mod state;

pub use instructions::*;

declare_id!("7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh");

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

    // ---- money out (base)
    pub fn claim_for(ctx: Context<ClaimFor>) -> Result<()> {
        instructions::claim::claim_for_handler(ctx)
    }

    pub fn close_vault(ctx: Context<CloseVault>) -> Result<()> {
        instructions::claim::close_vault_handler(ctx)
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

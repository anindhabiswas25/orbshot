//! Config, rules and admin rotation (PRD §8.2).

use anchor_lang::prelude::*;

use crate::errors::OrbshotError;
use crate::program::Orbshot;
use crate::rules::RulesConfig;
use crate::seeds;
use crate::state::*;

/// One-time setup. Only the program's upgrade authority may call it, so
/// nobody can front-run initialization after deploy.
#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [seeds::CONFIG],
        bump,
    )]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, Orbshot>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()))]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn initialize_config_handler(ctx: Context<InitializeConfig>, admin: Pubkey, treasury: Pubkey) -> Result<()> {
    require_keys_neq!(admin, Pubkey::default(), OrbshotError::InvalidRules);
    let config = &mut ctx.accounts.config;
    config.set_inner(Config {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.config,
        admin,
        pending_admin: Pubkey::default(),
        treasury,
        paused: false,
        active_rules_version: 0,
        next_round_id: 0,
        active_round: Pubkey::default(),
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(rules: RulesConfig)]
pub struct PublishRules<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = admin,
        space = 8 + Rules::INIT_SPACE,
        seeds = [seeds::RULES, &rules.version.to_le_bytes()],
        bump,
    )]
    pub rules_account: Box<Account<'info, Rules>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Publish an immutable new rules version. Versions are strictly sequential;
/// only rounds created afterwards use it.
pub fn publish_rules_handler(ctx: Context<PublishRules>, rules: RulesConfig) -> Result<()> {
    rules.validate()?;
    let config = &mut ctx.accounts.config;
    require!(
        rules.version == config.active_rules_version + 1,
        OrbshotError::InvalidRules
    );
    let hash = rules.config_hash()?;
    config.active_rules_version = rules.version;
    ctx.accounts.rules_account.set_inner(Rules {
        version_layout: ACCOUNT_VERSION,
        bump: ctx.bumps.rules_account,
        config_hash: hash,
        published_at: Clock::get()?.unix_timestamp,
        rules,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

pub fn set_pause_handler(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    Ok(())
}

pub fn propose_admin_handler(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
    ctx.accounts.config.pending_admin = new_admin; // default() cancels a proposal
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    #[account(
        mut,
        seeds = [seeds::CONFIG],
        bump = config.bump,
        constraint = config.pending_admin == pending_admin.key() @ OrbshotError::UnauthorizedSession,
    )]
    pub config: Account<'info, Config>,
    pub pending_admin: Signer<'info>,
}

pub fn accept_admin_handler(ctx: Context<AcceptAdmin>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require_keys_neq!(config.pending_admin, Pubkey::default(), OrbshotError::UnauthorizedSession);
    config.admin = config.pending_admin;
    config.pending_admin = Pubkey::default();
    Ok(())
}

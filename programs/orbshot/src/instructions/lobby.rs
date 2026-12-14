//! Round creation, joining, sealing and timeout cancellation (PRD §4.1, §8.2, §9.1).

use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

use crate::errors::OrbshotError;
use crate::events::*;
use crate::math::MAX_SEATS;
use crate::seeds;
use crate::state::*;

pub fn error_number(e: OrbshotError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

/// Terminal all-refund state. Every deposited seat is owed its deposit.
pub fn cancel(round: &mut Round, config: &mut Config, round_key: Pubkey, reason: OrbshotError) {
    round.status = RoundStatus::Cancelled;
    round.cancel_reason = error_number(reason);
    round.refund_liability = round.gross_deposits;
    round.prize_liability = 0;
    if config.active_round == round_key {
        config.active_round = Pubkey::default();
    }
    emit!(RoundCancelled {
        version: EVENT_VERSION,
        round_id: round.round_id,
        reason: round.cancel_reason,
    });
}

#[derive(Accounts)]
#[instruction(expected_round_id: u64)]
pub struct CreateRound<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [seeds::RULES, &config.active_rules_version.to_le_bytes()],
        bump = rules.bump,
    )]
    pub rules: Box<Account<'info, Rules>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Round::INIT_SPACE,
        seeds = [seeds::ROUND, &expected_round_id.to_le_bytes()],
        bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Vault::INIT_SPACE,
        seeds = [seeds::VAULT, round.key().as_ref()],
        bump,
    )]
    pub vault: Account<'info, Vault>,
    /// Keeper or any funded payer; pays round and vault rent and gets the
    /// vault rent back on close.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

pub fn create_round_handler(ctx: Context<CreateRound>, expected_round_id: u64) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require!(!config.paused, OrbshotError::Paused);
    require!(config.active_rules_version > 0, OrbshotError::InvalidRules);
    require!(expected_round_id == config.next_round_id, OrbshotError::WrongRound);
    require_keys_eq!(config.active_round, Pubkey::default(), OrbshotError::WrongPhase);

    let rules = &ctx.accounts.rules;
    let r = &rules.rules;
    let now = now()?;
    let round_key = ctx.accounts.round.key();
    let lobby_deadline = now
        .checked_add(r.lobby_timeout_s as i64)
        .ok_or(OrbshotError::ArithmeticOverflow)?;

    let round = &mut ctx.accounts.round;
    round.version = ACCOUNT_VERSION;
    round.bump = ctx.bumps.round;
    round.vault_bump = ctx.bumps.vault;
    round.round_id = expected_round_id;
    round.status = RoundStatus::Open;
    round.rules = rules.key();
    round.rules_version = r.version;
    round.rules_hash = rules.config_hash;
    round.entry_lamports = r.entry_lamports;
    round.min_players = r.min_players;
    round.max_players = r.max_players;
    round.rent_payer = ctx.accounts.payer.key();
    round.created_at = now;
    round.lobby_deadline = lobby_deadline;

    ctx.accounts.vault.set_inner(Vault {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.vault,
        round: round_key,
        rent_payer: ctx.accounts.payer.key(),
    });

    config.next_round_id = config
        .next_round_id
        .checked_add(1)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    config.active_round = round_key;

    emit!(RoundCreated {
        version: EVENT_VERSION,
        round_id: expected_round_id,
        rules_version: r.version,
        config_hash: rules.config_hash,
        entry_lamports: r.entry_lamports,
        lobby_deadline,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct JoinRound<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(
        mut,
        seeds = [seeds::VAULT, round.key().as_ref()],
        bump = round.vault_bump,
        has_one = round @ OrbshotError::WrongRound,
    )]
    pub vault: Account<'info, Vault>,
    /// `init_if_needed` so a second join returns `AlreadyJoined` instead of a
    /// generic "account in use" error; the handler rejects initialized entries.
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Entry::INIT_SPACE,
        seeds = [seeds::ENTRY, round.key().as_ref(), wallet.key().as_ref()],
        bump,
    )]
    pub entry: Account<'info, Entry>,
    /// Deposits the entry from its own balance.
    #[account(mut)]
    pub wallet: Signer<'info>,
    /// Pays Entry rent. May be the wallet itself or a sponsor.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

pub fn join_round_handler(ctx: Context<JoinRound>, expected_rules_hash: [u8; 32], entry_lamports: u64) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(!ctx.accounts.config.paused, OrbshotError::Paused);
    require!(round.status == RoundStatus::Open, OrbshotError::WrongPhase);
    require!(now()? < round.lobby_deadline, OrbshotError::LobbyExpired);
    require!(round.entry_count < round.max_players, OrbshotError::LobbyFull);
    require!(expected_rules_hash == round.rules_hash, OrbshotError::WrongRulesHash);
    require!(entry_lamports == round.entry_lamports, OrbshotError::WrongEntryAmount);

    let entry = &mut ctx.accounts.entry;
    require!(entry.version == 0, OrbshotError::AlreadyJoined);

    // Atomic with the Entry creation and roster append below.
    transfer(
        CpiContext::new(
            ctx.accounts.system_program.key(),
            Transfer {
                from: ctx.accounts.wallet.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
            },
        ),
        entry_lamports,
    )?;

    let seat = round.entry_count;
    debug_assert!(seat < MAX_SEATS);
    let wallet = ctx.accounts.wallet.key();
    round.roster[seat as usize] = wallet;
    round.entry_count = seat + 1;
    round.gross_deposits = round
        .gross_deposits
        .checked_add(entry_lamports)
        .ok_or(OrbshotError::ArithmeticOverflow)?;

    entry.set_inner(Entry {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.entry,
        round: round.key(),
        wallet,
        seat,
        deposit_lamports: entry_lamports,
        joined_at: now()?,
        rent_payer: ctx.accounts.payer.key(),
        revealed: false,
        shot_count: 0,
        cells: [0; 2],
        scored: false,
        score: 0,
        claimed: false,
        claimed_lamports: 0,
        reserved: [0; 32],
    });

    emit!(PlayerJoined {
        version: EVENT_VERSION,
        round_id: round.round_id,
        seat,
        wallet,
        entry_count: round.entry_count,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RoundTransition<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(seeds = [seeds::RULES, &round.rules_version.to_le_bytes()], bump = rules.bump)]
    pub rules: Box<Account<'info, Rules>>,
}

/// Permissionless. Freezes the roster when the lobby is full or its deadline
/// has passed; cancels if fewer than `min_players` joined.
pub fn seal_lobby_handler(ctx: Context<RoundTransition>) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Open, OrbshotError::WrongPhase);
    let now = now()?;
    let full = round.entry_count == round.max_players;
    require!(full || now >= round.lobby_deadline, OrbshotError::WrongPhase);

    round.sealed_at = now;
    if round.entry_count < round.min_players {
        cancel(round, &mut ctx.accounts.config, round_key, OrbshotError::InsufficientPlayers);
        return Ok(());
    }
    round.status = RoundStatus::Preparing;
    round.prep_deadline = now
        .checked_add(ctx.accounts.rules.rules.prep_timeout_s as i64)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    emit!(LobbySealed {
        version: EVENT_VERSION,
        round_id: round.round_id,
        entry_count: round.entry_count,
    });
    Ok(())
}

/// Permissionless all-refund cancel once a deadline has been missed. A
/// cancel at exactly the settlement deadline wins over finalize.
pub fn cancel_timeout_handler(ctx: Context<RoundTransition>) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    let now = now()?;
    let reason = match round.status {
        RoundStatus::Finalized | RoundStatus::Cancelled => return err!(OrbshotError::AlreadyFinalized),
        RoundStatus::Open if now >= round.lobby_deadline && round.entry_count < round.min_players => {
            OrbshotError::InsufficientPlayers
        }
        RoundStatus::Preparing if now >= round.prep_deadline => OrbshotError::PrepExpired,
        RoundStatus::Scheduled | RoundStatus::Settling if !round.ready && now >= round.t0 => {
            OrbshotError::NotReady
        }
        RoundStatus::Scheduled | RoundStatus::Settling if now >= round.settle_deadline => {
            OrbshotError::SettlementExpired
        }
        _ => return err!(OrbshotError::WrongPhase),
    };
    if round.sealed_at == 0 {
        round.sealed_at = now;
    }
    cancel(round, &mut ctx.accounts.config, round_key, reason);
    Ok(())
}

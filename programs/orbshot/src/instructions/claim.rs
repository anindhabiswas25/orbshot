//! Claims and vault close (PRD §8.2, §9.1, §9.3).

use anchor_lang::prelude::*;

use crate::errors::OrbshotError;
use crate::events::*;
use crate::math;
use crate::seeds;
use crate::state::*;

/// Entitlement derived from immutable round fields; never from the vault balance.
pub fn entitlement(round: &Round, entry: &Entry) -> Result<u64> {
    Ok(match round.status {
        RoundStatus::Cancelled => math::cancelled_entitlement(entry.deposit_lamports),
        RoundStatus::Finalized => math::finalized_entitlement(
            entry.seat,
            round.entry_count,
            round.entry_lamports,
            round.valid_bitmap,
            round.winner_bitmap,
        )?,
        _ => return err!(OrbshotError::WrongPhase),
    })
}

#[derive(Accounts)]
pub struct ClaimFor<'info> {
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
    #[account(
        mut,
        seeds = [seeds::ENTRY, round.key().as_ref(), wallet.key().as_ref()],
        bump = entry.bump,
        has_one = round @ OrbshotError::WrongRound,
        has_one = wallet @ OrbshotError::NoEntitlement,
    )]
    pub entry: Account<'info, Entry>,
    /// The original entry wallet; no alternate recipient is possible.
    /// CHECK: address pinned by `entry.has_one = wallet` and the entry seeds.
    #[account(mut)]
    pub wallet: UncheckedAccount<'info>,
}

/// Permissionless: anyone may pay the fee; lamports go only to `entry.wallet`.
pub fn claim_for_handler(ctx: Context<ClaimFor>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    let entry = &mut ctx.accounts.entry;
    require!(round.status.is_terminal(), OrbshotError::WrongPhase);
    require!(!entry.claimed, OrbshotError::AlreadyClaimed);
    let amount = entitlement(round, entry)?;
    require!(amount > 0, OrbshotError::NoEntitlement);

    let vault_info = ctx.accounts.vault.to_account_info();
    let rent_min = Rent::get()?.minimum_balance(vault_info.data_len());
    let outstanding = round.outstanding();
    require!(amount <= outstanding, OrbshotError::VaultInsolvent);
    let required = rent_min
        .checked_add(outstanding)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    require!(vault_info.lamports() >= required, OrbshotError::VaultInsolvent);

    vault_info.sub_lamports(amount)?;
    ctx.accounts.wallet.add_lamports(amount)?;

    entry.claimed = true;
    entry.claimed_lamports = amount;
    round.claimed_total = round
        .claimed_total
        .checked_add(amount)
        .ok_or(OrbshotError::ArithmeticOverflow)?;

    emit!(ClaimPaid {
        version: EVENT_VERSION,
        round_id: round.round_id,
        seat: entry.seat,
        wallet: entry.wallet,
        lamports: amount,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseVault<'info> {
    #[account(seeds = [seeds::ROUND, &round.round_id.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(
        mut,
        close = rent_payer,
        seeds = [seeds::VAULT, round.key().as_ref()],
        bump = round.vault_bump,
        has_one = round @ OrbshotError::WrongRound,
        has_one = rent_payer @ OrbshotError::WrongRound,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: pinned by `vault.has_one = rent_payer`; receives rent and any
    /// unsolicited surplus (PRD §9.1, v1 policy).
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

/// Permissionless once every positive entitlement has been paid.
pub fn close_vault_handler(ctx: Context<CloseVault>) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(round.status.is_terminal(), OrbshotError::WrongPhase);
    require!(round.outstanding() == 0, OrbshotError::OutstandingLiability);
    emit!(VaultClosed {
        version: EVENT_VERSION,
        round_id: round.round_id,
        returned_lamports: ctx.accounts.vault.to_account_info().lamports(),
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseShot<'info> {
    #[account(seeds = [seeds::ROUND, &round.round_id.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    /// `Account` checks owner and discriminator: a record still delegated to
    /// the PER (owned by the delegation program) cannot be closed.
    #[account(
        mut,
        close = rent_payer,
        seeds = [seeds::SHOT, round.key().as_ref(), shot.wallet.as_ref()],
        bump = shot.bump,
        has_one = round @ OrbshotError::WrongRound,
        has_one = rent_payer @ OrbshotError::WrongRound,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
    /// CHECK: pinned by `shot.has_one = rent_payer` (the storage sponsor).
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

/// Permissionless rent reclaim for a shot record back on base after the
/// round is terminal. The outcome already lives in Round/Entry (revealed
/// cells are copied by `register_reveal`), so nothing settlement needs is
/// lost; `init_shot` only runs while PREPARING, so the record cannot be
/// recreated. The ER-side permission account's rent is not reachable here.
pub fn close_shot_handler(ctx: Context<CloseShot>) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(round.status.is_terminal(), OrbshotError::WrongPhase);
    let shot = &ctx.accounts.shot;
    emit!(ShotClosed {
        version: EVENT_VERSION,
        round_id: round.round_id,
        seat: shot.seat,
        returned_lamports: shot.to_account_info().lamports(),
    });
    Ok(())
}

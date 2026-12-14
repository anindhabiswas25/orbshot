//! Reveal, scoring and finalization on base (PRD §4.1, §8.2, §9.1, §10.1).
//! Mirrors `settle()` in fixtures/reference_model.py.

use anchor_lang::prelude::*;

use crate::errors::OrbshotError;
use crate::events::*;
use crate::instructions::lobby::cancel;
use crate::math::{self, low_mask, WinnerSet};
use crate::seeds;
use crate::state::*;

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

/// Both snapshots accepted, so `round.x` / `round.y` are final.
pub fn orb_settled(round: &Round) -> bool {
    round.open_timestamp_us != 0 && round.close_timestamp_us != 0
}

/// Settlement window: after t_end, before the deadline (at the deadline the
/// timeout wins), on a round that was ready.
fn require_settling(round: &Round, now: i64) -> Result<()> {
    require!(
        matches!(round.status, RoundStatus::Scheduled | RoundStatus::Settling),
        OrbshotError::WrongPhase
    );
    require!(round.ready, OrbshotError::NotReady);
    require!(now >= round.t_end, OrbshotError::RevealTooEarly);
    require!(now < round.settle_deadline, OrbshotError::SettlementExpired);
    Ok(())
}

/// Score one registered seat and fold it into the round's winner set. A seat
/// with no shots is invalid (refunded at finalization, never a winner).
fn score(round: &mut Round, entry: &mut Entry) -> Result<()> {
    let bit = 1u32 << entry.seat;
    let valid = entry.shot_count > 0;
    let s = if valid {
        math::entry_score(&entry.cells[..entry.shot_count as usize], round.x, round.y)?
    } else {
        0
    };
    if valid {
        let folded = WinnerSet {
            best_score: round.has_best_score.then_some(round.best_score),
            winner_bitmap: round.winner_bitmap,
        }
        .fold(entry.seat, s);
        round.has_best_score = true;
        round.best_score = folded.best_score.unwrap_or(0);
        round.winner_bitmap = folded.winner_bitmap;
        round.valid_bitmap |= bit;
        round.valid_count += 1;
    }
    round.scored_bitmap |= bit;
    entry.scored = true;
    entry.score = s;
    emit!(EntryScored { version: EVENT_VERSION, round_id: round.round_id, seat: entry.seat, valid, score: s });
    Ok(())
}

#[derive(Accounts)]
pub struct RegisterReveal<'info> {
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(
        mut,
        seeds = [seeds::ENTRY, round.key().as_ref(), entry.wallet.as_ref()],
        bump = entry.bump,
        has_one = round @ OrbshotError::WrongRound,
    )]
    pub entry: Box<Account<'info, Entry>>,
    /// Must be back under this program's ownership: `Account` checks the
    /// owner, discriminator and (with the seeds) that it is the canonical PDA.
    #[account(
        seeds = [seeds::SHOT, round.key().as_ref(), entry.wallet.as_ref()],
        bump = shot.bump,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
}

/// Permissionless. Copies a returned, sealed record into its Entry (the shot
/// cells become public only now) and scores it if the orb is settled.
/// Registering a seat twice is a no-op.
pub fn register_reveal_handler(ctx: Context<RegisterReveal>) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    let entry = &mut ctx.accounts.entry;
    let shot = &ctx.accounts.shot;
    require_settling(round, now()?)?;
    let bit = 1u32 << entry.seat;
    if round.registered_bitmap & bit != 0 {
        msg!("seat already registered");
        return Ok(());
    }
    require!(shot.sealed, OrbshotError::MissingReveal);
    require!(
        shot.armed
            && shot.round == round_key
            && shot.wallet == entry.wallet
            && shot.seat == entry.seat
            && shot.rules_hash == round.rules_hash
            && (shot.t0, shot.t_lock, shot.t_end) == (round.t0, round.t_lock, round.t_end),
        OrbshotError::InvalidDelegation
    );
    let count = shot.count as usize;
    require!(count <= shot.max_shots as usize && count <= 2, OrbshotError::InvalidShotCount);
    if count > 0 {
        math::validate_cells(&shot.cells[..count])?;
        // Defence in depth: the PER only accepts writes inside the window.
        require!(
            round.t0 <= shot.last_accepted_at && shot.last_accepted_at < round.t_lock,
            OrbshotError::InputClosed
        );
    }

    entry.revealed = true;
    entry.shot_count = shot.count;
    entry.cells = [0; 2];
    entry.cells[..count].copy_from_slice(&shot.cells[..count]);
    round.registered_bitmap |= bit;
    emit!(RevealRegistered {
        version: EVENT_VERSION,
        round_id: round.round_id,
        seat: entry.seat,
        shot_count: entry.shot_count,
        cells: entry.cells,
    });
    if orb_settled(round) {
        score(round, entry)?;
    }
    Ok(())
}

#[derive(Accounts)]
pub struct ScoreEntry<'info> {
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(
        mut,
        seeds = [seeds::ENTRY, round.key().as_ref(), entry.wallet.as_ref()],
        bump = entry.bump,
        has_one = round @ OrbshotError::WrongRound,
    )]
    pub entry: Box<Account<'info, Entry>>,
}

/// Permissionless: scores a seat registered before both snapshots existed.
pub fn score_entry_handler(ctx: Context<ScoreEntry>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    let entry = &mut ctx.accounts.entry;
    require_settling(round, now()?)?;
    require!(orb_settled(round), OrbshotError::WrongPhase);
    let bit = 1u32 << entry.seat;
    require!(round.registered_bitmap & bit != 0, OrbshotError::MissingReveal);
    if round.scored_bitmap & bit != 0 {
        msg!("seat already scored");
        return Ok(());
    }
    score(round, entry)
}

/// Permissionless: every seat registered and scored. Fewer than
/// `min_players` valid seats cancels with all refunds; otherwise the result
/// and every entitlement are fixed (PRD §9.1).
pub fn finalize_round_handler(ctx: Context<crate::RoundTransition>) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Settling, OrbshotError::WrongPhase);
    require!(now()? < round.settle_deadline, OrbshotError::SettlementExpired);
    let all = low_mask(round.entry_count);
    require!(round.registered_bitmap == all && round.scored_bitmap == all, OrbshotError::MissingReveal);

    if round.valid_count < round.min_players {
        cancel(round, &mut ctx.accounts.config, round_key, OrbshotError::InsufficientPlayers);
        return Ok(());
    }
    let pool = (round.valid_count as u64)
        .checked_mul(round.entry_lamports)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    let invalid = (round.entry_count - round.valid_count) as u64;
    let w = round.winner_bitmap.count_ones() as u64;
    require!(w > 0, OrbshotError::InvalidRoster);
    round.prize_liability = pool;
    round.refund_liability = invalid
        .checked_mul(round.entry_lamports)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    round.winner_count = w as u8;
    round.per_winner_floor = pool / w;
    round.remainder = pool % w;
    round.status = RoundStatus::Finalized;
    if ctx.accounts.config.active_round == round_key {
        ctx.accounts.config.active_round = Pubkey::default();
    }
    emit!(RoundFinalized {
        version: EVENT_VERSION,
        round_id: round.round_id,
        x: round.x,
        y: round.y,
        best_score: round.best_score,
        valid_bitmap: round.valid_bitmap,
        winner_bitmap: round.winner_bitmap,
    });
    Ok(())
}

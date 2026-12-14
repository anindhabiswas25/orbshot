//! VRF pair selection and scheduling (PRD §4.1, §4.2, §6).

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{vrf, vrf_callback};
use ephemeral_rollups_sdk::vrf::{
    consts::DEFAULT_QUEUE,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

use crate::errors::OrbshotError;
use crate::events::*;
use crate::pair::{select_pair, vrf_caller_seed};
use crate::seeds;
use crate::state::*;

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

#[vrf]
#[derive(Accounts)]
pub struct RequestPair<'info> {
    /// Funded keeper; pays the VRF request fee.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    /// CHECK: the base-layer VRF queue, pinned.
    #[account(mut, address = DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

/// Permissionless, once per round, while PREPARING and before the
/// preparation deadline. A failed or lost request is never retried: the
/// round times out and refunds (PRD §6).
pub fn request_pair_handler(ctx: Context<RequestPair>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Preparing, OrbshotError::WrongPhase);
    require!(!round.vrf_requested, OrbshotError::VrfAlreadyRequested);
    let now = now()?;
    require!(now < round.prep_deadline, OrbshotError::PrepExpired);

    let round_key = round.key();
    let caller_seed = vrf_caller_seed(&round_key.to_bytes(), &round.rules_hash);
    round.vrf_requested = true;
    round.vrf_requested_at = now;
    let round_id = round.round_id;
    let rules = round.rules;

    let ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: ctx.accounts.payer.key(),
            oracle_queue: ctx.accounts.oracle_queue.key(),
            callback_program_id: crate::ID,
            callback_discriminator: crate::instruction::ConsumeVrf::DISCRIMINATOR.to_vec(),
            caller_seed,
            accounts_metas: Some(vec![
                SerializableAccountMeta { pubkey: round_key, is_signer: false, is_writable: true },
                SerializableAccountMeta { pubkey: rules, is_signer: false, is_writable: false },
            ]),
            ..Default::default()
        },
        ctx.accounts.program_identity.key(),
    );
    ctx.accounts
        .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;

    emit!(PairRequested { version: EVENT_VERSION, round_id, caller_seed });
    Ok(())
}

#[vrf_callback]
#[derive(Accounts)]
pub struct ConsumeVrf<'info> {
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(address = round.rules @ OrbshotError::WrongRound)]
    pub rules: Box<Account<'info, Rules>>,
}

/// VRF callback, signed by this program's scoped VRF identity (enforced by
/// `#[vrf_callback]`). Callbacks have no age limit, so anything unexpected
/// (late, duplicate, or for a round no longer PREPARING) is a logged no-op,
/// never an error and never a state change (PRD §6).
pub fn consume_vrf_handler(ctx: Context<ConsumeVrf>, randomness: [u8; 32]) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    if round.status != RoundStatus::Preparing || !round.vrf_requested || round.pair_selected {
        msg!("ignoring unexpected VRF callback");
        return Ok(());
    }
    let ids: Vec<u16> = ctx.accounts.rules.rules.assets.iter().map(|a| a.asset_id).collect();
    let Some((x, y)) = select_pair(&round_key.to_bytes(), &randomness, &ids) else {
        // Practically unreachable; the round times out and refunds.
        msg!("pair selection exhausted");
        return Ok(());
    };
    round.asset_x = x;
    round.asset_y = y;
    round.randomness = randomness;
    round.pair_selected = true;
    round.pair_selected_at = now()?;
    emit!(PairSelected {
        version: EVENT_VERSION,
        round_id: round.round_id,
        asset_x: x,
        asset_y: y,
        randomness,
    });
    Ok(())
}

/// Permissionless once the pair is fixed. `t0 = now + start_lead_s`, which
/// must fall before the preparation deadline; the rest of the schedule
/// follows from the frozen rules and never moves (PRD §4.2).
/// Requires every seat's blank ShotRecord (`init_shot`).
pub fn schedule_round_handler(ctx: Context<crate::RoundTransition>) -> Result<()> {
    let r = &ctx.accounts.rules.rules;
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Preparing, OrbshotError::WrongPhase);
    require!(round.pair_selected, OrbshotError::WrongPhase);
    // Every seat has its blank private record before the schedule is fixed.
    require!(
        round.shot_bitmap == crate::math::low_mask(round.entry_count),
        OrbshotError::MissingShotRecord
    );
    let now = now()?;
    let add = |a: i64, b: u32| a.checked_add(b as i64).ok_or(OrbshotError::ArithmeticOverflow);
    let t0 = add(now, r.start_lead_s)?;
    require!(t0 < round.prep_deadline, OrbshotError::PrepExpired);
    let t_lock = add(t0, r.prediction_s)?;
    let t_end = add(t_lock, r.suspense_s)?;
    let settle_deadline = add(t_end, r.settlement_window_s)?;

    round.t0 = t0;
    round.t_lock = t_lock;
    round.t_end = t_end;
    round.settle_deadline = settle_deadline;
    round.status = RoundStatus::Scheduled;
    emit!(RoundScheduled {
        version: EVENT_VERSION,
        round_id: round.round_id,
        t0,
        t_lock,
        t_end,
        settlement_deadline: settle_deadline,
    });
    Ok(())
}

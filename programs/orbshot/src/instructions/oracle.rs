//! Settlement evidence: Pyth Pro (Lazer) signed exact-time prices (PRD §5.1).
//!
//! Transaction shape: an Ed25519 verify instruction (top level, earlier in the
//! same transaction), then `submit_snapshot`. `message` must be the first
//! argument, so the signed bytes sit at offset 12 of this instruction's data
//! (8-byte discriminator + 4-byte Vec length), where the Ed25519 instruction
//! points. The verifier checks that link, the signature and the trusted signer.

use anchor_lang::prelude::*;
use pyth_lazer_solana_contract::protocol::{
    payload::{PayloadData, PayloadPropertyValue},
    ChannelId,
};

use crate::errors::OrbshotError;
use crate::events::*;
use crate::instructions::lobby::cancel;
use crate::math::{self, R};
use crate::rules::{AssetProfile, RulesConfig, CHANNEL_FIXED_RATE_200MS};
use crate::seeds;
use crate::state::*;

/// Byte offset of `message` inside this instruction's data.
pub const MESSAGE_OFFSET: u16 = 12;
const MICROS: u64 = 1_000_000;

#[derive(Accounts)]
#[instruction(message: Vec<u8>, kind: SnapshotKind)]
pub struct SubmitSnapshot<'info> {
    /// Anyone. Pays the evidence rent and the verifier's per-update fee.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// Written only if an out-of-bounds return cancels the round.
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(address = round.rules @ OrbshotError::WrongRound)]
    pub rules: Box<Account<'info, Rules>>,
    /// `init_if_needed`: a replay reaches the handler, which treats an
    /// identical proof as a no-op and a conflicting one as an incident.
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Evidence::INIT_SPACE,
        seeds = [seeds::EVIDENCE, round.key().as_ref(), &[kind as u8]],
        bump,
    )]
    pub evidence: Box<Account<'info, Evidence>>,
    /// CHECK: pinned to the official Pyth Lazer verifier.
    #[account(address = pyth_lazer_solana_contract::ID)]
    pub pyth_program: UncheckedAccount<'info>,
    /// CHECK: pinned; the verifier deserializes it and reads the trusted signers.
    #[account(address = pyth_lazer_solana_contract::STORAGE_ID)]
    pub pyth_storage: UncheckedAccount<'info>,
    /// CHECK: the verifier enforces `storage.treasury == treasury`.
    #[account(mut)]
    pub pyth_treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: pinned to the instructions sysvar.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

/// One feed's checked values.
#[derive(Clone, Copy, PartialEq, Eq)]
struct FeedValue {
    feed_id: u32,
    price: i64,
    exponent: i16,
    confidence: i64,
    updated_us: u64,
}

/// Signed Pyth channel ID that a rules `channel` value requires.
fn expected_channel(channel: u8) -> Result<ChannelId> {
    match channel {
        CHANNEL_FIXED_RATE_200MS => Ok(ChannelId::FIXED_RATE_200),
        _ => err!(OrbshotError::InvalidRules),
    }
}

fn asset(rules: &RulesConfig, asset_id: u16) -> Result<&AssetProfile> {
    rules
        .assets
        .iter()
        .find(|a| a.asset_id == asset_id)
        .ok_or(error!(OrbshotError::WrongFeed))
}

/// PRD §5.1 per-feed policy. Every property is required: a payload without
/// one fails, so carried-forward, future or unqualified data is never used.
fn check_feed(data: &PayloadData, profile: &AssetProfile, rules: &RulesConfig, snapshot_us: u64) -> Result<FeedValue> {
    let feed = data
        .feeds
        .iter()
        .find(|f| f.feed_id.0 == profile.lazer_feed_id)
        .ok_or(error!(OrbshotError::WrongFeed))?;
    let (mut price, mut exponent, mut conf, mut updated) = (None, None, None, None);
    for p in &feed.properties {
        match p {
            PayloadPropertyValue::Price(v) => price = Some(v.map(|x| x.mantissa_i64())),
            PayloadPropertyValue::Exponent(v) => exponent = Some(*v),
            PayloadPropertyValue::Confidence(v) => conf = Some(v.map(|x| x.mantissa_i64())),
            PayloadPropertyValue::FeedUpdateTimestamp(v) => updated = Some(v.map(|t| t.as_micros())),
            _ => {}
        }
    }
    let price = price.flatten().ok_or(error!(OrbshotError::InvalidPrice))?;
    let exponent = exponent.ok_or(error!(OrbshotError::InvalidPrice))?;
    // Pyth encodes a zero confidence as absent; absent is rejected.
    let confidence = conf.flatten().ok_or(error!(OrbshotError::BadConfidence))?;
    let updated_us = updated.flatten().ok_or(error!(OrbshotError::StalePrice))?;

    require!(
        price > 0 && price as u64 <= rules.max_price_mantissa,
        OrbshotError::InvalidPrice
    );
    require!(exponent == profile.exponent as i16, OrbshotError::InvalidPrice);
    require!(confidence >= 0, OrbshotError::BadConfidence);
    require!(
        confidence as i128 * 10_000 <= price as i128 * rules.max_conf_bps as i128,
        OrbshotError::BadConfidence
    );
    // 0 <= snapshot - update <= max staleness: no future data, nothing stale.
    require!(updated_us <= snapshot_us, OrbshotError::StalePrice);
    require!(snapshot_us - updated_us <= rules.max_staleness_us, OrbshotError::StalePrice);
    Ok(FeedValue { feed_id: profile.lazer_feed_id, price, exponent, confidence, updated_us })
}

/// `|close - open| / open <= max_abs_return_ppb / R`, in wide integers.
fn within_return_bound(open: i64, close: i64, max_abs_return_ppb: u64) -> bool {
    let delta = (close as i128 - open as i128).abs();
    delta * R <= open as i128 * max_abs_return_ppb as i128
}

pub fn submit_snapshot_handler(
    ctx: Context<SubmitSnapshot>,
    message: Vec<u8>,
    kind: SnapshotKind,
    ed25519_ix_index: u16,
) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(
        matches!(round.status, RoundStatus::Scheduled | RoundStatus::Settling),
        OrbshotError::WrongPhase
    );
    let clock = Clock::get()?;
    let boundary = match kind {
        SnapshotKind::Open => round.t0,
        SnapshotKind::Close => round.t_end,
    };
    // Base Clock must have reached the boundary: no capture before it.
    require!(clock.unix_timestamp >= boundary, OrbshotError::SnapshotTooEarly);
    // At the deadline the timeout wins.
    require!(clock.unix_timestamp < round.settle_deadline, OrbshotError::SettlementExpired);
    let snapshot_us = u64::try_from(boundary)
        .ok()
        .and_then(|s| s.checked_mul(MICROS))
        .ok_or(OrbshotError::ArithmeticOverflow)?;

    // Official verifier: Ed25519 instruction, offsets into this instruction,
    // Solana format magic and trusted, unexpired signer.
    let verified = pyth_lazer_solana_contract::cpi::verify_message(
        CpiContext::new(
            ctx.accounts.pyth_program.key(),
            pyth_lazer_solana_contract::cpi::accounts::VerifyMessage {
                payer: ctx.accounts.payer.to_account_info(),
                storage: ctx.accounts.pyth_storage.to_account_info(),
                treasury: ctx.accounts.pyth_treasury.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                instructions_sysvar: ctx.accounts.instructions_sysvar.to_account_info(),
            },
        ),
        message,
        ed25519_ix_index,
        0,
    )?
    .get();
    let payload_hash = solana_sha256_hasher::hash(&verified.payload).to_bytes();
    let data = PayloadData::deserialize_slice_le(&verified.payload)
        .map_err(|_| error!(OrbshotError::InvalidOracleProof))?;

    // Channel and timestamp are inside the signed payload.
    let rules = &ctx.accounts.rules.rules;
    require!(
        data.channel_id == expected_channel(rules.channel)?,
        OrbshotError::InvalidOracleProof
    );
    require!(data.timestamp_us.as_micros() == snapshot_us, OrbshotError::WrongTimestamp);
    // Exactly the round's two feeds: none missing, duplicated or extra.
    require!(data.feeds.len() == 2, OrbshotError::WrongFeed);
    let px = asset(rules, round.asset_x)?;
    let py = asset(rules, round.asset_y)?;
    let fx = check_feed(&data, px, rules, snapshot_us)?;
    let fy = check_feed(&data, py, rules, snapshot_us)?;
    let (step_x, step_y, max_ret) = (px.cell_step_ppb, py.cell_step_ppb, rules.max_abs_return_ppb);

    // Write-once. Identical values are an idempotent no-op; different
    // authenticated values are an incident and never replace the first proof.
    let evidence = &mut ctx.accounts.evidence;
    if evidence.version != 0 {
        let same = evidence.payload_hash == payload_hash
            || (evidence.prices == [fx.price, fy.price]
                && evidence.confidences == [fx.confidence, fy.confidence]
                && evidence.feed_update_us == [fx.updated_us, fy.updated_us]
                && evidence.exponents == [fx.exponent, fy.exponent]);
        if same {
            msg!("snapshot already accepted");
        } else {
            msg!("conflicting signed snapshot; first proof kept");
            emit!(SnapshotConflict {
                version: EVENT_VERSION,
                round_id: round.round_id,
                kind: kind as u8,
                timestamp_us: snapshot_us,
                accepted_payload_hash: evidence.payload_hash,
                conflicting_payload_hash: payload_hash,
            });
        }
        return Ok(());
    }

    let round_key = round.key();
    evidence.set_inner(Evidence {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.evidence,
        round: round_key,
        kind,
        timestamp_us: snapshot_us,
        channel_id: data.channel_id.0,
        feed_ids: [fx.feed_id, fy.feed_id],
        prices: [fx.price, fy.price],
        exponents: [fx.exponent, fy.exponent],
        confidences: [fx.confidence, fy.confidence],
        feed_update_us: [fx.updated_us, fy.updated_us],
        payload_hash,
        signer: verified.public_key,
        verifier: pyth_lazer_solana_contract::ID,
        submitter: ctx.accounts.payer.key(),
        submitted_at: clock.unix_timestamp,
        submitted_slot: clock.slot,
    });

    let round = &mut ctx.accounts.round;
    match kind {
        SnapshotKind::Open => {
            round.open_prices = [fx.price, fy.price];
            round.open_timestamp_us = snapshot_us;
        }
        SnapshotKind::Close => {
            round.close_prices = [fx.price, fy.price];
            round.close_timestamp_us = snapshot_us;
            // Clock >= t_end here, so the round is settling.
            round.status = RoundStatus::Settling;
        }
    }
    emit!(SnapshotAccepted {
        version: EVENT_VERSION,
        round_id: round.round_id,
        kind: kind as u8,
        timestamp_us: snapshot_us,
        price_x: fx.price,
        price_y: fy.price,
    });

    // Both boundaries known: fix the orb, or cancel an out-of-bounds round.
    if round.open_timestamp_us != 0 && round.close_timestamp_us != 0 {
        let [ox, oy] = round.open_prices;
        let [cx, cy] = round.close_prices;
        if !within_return_bound(ox, cx, max_ret) || !within_return_bound(oy, cy, max_ret) {
            cancel(round, &mut ctx.accounts.config, round_key, OrbshotError::InvalidPrice);
            return Ok(());
        }
        round.x = math::coordinate(ox, cx, step_x)?;
        round.y = math::coordinate(oy, cy, step_y)?;
        emit!(OrbSettled { version: EVENT_VERSION, round_id: round.round_id, x: round.x, y: round.y });
    }
    Ok(())
}

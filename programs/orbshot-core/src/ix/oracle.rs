//! Pyth Pro settlement evidence. The first verified proof for a boundary is
//! final: one Evidence PDA per (round, kind); later proofs cannot replace it.

use super::*;
use crate::consts::*;
use crate::cpi::pyth;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use crate::ID;
use orbshot_spec::math::{coordinate, within_return_bound};
use orbshot_spec::rules::RulesV2;
use pinocchio::cpi::Seed;
use pinocchio::{AccountView, ProgramResult};

pub const KIND_OPEN: u8 = 0;
pub const KIND_CLOSE: u8 = 1;

/// `[payer (s,w), round (w), rules, evidence (w), pyth_program, pyth_storage,
///   pyth_treasury (w), system, instructions_sysvar]`
/// args: kind u8, ed25519_ix u16, len u16, message[len] (message at ix offset 6).
///
/// Permissionless. Accepts only FIXED_RATE_200 updates for exactly the
/// selected pair in (x, y) order, timestamped exactly at the boundary
/// (`t0` open, `t_end` close), with fresh feed updates, the asset's
/// exponent, positive bounded prices and acceptable confidence.
#[inline(never)]
pub fn submit_snapshot(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [payer, round, rules, evidence, pyth_program, storage, treasury, system, ix_sysvar, ..] = a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    let mut x = Args::new(d);
    let (kind, ed_ix, len) = (x.u8()?, x.u16()?, x.u16()? as usize);
    let message = x.bytes(len)?;
    x.end()?;
    if kind > KIND_CLOSE {
        return Err(E::InvalidOracleProof.into());
    }
    let rk = key(round);
    let (t_boundary, rules_hash, ax, ay) = {
        let r: &mut Round = load_mut(round)?;
        if !(r.status == status::SCHEDULED || r.status == status::SETTLING) {
            return Err(E::WrongPhase.into());
        }
        let t = if kind == KIND_OPEN {
            r.t0.get()
        } else {
            r.t_end.get()
        };
        (t, r.rules_hash, r.asset_x.get(), r.asset_y.get())
    };
    let rv = rules_for(rules, &rules_hash)?;
    let clock = now()?;
    if clock.unix_timestamp < t_boundary {
        return Err(E::SnapshotTooEarly.into());
    }
    if clock.unix_timestamp >= { load::<Round>(round)?.settle_deadline.get() } {
        return Err(E::SettlementExpired.into());
    }
    let kb = [kind];
    let (ek, eb) = find(&[SEED_EVIDENCE, &rk, &kb], &ID);
    is(evidence, &ek)?;
    if evidence.data_len() != 0 {
        return Err(E::AlreadySettled.into());
    }

    let (signer_key, payload_hash, p) = pyth::verify(
        &pyth::Verifier {
            payer,
            pyth: pyth_program,
            storage,
            treasury,
            system,
            ix_sysvar,
        },
        message,
        ed_ix,
    )?;
    let want_us = (t_boundary as u64)
        .checked_mul(1_000_000)
        .ok_or(E::Overflow)?;
    check_payload(&rv, &p, want_us, ax, ay)?;

    let ebb = [eb];
    create::<Evidence>(
        payer,
        evidence,
        &[
            Seed::from(SEED_EVIDENCE),
            Seed::from(&rk),
            Seed::from(&kb),
            Seed::from(&ebb),
        ],
        eb,
    )?;
    let ev: &mut Evidence = load_mut(evidence)?;
    ev.kind = kind;
    ev.channel = p.channel;
    ev.round = rk;
    ev.timestamp_us.set(p.timestamp_us);
    for i in 0..2 {
        ev.feed_ids[i].set(p.feeds[i].feed_id);
        ev.prices[i].set(p.feeds[i].price);
        ev.exponents[i].set(p.feeds[i].exponent);
        ev.confidences[i].set(p.feeds[i].confidence);
        ev.feed_update_us[i].set(p.feeds[i].updated_us);
    }
    ev.payload_hash = payload_hash;
    ev.signer = signer_key;
    ev.submitter = key(payer);
    ev.submitted_slot.set(clock.slot);
    ev.rent_payer = key(payer);

    let r: &mut Round = load_mut(round)?;
    let prices = [p.feeds[0].price, p.feeds[1].price];
    if kind == KIND_OPEN {
        r.open_prices[0].set(prices[0]);
        r.open_prices[1].set(prices[1]);
        r.open_ts.set(p.timestamp_us);
        r.aux |= aux::EVIDENCE_OPEN;
    } else {
        r.close_prices[0].set(prices[0]);
        r.close_prices[1].set(prices[1]);
        r.close_ts.set(p.timestamp_us);
        r.aux |= aux::EVIDENCE_CLOSE;
    }
    emit(
        ev::SNAPSHOT_ACCEPTED,
        &[
            &r.round_id.0,
            &kb,
            &payload_hash,
            &p.timestamp_us.to_le_bytes(),
        ],
    );

    if r.aux & aux::EVIDENCE_OPEN != 0 && r.aux & aux::EVIDENCE_CLOSE != 0 {
        settle_orb(r, &rv)?;
    }
    Ok(())
}

#[inline(never)]
fn check_payload(rv: &RulesV2, p: &pyth::Payload, want_us: u64, ax: u16, ay: u16) -> ProgramResult {
    if p.timestamp_us != want_us {
        return Err(E::WrongTimestamp.into());
    }
    if p.channel != PYTH_CHANNEL_FIXED_RATE_200 {
        return Err(E::InvalidOracleProof.into());
    }
    for (f, id) in p.feeds.iter().zip([ax, ay]) {
        let asset = rv.asset(id).ok_or(E::InvalidRules)?;
        if f.feed_id != asset.lazer_feed_id {
            return Err(E::WrongFeed.into());
        }
        if f.exponent != asset.exponent as i16 {
            return Err(E::InvalidPrice.into());
        }
        if f.price <= 0 || f.price as u64 > rv.max_price_mantissa {
            return Err(E::InvalidPrice.into());
        }
        if f.updated_us > p.timestamp_us || p.timestamp_us - f.updated_us > rv.max_staleness_us {
            return Err(E::StalePrice.into());
        }
        // confidence / price <= max_conf_bps / 10_000
        if f.confidence < 0
            || (f.confidence as u128) * 10_000 > (f.price as u128) * rv.max_conf_bps as u128
        {
            return Err(E::BadConfidence.into());
        }
    }
    Ok(())
}

/// Both boundaries verified: compute the orb or cancel on an out-of-policy move.
#[inline(never)]
fn settle_orb(r: &mut Round, rv: &RulesV2) -> ProgramResult {
    let (ax, ay) = (
        rv.asset(r.asset_x.get()).ok_or(E::InvalidRules)?,
        rv.asset(r.asset_y.get()).ok_or(E::InvalidRules)?,
    );
    let (ox, oy, cx, cy) = (
        r.open_prices[0].get(),
        r.open_prices[1].get(),
        r.close_prices[0].get(),
        r.close_prices[1].get(),
    );
    if !within_return_bound(ox, cx, rv.max_abs_return_ppb)
        || !within_return_bound(oy, cy, rv.max_abs_return_ppb)
    {
        cancel(r, E::InvalidPrice);
        return Ok(());
    }
    let (x, y) = match (
        coordinate(ox, cx, ax.cell_step_ppb),
        coordinate(oy, cy, ay.cell_step_ppb),
    ) {
        (Ok(x), Ok(y)) => (x, y),
        _ => {
            cancel(r, E::InvalidPrice);
            return Ok(());
        }
    };
    r.x.set(x);
    r.y.set(y);
    r.status = status::SETTLING;
    emit(ev::ORB_SETTLED, &[&r.round_id.0, &r.x.0, &r.y.0]);
    Ok(())
}

//! Pair selection by a dedicated VRF request after the roster is sealed,
//! then a fixed schedule. No operator choice, redraw or schedule shift.

use super::*;
use crate::cpi::vrf;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use orbshot_spec::pair::{select_ordered_pair, vrf_caller_seed};
use pinocchio::instruction::InstructionAccount;
use pinocchio::{AccountView, ProgramResult};

/// `[payer (s,w), round (w), rules, vrf_queue (w), program_identity, vrf_program,
///   slot_hashes, system]` Permissionless, once, while PREPARING.
#[inline(never)]
pub fn request_pair(a: &mut [AccountView]) -> ProgramResult {
    let [payer, round, rules, queue, identity, vrf_program, slot_hashes, system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    let r: &mut Round = load_mut(round)?;
    rules_for(rules, &r.rules_hash)?;
    if r.status != status::PREPARING {
        return Err(E::WrongPhase.into());
    }
    if r.has(rflag::PAIR_REQUESTED) {
        return Err(E::VrfAlreadyRequested.into());
    }
    if now()?.unix_timestamp >= r.prep_deadline.get() {
        return Err(E::PrepExpired.into());
    }
    r.flags |= rflag::PAIR_REQUESTED;
    let seed = vrf_caller_seed::<SolSha>(&key(round), &r.rules_hash);
    let metas = [
        InstructionAccount::writable(round.address()),
        InstructionAccount::readonly(rules.address()),
    ];
    vrf::request(
        &vrf::Request {
            payer,
            queue,
            identity,
            vrf: vrf_program,
            slot_hashes,
            system,
        },
        seed,
        crate::tag::CONSUME_PAIR,
        &metas,
    )
}

/// `[vrf_identity (s), round (w), rules]` data: randomness[32].
/// Unexpected callbacks (late, duplicate, round no longer PREPARING) are
/// no-ops, never state changes.
#[inline(never)]
pub fn consume_pair(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [identity, round, rules, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    vrf::check_callback(identity)?;
    let randomness: [u8; 32] = Args::new(d).take()?;
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    if r.status != status::PREPARING || !r.has(rflag::PAIR_REQUESTED) || r.has(rflag::PAIR_SELECTED)
    {
        return Ok(());
    }
    let mut ids = [0u16; orbshot_spec::rules::MAX_ASSETS];
    let n = rv.assets().len();
    for (i, x) in rv.assets().iter().enumerate() {
        ids[i] = x.asset_id;
    }
    let Some((x, y)) = select_ordered_pair::<SolSha>(&key(round), &randomness, &ids[..n]) else {
        return Ok(()); // practically unreachable; the round times out and refunds
    };
    r.asset_x.set(x);
    r.asset_y.set(y);
    r.pair_randomness = randomness;
    r.flags |= rflag::PAIR_SELECTED;
    emit(
        ev::PAIR_SELECTED,
        &[&r.round_id.0, &r.asset_x.0, &r.asset_y.0, &randomness],
    );
    Ok(())
}

/// `[round (w), rules]` Permissionless once the pair is fixed and every
/// funded seat has its blank shot record. `t0 = now + start_lead`; the rest
/// follows the frozen rules and never moves.
#[inline(never)]
pub fn schedule_round(a: &mut [AccountView]) -> ProgramResult {
    let [round, rules, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    if r.status != status::PREPARING || !r.has(rflag::PAIR_SELECTED) {
        return Err(E::WrongPhase.into());
    }
    if r.m.shot.get() != r.m.funded.get() {
        return Err(E::NotReady.into());
    }
    let t = now()?.unix_timestamp;
    let add = |a: i64, b: u32| a.checked_add(b as i64).ok_or(E::Overflow);
    let t0 = add(t, rv.start_lead_s as u32)?;
    if t0 >= r.prep_deadline.get() {
        return Err(E::PrepExpired.into());
    }
    let t_lock = add(t0, rv.prediction_s as u32)?;
    let t_end = add(t_lock, rv.suspense_s as u32)?;
    let settle = add(t_end, rv.settlement_window_s)?;
    r.t0.set(t0);
    r.t_lock.set(t_lock);
    r.t_end.set(t_end);
    r.settle_deadline.set(settle);
    r.status = status::SCHEDULED;
    emit(
        ev::ROUND_SCHEDULED,
        &[
            &r.round_id.0,
            &r.t0.0,
            &r.t_lock.0,
            &r.t_end.0,
            &r.settle_deadline.0,
        ],
    );
    Ok(())
}

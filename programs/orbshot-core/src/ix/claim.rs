//! Market payments, the completion barrier (PRD §4.4) and rent recovery.

use super::*;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use orbshot_spec::ledger::{completion, Completion, RoundTotals, SeatMasks};
use orbshot_spec::math::finalized_entitlement;
use pinocchio::{AccountView, ProgramResult};

/// `[round (w), vault (w), entry (w), wallet (w)]` Permissionless push of the
/// seat's market entitlement to its wallet (zero entitlements are recorded).
#[inline(never)]
pub fn claim_for(a: &mut [AccountView]) -> ProgramResult {
    let [round, vault, entry, wallet, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let v: &mut Vault = load_mut(vault)?;
    if v.round != key(round) {
        return Err(E::InvalidAccount.into());
    }
    let e = entry_of(entry, round)?;
    if e.wallet != key(wallet) {
        return Err(E::InvalidAccount.into());
    }
    let sb = bit(e.seat);
    if r.m.market.get() & sb != 0 {
        return Err(E::AlreadySettled.into());
    }
    let amount = match r.status {
        status::CANCELLED => e.deposit.get(),
        status::FINALIZED => finalized_entitlement(
            e.seat,
            r.m.funded.get(),
            e.deposit.get(),
            r.m.valid.get(),
            r.m.winner.get(),
        )
        .map_err(E::from)?,
        _ => return Err(E::WrongPhase.into()),
    };
    // The vault keeps its own rent: never pay below it.
    let floor = rent_min(Vault::LEN)?;
    if vault.lamports().saturating_sub(amount) < floor {
        return Err(E::VaultInsolvent.into());
    }
    pay_from_program(vault, wallet, amount)?;
    e.market_paid.set(amount);
    e.flags |= eflag::MARKET_PAID;
    r.claimed_total.set(
        r.claimed_total
            .get()
            .checked_add(amount)
            .ok_or(E::Overflow)?,
    );
    r.m.market.set(r.m.market.get() | sb);
    emit(
        ev::MARKET_PAID,
        &[&r.round_id.0, &[e.seat], &amount.to_le_bytes()],
    );
    Ok(())
}

/// `[round (w), arena (w)]` Permissionless. The single completion check:
/// market terminal, every seat cleared from its component masks, no
/// outstanding liability, and (unless cancelled before any deployment) the
/// bound ORE round's outcome verified. Frees the arena for the next round.
#[inline(never)]
pub fn publish_result(a: &mut [AccountView]) -> ProgramResult {
    let [round, arena, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let ar: &mut Arena = load_mut(arena)?;
    if r.has(rflag::COMPLETED) {
        return Err(E::AlreadySettled.into());
    }
    if ar.has_active == 0 || ar.active_round.get() != r.round_id.get() {
        return Err(E::InvalidAccount.into());
    }
    let masks = SeatMasks {
        funded: r.m.funded.get(),
        market: r.m.market.get(),
        release: r.m.release.get(),
        resolved: r.m.resolved.get(),
        no_deploy: r.m.no_deploy.get(),
        checkpoint: r.m.checkpoint.get(),
        sol: r.m.sol.get(),
        ore: r.m.ore.get(),
    };
    let outstanding_mining = r
        .mining_reserved
        .get()
        .checked_sub(r.mining_released.get() + r.mining_deployed.get())
        .ok_or(E::Overflow)?;
    #[cfg(not(feature = "privacy-harness"))]
    let outcome_verified = r.has(rflag::OUTCOME);
    // Devnet privacy harness binds no official ORE round: with nothing
    // deployed (mining is refused there) no outcome exists to wait for.
    #[cfg(feature = "privacy-harness")]
    let outcome_verified = r.has(rflag::OUTCOME) || r.mining_deployed.get() == 0;
    let totals = RoundTotals {
        market_terminal: r.is_terminal(),
        market_cancelled: r.status == status::CANCELLED,
        outcome_verified,
        outcome_missing: r.aux & aux::OUTCOME_MISSING != 0,
        any_deployed: r.mining_deployed.get() > 0,
        outstanding_market: r.gross_deposits.get().saturating_sub(r.claimed_total.get()),
        outstanding_mining,
        unknown_effects: 0,
    };
    let kind = match completion(&masks, &totals) {
        Ok(Completion::Normal) => RESULT_NORMAL,
        Ok(Completion::Cancelled) => RESULT_CANCELLED,
        Err(orbshot_spec::ledger::Blocker::OutcomeUnverified) => {
            return Err(E::OutcomeUnverified.into())
        }
        Err(orbshot_spec::ledger::Blocker::OutcomeMissing) => return Err(E::OutcomeMissing.into()),
        Err(orbshot_spec::ledger::Blocker::MarketNotTerminal) => return Err(E::WrongPhase.into()),
        Err(_) => return Err(E::OutstandingLiability.into()),
    };
    r.flags |= rflag::COMPLETED;
    ar.has_active = 0;
    ar.last_kind = kind;
    ar.last_result_round.set(r.round_id.get());
    if kind == RESULT_NORMAL {
        ar.completed.set(ar.completed.get() + 1);
    } else {
        ar.cancelled.set(ar.cancelled.get() + 1);
    }
    emit(
        ev::ARENA_RESULTS,
        &[
            &r.round_id.0,
            &[kind, r.winning_square],
            &r.m.winner.0,
            &r.claimed_total.0,
            &r.mining_sol_paid.0,
            &r.ore_paid.0,
        ],
    );
    Ok(())
}

/// `[round (w), shot (w), rent_payer (w)]` After the market is terminal and
/// the seat's reveal is registered (or the round was cancelled), for a
/// record that is back on base.
#[inline(never)]
pub fn close_shot(a: &mut [AccountView]) -> ProgramResult {
    let [round, shot, rent_payer, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let s: &mut Shot = load_mut(shot)?;
    if s.round != key(round) || s.rent_payer != key(rent_payer) {
        return Err(E::InvalidAccount.into());
    }
    if !(r.status == status::CANCELLED
        || (r.is_terminal() && r.m.registered.get() & bit(s.seat) != 0))
    {
        return Err(E::WrongPhase.into());
    }
    emit(ev::ACCOUNT_CLOSED, &[&shot.address().to_bytes()]);
    close(shot, rent_payer)
}

/// `[round (w), entry (w), wallet (w)]` After the result is published.
#[inline(never)]
pub fn close_entry(a: &mut [AccountView]) -> ProgramResult {
    let [round, entry, wallet, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if !r.has(rflag::COMPLETED) {
        return Err(E::WrongPhase.into());
    }
    let e = entry_of(entry, round)?;
    if e.rent_payer != key(wallet) {
        return Err(E::InvalidAccount.into());
    }
    r.m.closed.set(r.m.closed.get() | bit(e.seat));
    emit(ev::ACCOUNT_CLOSED, &[&entry.address().to_bytes()]);
    close(entry, wallet)
}

/// `[round (w), evidence (w), rent_payer (w)]` args: kind u8. After the result.
#[inline(never)]
pub fn close_evidence(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [round, evidence, rent_payer, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let kind = Args::new(d).u8()?;
    let r: &mut Round = load_mut(round)?;
    if !r.has(rflag::COMPLETED) {
        return Err(E::WrongPhase.into());
    }
    let ev: &mut Evidence = load_mut(evidence)?;
    if ev.round != key(round) || ev.kind != kind || ev.rent_payer != key(rent_payer) {
        return Err(E::InvalidAccount.into());
    }
    r.aux |= if kind == 0 {
        aux::EVIDENCE_OPEN_CLOSED
    } else {
        aux::EVIDENCE_CLOSE_CLOSED
    };
    close(evidence, rent_payer)
}

/// `[round (w), vault (w), rent_payer (w)]` After the result: rent and any
/// rounding remainder (never a player's entitlement) back to the sponsor.
#[inline(never)]
pub fn close_vault(a: &mut [AccountView]) -> ProgramResult {
    let [round, vault, rent_payer, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if !r.has(rflag::COMPLETED) || r.claimed_total.get() != r.gross_deposits.get() {
        return Err(E::WrongPhase.into());
    }
    let v: &mut Vault = load_mut(vault)?;
    if v.round != key(round) || v.rent_payer != key(rent_payer) {
        return Err(E::InvalidAccount.into());
    }
    r.aux |= aux::VAULT_CLOSED;
    close(vault, rent_payer)
}

/// `[round (w), rent_payer (w)]` Last: every entry, the vault and every
/// evidence record closed.
#[inline(never)]
pub fn close_round(a: &mut [AccountView]) -> ProgramResult {
    let [round, rent_payer, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if !r.has(rflag::COMPLETED) || r.rent_payer != key(rent_payer) {
        return Err(E::WrongPhase.into());
    }
    let need_ev = |have: u8, closed: u8| r.aux & have == 0 || r.aux & closed != 0;
    if r.m.closed.get() != r.m.funded.get()
        || r.aux & aux::VAULT_CLOSED == 0
        || !need_ev(aux::EVIDENCE_OPEN, aux::EVIDENCE_OPEN_CLOSED)
        || !need_ev(aux::EVIDENCE_CLOSE, aux::EVIDENCE_CLOSE_CLOSED)
    {
        return Err(E::OutstandingLiability.into());
    }
    close(round, rent_payer)
}

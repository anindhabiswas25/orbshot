//! Reveal → score → finalize. Every step is per seat, permissionless,
//! idempotent-by-mask and order independent in its result (the winner set
//! is a commutative fold; the selection commitment is chained in
//! registration order and published per step for verifiers).

use super::*;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use orbshot_spec::math::{entry_score, WinnerSet};
use orbshot_spec::pair::fold_selection;
use orbshot_spec::selection::{validate, Selection};
use pinocchio::{AccountView, ProgramResult};

/// `[round (w), entry (w), shot]` Permissionless once the sealed record is
/// back on base (owned by this program). Copies the final private picks
/// into the Entry. Unsealed or never-armed records reveal no shot.
#[inline(never)]
pub fn register_reveal(a: &mut [AccountView]) -> ProgramResult {
    let [round, entry, shot, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if !(r.status == status::SCHEDULED || r.status == status::SETTLING) {
        return Err(E::WrongPhase.into());
    }
    if now()?.unix_timestamp < r.t_end.get() {
        return Err(E::RevealTooEarly.into());
    }
    let e = entry_of(entry, round)?;
    let sb = bit(e.seat);
    if r.m.registered.get() & sb != 0 {
        return Err(E::AlreadySettled.into());
    }
    let s: &mut Shot = load(shot)?; // owner == this program: returned to base
    if s.round != key(round) || s.wallet != e.wallet {
        return Err(E::InvalidAccount.into());
    }
    if s.sealed != 1 {
        return Err(E::MissingReveal.into());
    }
    let sel = Selection {
        market: s.market,
        extras: s.extra_cells,
    };
    // Re-validate: the PER enforced it, base re-checks (fail closed → no shot).
    let ok = validate(&sel, e.extras).is_ok();
    let sel = if ok { sel } else { Selection::EMPTY };
    e.market = sel.market;
    e.extra_cells = sel.extras;
    e.flags |= eflag::REVEALED;
    r.selection_commit =
        fold_selection::<SolSha>(&r.selection_commit, e.seat, &sel.market, &sel.extras);
    r.m.registered.set(r.m.registered.get() | sb);
    emit(
        ev::REVEAL_REGISTERED,
        &[
            &r.round_id.0,
            &[e.seat],
            &sel.market,
            &sel.extras,
            &r.selection_commit,
        ],
    );
    Ok(())
}

/// `[round (w), entry (w)]` Permissionless after the orb is fixed.
#[inline(never)]
pub fn score_entry(a: &mut [AccountView]) -> ProgramResult {
    let [round, entry, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if r.status != status::SETTLING {
        return Err(E::WrongPhase.into());
    }
    let e = entry_of(entry, round)?;
    let sb = bit(e.seat);
    if r.m.registered.get() & sb == 0 {
        return Err(E::MissingReveal.into());
    }
    if r.m.scored.get() & sb != 0 {
        return Err(E::AlreadySettled.into());
    }
    let cells = Selection {
        market: e.market,
        extras: e.extra_cells,
    };
    let market = cells.market_cells();
    if !market.is_empty() {
        let score = entry_score(market, r.x.get(), r.y.get()).map_err(E::from)?;
        e.score.set(score);
        let ws = WinnerSet {
            best_score: if r.has(rflag::HAS_BEST) {
                Some(r.best_score.get())
            } else {
                None
            },
            winner_bitmap: r.m.winner.get(),
        }
        .fold(e.seat, score);
        r.best_score.set(ws.best_score.unwrap_or(0));
        r.m.winner.set(ws.winner_bitmap);
        r.flags |= rflag::HAS_BEST;
        r.m.valid.set(r.m.valid.get() | sb);
    }
    e.flags |= eflag::SCORED;
    r.m.scored.set(r.m.scored.get() | sb);
    emit(ev::ENTRY_SCORED, &[&r.round_id.0, &[e.seat], &e.score.0]);
    Ok(())
}

/// `[round (w)]` Permissionless once every funded seat is scored, before the
/// settlement deadline. Fewer than two valid predictors → all-refund cancellation.
#[inline(never)]
pub fn finalize_round(a: &mut [AccountView]) -> ProgramResult {
    let [round, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if r.status != status::SETTLING {
        return Err(E::WrongPhase.into());
    }
    if now()?.unix_timestamp >= r.settle_deadline.get() {
        return Err(E::SettlementExpired.into());
    }
    if r.m.scored.get() != r.m.funded.get() {
        return Err(E::MissingReveal.into());
    }
    // Fewer than two valid predictors (incl. none): refund every entry and
    // every reserve. Mining has not started, so there is no exposure.
    if r.m.valid.get().count_ones() < orbshot_spec::MIN_VALID_PREDICTORS {
        cancel(r, E::InsufficientValid);
        return Ok(());
    }
    r.valid_count = r.m.valid.get().count_ones() as u8;
    r.winner_count = r.m.winner.get().count_ones() as u8;
    r.prize_liability.set(r.gross_deposits.get());
    r.refund_liability.set(0);
    r.status = status::FINALIZED;
    emit(
        ev::MARKET_FINALIZED,
        &[&r.round_id.0, &r.m.valid.0, &r.m.winner.0, &r.best_score.0],
    );
    Ok(())
}

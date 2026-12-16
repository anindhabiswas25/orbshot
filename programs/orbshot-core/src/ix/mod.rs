//! Instruction handlers. Account-order and argument docs sit on each handler.
//!
//! Trust model for program-owned accounts: `validate::create` is the only
//! creation path and always uses canonical seeds, so a loaded account with
//! our owner and tag is a canonical PDA of its type. Handlers therefore check
//! *relationships* (entry.round == round, vault.round == round, arena active
//! round == round id, roster[seat] == wallet) rather than re-deriving every
//! address; external accounts are always address-checked.

pub mod admin;
pub mod claim;
pub mod lobby;
pub mod mining;
pub mod oracle;
pub mod pair;
pub mod settle;
pub mod shots;

use crate::error::E;
use crate::state::*;
use crate::validate::*;
use orbshot_spec::rules::RulesV2;
use pinocchio::AccountView;

/// The round's frozen rules: account hash must equal the round's hash.
pub fn rules_for(rules: &AccountView, hash: &Key) -> R<RulesV2> {
    let r: &mut Rules = load(rules)?;
    if &r.hash != hash {
        return Err(E::WrongRulesHash.into());
    }
    Ok(RulesV2::decode(&r.bytes).map_err(E::from)?)
}

/// Entry of `round`. Writability is enforced by the runtime for handlers
/// that change it (a read-only account whose data changes fails the tx).
pub fn entry_of<'a>(entry: &'a AccountView, round: &AccountView) -> R<&'a mut Entry> {
    let e: &mut Entry = load(entry)?;
    if e.round != key(round) {
        return Err(E::InvalidAccount.into());
    }
    Ok(e)
}

pub fn round_of(round: &AccountView) -> R<&mut Round> {
    load_mut::<Round>(round)
}

/// Terminal all-refund state. Mining seats are released by `release_unused`
/// (reason MARKET_CANCELLED) unless something already deployed.
pub fn cancel(r: &mut Round, reason: E) {
    r.status = status::CANCELLED;
    r.cancel_reason = (reason as u32 - 6000) as u8;
    r.refund_liability.set(r.gross_deposits.get());
    r.prize_liability.set(0);
    emit(ev::ROUND_CANCELLED, &[&r.round_id.0, &[r.cancel_reason]]);
}

pub fn bit(seat: u8) -> u32 {
    1u32 << seat
}

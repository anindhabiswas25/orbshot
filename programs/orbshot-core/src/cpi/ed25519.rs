//! Admission-grant verification by instruction introspection: the
//! transaction must contain an Ed25519 precompile instruction, at the index
//! the caller names, that verifies exactly one signature by the configured
//! admission signer over exactly the expected grant bytes, with all data
//! inside that same precompile instruction.

use crate::consts::*;
use crate::error::E;
use crate::validate::{is, R};
use pinocchio::sysvars::instructions::Instructions;
use pinocchio::AccountView;

pub fn verify_grant(
    ix_sysvar: &AccountView,
    ed25519_ix: u16,
    signer: &[u8; 32],
    message: &[u8],
) -> R<()> {
    is(ix_sysvar, &INSTRUCTIONS_SYSVAR)?;
    let ixs = Instructions::try_from(ix_sysvar)?;
    if ed25519_ix as usize >= ixs.num_instructions() || ed25519_ix == ixs.load_current_index() {
        return Err(E::InvalidGrant.into());
    }
    let ix = ixs
        .load_instruction_at(ed25519_ix as usize)
        .map_err(|_| E::InvalidGrant)?;
    if ix.get_program_id() != &ED25519_PROGRAM {
        return Err(E::InvalidGrant.into());
    }
    let d = ix.get_instruction_data();
    // num_signatures u8, padding u8, then one 14-byte offsets record.
    if d.len() < 16 || d[0] != 1 {
        return Err(E::InvalidGrant.into());
    }
    let u = |o: usize| u16::from_le_bytes([d[o], d[o + 1]]) as usize;
    let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) =
        (u(2), u(4), u(6), u(8), u(10), u(12), u(14));
    const SELF: usize = u16::MAX as usize;
    if sig_ix != SELF || pk_ix != SELF || msg_ix != SELF {
        return Err(E::InvalidGrant.into());
    }
    if d.get(sig_off..sig_off + 64).is_none() {
        return Err(E::InvalidGrant.into());
    }
    let pk = d.get(pk_off..pk_off + 32).ok_or(E::InvalidGrant)?;
    let msg = d.get(msg_off..msg_off + msg_len).ok_or(E::InvalidGrant)?;
    if pk != signer || msg != message {
        return Err(E::InvalidGrant.into());
    }
    Ok(())
}

//! Pyth Pro (Lazer) adapter: the official verifier checks the Ed25519
//! instruction, its offsets into our instruction and the trusted signer; we
//! then parse the returned payload fail-closed. Only the four properties the
//! settlement policy needs are accepted, exactly once each, for exactly two
//! feeds; anything else rejects the proof.

use crate::consts::*;
use crate::error::E;
use crate::validate::{is, R};
use pinocchio::cpi::{get_return_data, invoke_signed};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::{AccountView, ProgramResult};

pub const MAX_MESSAGE: usize = 512;

#[derive(Clone, Copy, Default, Debug)]
pub struct Feed {
    pub feed_id: u32,
    pub price: i64,
    pub exponent: i16,
    pub confidence: i64,
    pub updated_us: u64,
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Payload {
    pub timestamp_us: u64,
    pub channel: u8,
    pub feeds: [Feed; 2],
}

pub struct Verifier<'a> {
    pub payer: &'a AccountView,
    pub pyth: &'a AccountView,
    pub storage: &'a AccountView,
    pub treasury: &'a AccountView,
    pub system: &'a AccountView,
    pub ix_sysvar: &'a AccountView,
}

/// Runs the official verifier and returns (signer, payload bytes hash, parsed payload).
#[inline(never)]
pub fn verify(v: &Verifier, message: &[u8], ed25519_ix: u16) -> R<([u8; 32], [u8; 32], Payload)> {
    is(v.pyth, &PYTH_PROGRAM)?;
    is(v.storage, &PYTH_STORAGE)?;
    is(v.ix_sysvar, &INSTRUCTIONS_SYSVAR)?;
    is(v.system, &SYSTEM)?;
    let len = message.len();
    if len > MAX_MESSAGE {
        return Err(E::InvalidOracleProof.into());
    }
    let mut buf = [0u8; 8 + 4 + MAX_MESSAGE + 3];
    buf[..8].copy_from_slice(&PYTH_VERIFY_DISC);
    buf[8..12].copy_from_slice(&(len as u32).to_le_bytes());
    buf[12..12 + len].copy_from_slice(message);
    buf[12 + len..14 + len].copy_from_slice(&ed25519_ix.to_le_bytes());
    buf[14 + len] = 0;
    let metas = [
        InstructionAccount::writable_signer(v.payer.address()),
        InstructionAccount::readonly(v.storage.address()),
        InstructionAccount::writable(v.treasury.address()),
        InstructionAccount::readonly(v.system.address()),
        InstructionAccount::readonly(v.ix_sysvar.address()),
    ];
    let ix = InstructionView {
        program_id: &PYTH_PROGRAM,
        accounts: &metas,
        data: &buf[..15 + len],
    };
    invoke_signed(
        &ix,
        &[v.payer, v.storage, v.treasury, v.system, v.ix_sysvar],
        &[],
    )?;
    let ret = get_return_data().ok_or(E::InvalidOracleProof)?;
    if ret.program_id() != &PYTH_PROGRAM {
        return Err(E::InvalidOracleProof.into());
    }
    // VerifiedMessage { public_key: [32], payload: Vec<u8> }
    let rd = ret.as_slice();
    let mut signer = [0u8; 32];
    signer.copy_from_slice(rd.get(..32).ok_or(E::InvalidOracleProof)?);
    let mut lb = [0u8; 4];
    lb.copy_from_slice(rd.get(32..36).ok_or(E::InvalidOracleProof)?);
    let plen = u32::from_le_bytes(lb) as usize;
    let payload = rd.get(36..36 + plen).ok_or(E::InvalidOracleProof)?;
    let hash = crate::validate::sha(&[payload]);
    Ok((signer, hash, parse(payload)?))
}

fn take<const N: usize>(p: &[u8], o: &mut usize) -> R<[u8; N]> {
    let s = p.get(*o..*o + N).ok_or(E::InvalidOracleProof)?;
    *o += N;
    let mut b = [0u8; N];
    b.copy_from_slice(s);
    Ok(b)
}

pub fn parse(p: &[u8]) -> R<Payload> {
    let mut o = 0usize;
    if u32::from_le_bytes(take(p, &mut o)?) != PYTH_PAYLOAD_MAGIC {
        return Err(E::InvalidOracleProof.into());
    }
    let mut out = Payload {
        timestamp_us: u64::from_le_bytes(take(p, &mut o)?),
        channel: take::<1>(p, &mut o)?[0],
        ..Default::default()
    };
    if take::<1>(p, &mut o)?[0] != 2 {
        return Err(E::WrongFeed.into());
    }
    for f in out.feeds.iter_mut() {
        f.feed_id = u32::from_le_bytes(take(p, &mut o)?);
        let n = take::<1>(p, &mut o)?[0];
        let mut seen = 0u8;
        for _ in 0..n {
            let id = take::<1>(p, &mut o)?[0];
            let bit = match id {
                PYTH_PROP_PRICE => {
                    f.price = i64::from_le_bytes(take(p, &mut o)?);
                    1
                }
                PYTH_PROP_EXPONENT => {
                    f.exponent = i16::from_le_bytes(take(p, &mut o)?);
                    2
                }
                PYTH_PROP_CONFIDENCE => {
                    f.confidence = i64::from_le_bytes(take(p, &mut o)?);
                    4
                }
                PYTH_PROP_FEED_UPDATE_TS => {
                    if take::<1>(p, &mut o)?[0] != 1 {
                        return Err(E::StalePrice.into());
                    }
                    f.updated_us = u64::from_le_bytes(take(p, &mut o)?);
                    8
                }
                _ => return Err(E::InvalidOracleProof.into()),
            };
            if seen & bit != 0 {
                return Err(E::InvalidOracleProof.into());
            }
            seen |= bit;
        }
        if seen != 15 {
            return Err(E::InvalidOracleProof.into());
        }
    }
    if o != p.len() {
        return Err(E::InvalidOracleProof.into());
    }
    Ok(out)
}

/// Pinned treasury check is done by the verifier (`storage.treasury`).
pub fn _unused(_: &AccountView) -> ProgramResult {
    Ok(())
}

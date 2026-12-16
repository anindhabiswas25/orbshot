//! MagicBlock VRF adapter: one scoped request per purpose (pair, mapping),
//! pinned program and queue, callback restricted to this program's scoped
//! VRF identity.

use crate::consts::*;
use crate::error::E;
use crate::validate::{is, R};
use crate::ID;
use ephemeral_rollups_pinocchio as er;
use pinocchio::cpi::{invoke_signed, Seed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::{AccountView, Address, ProgramResult};

pub const VRF_IDENTITY: Address =
    Address::new_from_array(er::vrf::pda::scoped_vrf_identity_const(&ID).0);
pub const PROGRAM_IDENTITY: ([u8; 32], u8) = er::vrf::pda::program_identity_pda_const(&ID);

pub struct Request<'a> {
    pub payer: &'a AccountView,
    pub queue: &'a AccountView,
    pub identity: &'a AccountView,
    pub vrf: &'a AccountView,
    pub slot_hashes: &'a AccountView,
    pub system: &'a AccountView,
}

pub fn request(
    r: &Request,
    caller_seed: [u8; 32],
    callback_tag: u8,
    callback_accounts: &[InstructionAccount],
) -> ProgramResult {
    is(r.vrf, &VRF_PROGRAM_ID)?;
    is(r.queue, &VRF_QUEUE)?;
    is(r.slot_hashes, &SLOT_HASHES_SYSVAR)?;
    is(r.system, &SYSTEM)?;
    let (id_key, id_bump) = PROGRAM_IDENTITY;
    if r.identity.address().as_array() != &id_key {
        return Err(E::InvalidAddress.into());
    }
    // RequestRandomness wire format (ephemeral_vrf_sdk, scoped, normal priority):
    // disc u64 | caller_seed [32] | callback_program [32] | u32 len + callback disc
    // | u32 n + n × (pubkey [32], is_signer u8, is_writable u8) | u32 len + args.
    // Encoded here without the library's panicking serializer; byte-for-byte
    // equality with the SDK is asserted by `vrf_request_wire_format` and the
    // request is accepted by the real VRF program in the e2e suite.
    let mut buf = [0u8; REQUEST_MAX];
    let len = encode_request(&mut buf, &caller_seed, callback_tag, callback_accounts)?;
    let metas = [
        InstructionAccount::writable_signer(r.payer.address()),
        InstructionAccount::readonly_signer(r.identity.address()),
        InstructionAccount::writable(r.queue.address()),
        InstructionAccount::readonly(r.system.address()),
        InstructionAccount::readonly(r.slot_hashes.address()),
    ];
    let ix = InstructionView {
        program_id: r.vrf.address(),
        accounts: &metas,
        data: &buf[..len],
    };
    let b = [id_bump];
    let seeds = [Seed::from(SEED_VRF_IDENTITY), Seed::from(&b)];
    invoke_signed(
        &ix,
        &[r.payer, r.identity, r.queue, r.system, r.slot_hashes],
        &[Signer::from(&seeds)],
    )
}

/// Largest request this program makes: 8 callback accounts.
pub const REQUEST_MAX: usize = 8 + 32 + 32 + 4 + 1 + 4 + 8 * 34 + 4;

/// Serialize a scoped `RequestRandomness` (no callback args). Errors, never panics.
pub fn encode_request(
    buf: &mut [u8],
    caller_seed: &[u8; 32],
    callback_tag: u8,
    metas: &[InstructionAccount],
) -> R<usize> {
    let need = 8 + 32 + 32 + 4 + 1 + 4 + metas.len() * 34 + 4;
    if buf.len() < need {
        return Err(E::InvalidVrfCallback.into());
    }
    buf[..8]
        .copy_from_slice(&er::vrf::consts::REQUEST_SCOPED_RANDOMNESS_DISCRIMINATOR.to_le_bytes());
    buf[8..40].copy_from_slice(caller_seed);
    buf[40..72].copy_from_slice(ID.as_array());
    buf[72..76].copy_from_slice(&1u32.to_le_bytes());
    buf[76] = callback_tag;
    buf[77..81].copy_from_slice(&(metas.len() as u32).to_le_bytes());
    let mut o = 81;
    for m in metas {
        buf[o..o + 32].copy_from_slice(m.address.as_array());
        buf[o + 32] = m.is_signer as u8;
        buf[o + 33] = m.is_writable as u8;
        o += 34;
    }
    buf[o..o + 4].copy_from_slice(&0u32.to_le_bytes());
    Ok(o + 4)
}

/// Callback authentication: the scoped VRF identity must sign.
pub fn check_callback(identity: &AccountView) -> R<()> {
    if !identity.is_signer() || identity.address() != &VRF_IDENTITY {
        return Err(E::InvalidVrfCallback.into());
    }
    Ok(())
}

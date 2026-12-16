//! SPL Token / ATA adapter: canonical wallet ATA, idempotent creation by the
//! cranker (approved cost: one token-account rent), transfer and close.

use crate::consts::*;
use crate::error::E;
use crate::validate::{is, rd_u64, R};
use pinocchio::cpi::{invoke_signed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::{AccountView, Address, ProgramResult};

pub fn ata(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(
        &[owner.as_ref(), TOKEN_PROGRAM.as_ref(), mint.as_ref()],
        &ATA_PROGRAM,
    )
    .0
}

/// Token account amount after checking owner program, mint and holder.
pub fn amount(a: &AccountView, mint: &Address, holder: &Address) -> R<u64> {
    if !a.owned_by(&TOKEN_PROGRAM) || a.data_len() != TOKEN_ACCOUNT_LEN {
        return Err(E::InvalidAccount.into());
    }
    let d = a.try_borrow()?;
    if d[0..32] != *mint.as_ref() || d[32..64] != *holder.as_ref() {
        return Err(E::InvalidAccount.into());
    }
    rd_u64(&d, 64)
}

#[allow(clippy::too_many_arguments)]
pub fn create_ata_idempotent(
    payer: &AccountView,
    ata: &AccountView,
    owner: &AccountView,
    mint: &AccountView,
    system: &AccountView,
    token: &AccountView,
    ata_program: &AccountView,
) -> ProgramResult {
    is(ata_program, &ATA_PROGRAM)?;
    is(token, &TOKEN_PROGRAM)?;
    is(system, &SYSTEM)?;
    let metas = [
        InstructionAccount::writable_signer(payer.address()),
        InstructionAccount::writable(ata.address()),
        InstructionAccount::readonly(owner.address()),
        InstructionAccount::readonly(mint.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(token.address()),
    ];
    let ix = InstructionView {
        program_id: &ATA_PROGRAM,
        accounts: &metas,
        data: &[1],
    };
    invoke_signed(&ix, &[payer, ata, owner, mint, system, token], &[])
}

pub fn transfer(
    from: &AccountView,
    to: &AccountView,
    authority: &AccountView,
    amount: u64,
    signer: &[Signer],
) -> ProgramResult {
    let mut d = [0u8; 9];
    d[0] = 3;
    d[1..9].copy_from_slice(&amount.to_le_bytes());
    let metas = [
        InstructionAccount::writable(from.address()),
        InstructionAccount::writable(to.address()),
        InstructionAccount::readonly_signer(authority.address()),
    ];
    invoke_signed(
        &InstructionView {
            program_id: &TOKEN_PROGRAM,
            accounts: &metas,
            data: &d,
        },
        &[from, to, authority],
        signer,
    )
}

pub fn close_account(
    acct: &AccountView,
    dest: &AccountView,
    authority: &AccountView,
    signer: &[Signer],
) -> ProgramResult {
    let metas = [
        InstructionAccount::writable(acct.address()),
        InstructionAccount::writable(dest.address()),
        InstructionAccount::readonly_signer(authority.address()),
    ];
    invoke_signed(
        &InstructionView {
            program_id: &TOKEN_PROGRAM,
            accounts: &metas,
            data: &[9],
        },
        &[acct, dest, authority],
        signer,
    )
}

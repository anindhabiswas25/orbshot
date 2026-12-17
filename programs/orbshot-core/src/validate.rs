//! Account validation layer: one checked loader for every layout, PDA
//! checks with stored canonical bumps, signer/writable helpers, creation of
//! program accounts that survives pre-funding griefing, lamport moves and
//! event logging. Every handler goes through these functions; none reads
//! account bytes directly except external layouts in `cpi::*`.

use crate::error::E;
use crate::state::{Layout, VERSION};
use crate::ID;
use pinocchio::cpi::{Seed, Signer};
use pinocchio::error::ProgramError;
use pinocchio::sysvars::{clock::Clock, rent::Rent, Sysvar};
use pinocchio::{AccountView, Address, ProgramResult};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};

pub type R<T> = Result<T, ProgramError>;

/// Program-owned account of layout `T`: owner, exact length, tag, version.
#[allow(clippy::mut_from_ref)]
pub fn load<T: Layout>(a: &AccountView) -> R<&mut T> {
    if !a.owned_by(&ID) || a.data_len() != T::LEN {
        return Err(E::InvalidAccount.into());
    }
    a.check_borrow_mut()?;
    let mut v = *a;
    // SAFETY: owner and exact length checked; every layout is align-1 POD of
    // `T::LEN` bytes; the borrow state was checked and the reference does not
    // outlive this instruction. Handlers never load the same account twice
    // as the same type (tags differ across types; same-type pairs are
    // checked for distinct addresses where they can occur).
    let t = unsafe { &mut *(v.data_mut_ptr() as *mut T) };
    let hdr = unsafe { core::slice::from_raw_parts(t as *const T as *const u8, 2) };
    if hdr[0] != T::TAG || hdr[1] != VERSION {
        return Err(E::InvalidAccount.into());
    }
    Ok(t)
}

#[allow(clippy::mut_from_ref)]
pub fn load_mut<T: Layout>(a: &AccountView) -> R<&mut T> {
    if !a.is_writable() {
        return Err(E::InvalidAccount.into());
    }
    load::<T>(a)
}

pub fn signer(a: &AccountView) -> ProgramResult {
    if !a.is_signer() {
        return Err(E::MissingSigner.into());
    }
    Ok(())
}

pub fn writable(a: &AccountView) -> ProgramResult {
    if !a.is_writable() {
        return Err(E::InvalidAccount.into());
    }
    Ok(())
}

pub fn is(a: &AccountView, want: &Address) -> ProgramResult {
    if a.address() != want {
        return Err(E::InvalidAddress.into());
    }
    Ok(())
}

pub fn key(a: &AccountView) -> [u8; 32] {
    a.address().to_bytes()
}

/// PDA check with a stored (canonical) bump: one sha256, no curve check
/// needed because the bump came from `find_program_address` at creation.
pub fn pda<const N: usize>(
    a: &AccountView,
    seeds: &[&[u8]; N],
    bump: u8,
    program: &Address,
) -> ProgramResult {
    if Address::derive_address(seeds, Some(bump), program) != *a.address() {
        return Err(E::InvalidAddress.into());
    }
    Ok(())
}

pub fn find(seeds: &[&[u8]], program: &Address) -> (Address, u8) {
    Address::find_program_address(seeds, program)
}

pub fn now() -> R<Clock> {
    Clock::get()
}

pub fn rent_min(len: usize) -> R<u64> {
    Rent::get()?.try_minimum_balance(len)
}

/// Create a program-owned PDA of `T::LEN` bytes, robust to an attacker
/// pre-funding the address: top up, allocate and assign instead of failing.
/// Writes the header (tag, version, bump).
pub fn create<T: Layout>(
    payer: &AccountView,
    acct: &AccountView,
    seeds: &[Seed],
    bump: u8,
) -> ProgramResult {
    // Thin generic shim: the body is shared (one copy instead of one per layout).
    create_raw(payer, acct, seeds, bump, T::LEN, T::TAG)
}

#[inline(never)]
fn create_raw(
    payer: &AccountView,
    acct: &AccountView,
    seeds: &[Seed],
    bump: u8,
    len: usize,
    tag: u8,
) -> ProgramResult {
    let need = rent_min(len)?;
    let signers = [Signer::from(seeds)];
    if acct.lamports() == 0 {
        CreateAccount {
            from: payer,
            to: acct,
            lamports: need,
            space: len as u64,
            owner: &ID,
        }
        .invoke_signed(&signers)?;
    } else {
        if !acct.owned_by(&crate::consts::SYSTEM) || acct.data_len() != 0 {
            return Err(E::AlreadyJoined.into());
        }
        if acct.lamports() < need {
            Transfer {
                from: payer,
                to: acct,
                lamports: need - acct.lamports(),
            }
            .invoke()?;
        }
        Allocate {
            account: acct,
            space: len as u64,
        }
        .invoke_signed(&signers)?;
        Assign {
            account: acct,
            owner: &ID,
        }
        .invoke_signed(&signers)?;
    }
    let mut v = *acct;
    let d = unsafe { v.borrow_unchecked_mut() };
    d[0] = tag;
    d[1] = VERSION;
    d[2] = bump;
    Ok(())
}

/// Move lamports out of a program-owned account (vault, closing records).
pub fn pay_from_program(from: &AccountView, to: &AccountView, amount: u64) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let mut f = *from;
    let mut t = *to;
    let fb = f.lamports().checked_sub(amount).ok_or(E::VaultInsolvent)?;
    let tb = t.lamports().checked_add(amount).ok_or(E::Overflow)?;
    f.set_lamports(fb);
    t.set_lamports(tb);
    Ok(())
}

/// Close a program-owned account: all lamports to `to`, data zeroed.
pub fn close(acct: &AccountView, to: &AccountView) -> ProgramResult {
    let amount = acct.lamports();
    pay_from_program(acct, to, amount)?;
    let mut a = *acct;
    a.close()
}

pub struct SolSha;
impl orbshot_spec::Sha256 for SolSha {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        #[allow(unused_mut)]
        let mut out = [0u8; 32];
        #[cfg(target_os = "solana")]
        unsafe {
            pinocchio::syscalls::sol_sha256(
                parts as *const _ as *const u8,
                parts.len() as u64,
                out.as_mut_ptr(),
            );
        }
        #[cfg(not(target_os = "solana"))]
        {
            let _ = parts;
        }
        out
    }
}

pub fn sha(parts: &[&[u8]]) -> [u8; 32] {
    <SolSha as orbshot_spec::Sha256>::hashv(parts)
}

/// Durable event: `sol_log_data(["orb2", code, payload...])`. The indexer
/// decodes these (`packages/sdk/src/v2/events.ts`).
pub fn emit(code: u8, parts: &[&[u8]]) {
    #[cfg(target_os = "solana")]
    {
        let mut v: [&[u8]; 8] = [&[]; 8];
        let tag = [code];
        v[0] = b"orb2";
        v[1] = &tag;
        let n = parts.len().min(6);
        v[2..2 + n].copy_from_slice(&parts[..n]);
        unsafe { pinocchio::syscalls::sol_log_data(v.as_ptr() as *const u8, (2 + n) as u64) };
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (code, parts);
    }
}

/// Event codes (stable).
pub mod ev {
    pub const ROUND_CREATED: u8 = 1;
    pub const ENTRY_CONFIRMED: u8 = 2;
    pub const LOBBY_SEALED: u8 = 3;
    pub const ROUND_CANCELLED: u8 = 4;
    pub const PAIR_SELECTED: u8 = 5;
    pub const ROUND_SCHEDULED: u8 = 6;
    pub const ROUND_READY: u8 = 7;
    pub const SNAPSHOT_ACCEPTED: u8 = 8;
    pub const SNAPSHOT_CONFLICT: u8 = 9;
    pub const ORB_SETTLED: u8 = 10;
    pub const REVEAL_REGISTERED: u8 = 11;
    pub const ENTRY_SCORED: u8 = 12;
    pub const MARKET_FINALIZED: u8 = 13;
    pub const MARKET_PAID: u8 = 14;
    pub const MAPPING_PUBLISHED: u8 = 15;
    pub const MINING_DEPLOYED: u8 = 16;
    pub const MINING_SKIPPED: u8 = 17;
    pub const RESERVE_RELEASED: u8 = 18;
    pub const ORE_RESET: u8 = 19;
    pub const MINING_CHECKPOINTED: u8 = 20;
    pub const MINING_SOL_PAID: u8 = 21;
    pub const ORE_PAID: u8 = 22;
    pub const ARENA_RESULTS: u8 = 23;
    pub const ACCOUNT_CLOSED: u8 = 24;
    pub const SESSION_REVOKED: u8 = 25;
    /// The bound official round was already closed at capture: RECOVERY.
    pub const ORE_OUTCOME_MISSING: u8 = 26;
}

/// Reads for instruction data.
pub struct Args<'a> {
    d: &'a [u8],
    o: usize,
}
impl<'a> Args<'a> {
    pub fn new(d: &'a [u8]) -> Self {
        Self { d, o: 0 }
    }
    pub fn take<const N: usize>(&mut self) -> R<[u8; N]> {
        let s = self
            .d
            .get(self.o..self.o + N)
            .ok_or(ProgramError::InvalidInstructionData)?;
        self.o += N;
        let mut a = [0u8; N];
        a.copy_from_slice(s);
        Ok(a)
    }
    pub fn bytes(&mut self, n: usize) -> R<&'a [u8]> {
        let s = self
            .d
            .get(self.o..self.o + n)
            .ok_or(ProgramError::InvalidInstructionData)?;
        self.o += n;
        Ok(s)
    }
    pub fn u8(&mut self) -> R<u8> {
        Ok(self.take::<1>()?[0])
    }
    pub fn u16(&mut self) -> R<u16> {
        Ok(u16::from_le_bytes(self.take()?))
    }
    pub fn u32(&mut self) -> R<u32> {
        Ok(u32::from_le_bytes(self.take()?))
    }
    pub fn u64(&mut self) -> R<u64> {
        Ok(u64::from_le_bytes(self.take()?))
    }
    pub fn i64(&mut self) -> R<i64> {
        Ok(i64::from_le_bytes(self.take()?))
    }
    pub fn end(&self) -> ProgramResult {
        if self.o != self.d.len() {
            return Err(ProgramError::InvalidInstructionData);
        }
        Ok(())
    }
}

/// Read helpers for external account bytes.
pub fn rd_u64(d: &[u8], o: usize) -> R<u64> {
    match d.get(o..o + 8) {
        Some(s) => {
            let mut b = [0u8; 8];
            b.copy_from_slice(s);
            Ok(u64::from_le_bytes(b))
        }
        None => Err(E::OreMismatch.into()),
    }
}

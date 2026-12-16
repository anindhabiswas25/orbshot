//! Private shot lane. A blank Shot is created on base, armed with the frozen
//! schedule, session key and package, and delegated to the TEE validator in
//! one instruction; `mark_ready` verifies the delegation from chain state.
//! Writes happen only inside the PER (`replace_selection` refuses an unarmed
//! record, and an armed record is never owned by this program on base until
//! it returns sealed). The Shot is the only account ever delegated.

use super::*;
use crate::consts::*;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use crate::ID;
use ephemeral_rollups_pinocchio as er;
use er::acl::{CreateEphemeralPermission, EphemeralMembersArgs, Member, MemberFlags};
use orbshot_spec::selection::{normalize, validate, Selection};
use orbshot_spec::NO_CELL;
use pinocchio::cpi::{Seed, Signer};
use pinocchio::{AccountView, Address, ProgramResult};

/// Data length the record prefunds for its PER permission (paid from the
/// record at `init_permission` at the Magic rate, 32 lamports/byte + 60 B).
/// The pinned SDK serializes one member in 71 B, but the deployed ACL program
/// allocated 101 B on devnet (2026-12-16, tx dHhudbHH…: "Created Magic
/// account: 101 bytes, 5152 rent"); an exact prefund left the record below
/// rent exemption (InsufficientFundsForRent). 256 B leaves headroom for ACL
/// layout growth; the surplus stays in the record and returns to its rent
/// payer at close_shot.
const PERMISSION_RESERVE_LEN: u32 = 256;

/// `[payer (s,w), round (w), entry, shot (w), system]` Permissionless while
/// PREPARING: one blank record per funded seat. Payer is the storage sponsor.
#[inline(never)]
pub fn init_shot(a: &mut [AccountView]) -> ProgramResult {
    let [payer, round, entry, shot, _system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    let r: &mut Round = load_mut(round)?;
    if r.status != status::PREPARING {
        return Err(E::WrongPhase.into());
    }
    if now()?.unix_timestamp >= r.prep_deadline.get() {
        return Err(E::PrepExpired.into());
    }
    let e = entry_of(entry, round)?;
    let (rk, wk) = (key(round), e.wallet);
    let (sk, sb) = find(&[SEED_SHOT, &rk, &wk], &ID);
    is(shot, &sk)?;
    let sbb = [sb];
    create::<Shot>(
        payer,
        shot,
        &[
            Seed::from(SEED_SHOT),
            Seed::from(&rk),
            Seed::from(&wk),
            Seed::from(&sbb),
        ],
        sb,
    )?;
    pinocchio_system::instructions::Transfer {
        from: payer,
        to: shot,
        lamports: er::magic_accounts::rent(PERMISSION_RESERVE_LEN),
    }
    .invoke()?;
    let s: &mut Shot = load_mut(shot)?;
    s.seat = e.seat;
    s.round = rk;
    s.wallet = wk;
    s.rules_hash = r.rules_hash;
    s.market = [NO_CELL; 2];
    s.extra_cells = [NO_CELL; 3];
    s.rent_payer = key(payer);
    r.m.shot.set(r.m.shot.get() | bit(e.seat));
    Ok(())
}

/// `[payer (s,w), shot (w), owner_program, buffer (w), delegation_record (w),
///   delegation_metadata (w), system, delegation_program, round, entry]`
/// Permissionless once SCHEDULED and before t0. Arms the record with the
/// schedule, the entry's session key and package, then delegates it to the
/// TEE validator with periodic commits disabled.
#[inline(never)]
pub fn delegate_shot(a: &mut [AccountView]) -> ProgramResult {
    if a.len() < 10 {
        return Err(E::InvalidAccount.into());
    }
    is(&a[2], &ID)?;
    is(&a[7], &DELEGATION_PROGRAM_ID)?;
    let (rk, wk, bump) = {
        let r: &mut Round = load(&a[8])?;
        if r.status != status::SCHEDULED || now()?.unix_timestamp >= r.t0.get() {
            return Err(E::WrongPhase.into());
        }
        let e = entry_of(&a[9], &a[8])?;
        let s: &mut Shot = load_mut(&a[1])?;
        if s.round != key(&a[8])
            || s.wallet != e.wallet
            || s.armed != 0
            || s.revision.get() != 0
            || s.sealed != 0
        {
            return Err(E::InvalidDelegation.into());
        }
        s.armed = 1;
        s.t0 = r.t0;
        s.t_lock = r.t_lock;
        s.t_end = r.t_end;
        s.session_signer = e.session_signer;
        s.extras = e.extras;
        (s.round, s.wallet, s.bump)
    };
    er::instruction::delegate::delegate_account(
        &mut a[..7],
        &[SEED_SHOT, &rk, &wk],
        bump,
        er::types::DelegateConfig {
            commit_frequency_ms: NO_PERIODIC_COMMITS,
            validator: Some(TEE_VALIDATOR),
        },
    )
}

/// `[round (w), (shot, delegation_record) × n]` args: n u8, seats[n].
/// Verified from chain state only: canonical record PDA, delegated by this
/// program to the TEE validator with periodic commits off, snapshot armed,
/// blank and carrying this round's schedule.
#[inline(never)]
pub fn mark_ready(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let (round, rest) = a.split_first().ok_or(E::InvalidAccount)?;
    let mut x = Args::new(d);
    let n = x.u8()? as usize;
    let seats = x.bytes(n)?;
    x.end()?;
    if rest.len() != 2 * n {
        return Err(E::InvalidDelegation.into());
    }
    let rk = key(round);
    let r: &mut Round = load_mut(round)?;
    if r.status != status::SCHEDULED || now()?.unix_timestamp >= r.t0.get() {
        return Err(E::WrongPhase.into());
    }
    for (i, &seat) in seats.iter().enumerate() {
        if seat >= 20 || r.m.funded.get() & bit(seat) == 0 {
            return Err(E::InvalidAccount.into());
        }
        let (shot, record) = (&rest[2 * i], &rest[2 * i + 1]);
        let wallet = r.roster[seat as usize];
        let (sk, _) = find(&[SEED_SHOT, &rk, &wallet], &ID);
        is(shot, &sk)?;
        if !shot.owned_by(&DELEGATION_PROGRAM_ID) {
            return Err(E::InvalidDelegation.into());
        }
        is(
            record,
            &er::pda::delegation_record_pda_from_delegated_account(&sk),
        )?;
        if !record.owned_by(&DELEGATION_PROGRAM_ID) {
            return Err(E::InvalidDelegation.into());
        }
        {
            let rd = record.try_borrow()?;
            if rd.len() < DLP_RECORD_LEN
                || rd[DLP_RECORD_AUTHORITY..DLP_RECORD_AUTHORITY + 32] != *TEE_VALIDATOR.as_ref()
                || rd[DLP_RECORD_OWNER..DLP_RECORD_OWNER + 32] != *ID.as_ref()
                || rd_u64(&rd, DLP_RECORD_COMMIT_FREQ)? != NO_PERIODIC_COMMITS as u64
            {
                return Err(E::InvalidDelegation.into());
            }
        }
        let sd = shot.try_borrow()?;
        if sd.len() != Shot::LEN || sd[0] != Shot::TAG || sd[1] != VERSION {
            return Err(E::InvalidDelegation.into());
        }
        // SAFETY: exact length and tag checked; align-1 layout; read only.
        let s = unsafe { &*(sd.as_ptr() as *const Shot) };
        if s.round != rk
            || s.wallet != wallet
            || s.seat != seat
            || s.armed != 1
            || s.sealed != 0
            || s.revision.get() != 0
            || s.market != [NO_CELL; 2]
            || (s.t0, s.t_lock, s.t_end) != (r.t0, r.t_lock, r.t_end)
        {
            return Err(E::InvalidDelegation.into());
        }
        r.m.delegated.set(r.m.delegated.get() | bit(seat));
    }
    if !r.has(rflag::READY) && r.m.delegated.get() == r.m.funded.get() {
        r.flags |= rflag::READY;
        emit(ev::ROUND_READY, &[&r.round_id.0]);
    }
    Ok(())
}

fn shot_seeds<'a>(s: &'a Shot, b: &'a [u8; 1]) -> [Seed<'a>; 4] {
    [
        Seed::from(SEED_SHOT),
        Seed::from(&s.round),
        Seed::from(&s.wallet),
        Seed::from(b),
    ]
}

/// PER: `[payer (s,w), shot (w), permission (w), permission_program,
///   ephemeral_vault (w), magic_program]` Permissionless, idempotent. The
/// record pays and signs, so the content is fixed by the program: private,
/// the owning wallet the only member, no authority flag.
#[inline(never)]
pub fn init_permission(a: &mut [AccountView]) -> ProgramResult {
    let [_payer, shot, permission, permission_program, vault, magic, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    is(permission_program, &PERMISSION_PROGRAM_ID)?;
    is(vault, &MAGIC_ACCOUNT_VAULT_ID)?;
    is(magic, &MAGIC_PROGRAM_ID)?;
    let s: &mut Shot = load_mut(shot)?;
    if s.armed != 1 {
        return Err(E::InvalidExecutionLane.into());
    }
    is(
        permission,
        &er::acl::permission_pda_from_permissioned_account(shot.address()),
    )?;
    if permission.owned_by(&PERMISSION_PROGRAM_ID) {
        return require_private(permission, shot.address());
    }
    let b = [s.bump];
    let seeds = shot_seeds(s, &b);
    let members = [Member {
        flags: MemberFlags::from_acl_flag_byte(
            MemberFlags::TX_LOGS | MemberFlags::TX_BALANCES | MemberFlags::TX_MESSAGE,
        ),
        pubkey: Address::new_from_array(s.wallet),
    }];
    CreateEphemeralPermission {
        permissioned_account: shot,
        permission,
        payer: shot,
        vault,
        magic_program: magic,
        permission_program,
        args: EphemeralMembersArgs {
            is_private: true,
            members: &members,
        },
    }
    .invoke_signed::<64>(&[Signer::from(&seeds)])
}

/// The record's permission exists and covers it. Only this program can
/// create it (the record must sign), always with the fixed private args.
fn require_private(permission: &AccountView, shot: &Address) -> ProgramResult {
    if !permission.owned_by(&PERMISSION_PROGRAM_ID) {
        return Err(E::InvalidDelegation.into());
    }
    let d = permission.try_borrow()?;
    if d.len() < 34 || d[2..34] != *shot.as_ref() {
        return Err(E::InvalidDelegation.into());
    }
    Ok(())
}

/// PER: `[signer (s), shot (w), permission]` args: revision u32, market[2], extras[3].
/// Owner or the entry-bound session key; only inside `[t0, t_lock)` on the
/// PER clock; revision must be previous + 1; full atomic replacement.
/// A revision keeping fewer than two market shots clears the extras.
#[inline(never)]
pub fn replace_selection(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [sig, shot, permission, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(sig)?;
    let mut x = Args::new(d);
    let (revision, market, extras) = (x.u32()?, x.take::<2>()?, x.take::<3>()?);
    x.end()?;
    let s: &mut Shot = load_mut(shot)?;
    if s.armed != 1 {
        return Err(E::InvalidExecutionLane.into());
    }
    if s.sealed != 0 {
        return Err(E::PicksLocked.into());
    }
    let sk = key(sig);
    if sk != s.wallet && (s.session_signer == [0; 32] || sk != s.session_signer) {
        return Err(E::SessionInvalid.into());
    }
    let t = now()?.unix_timestamp;
    if t < s.t0.get() {
        return Err(E::WrongPhase.into());
    }
    if t >= s.t_lock.get() {
        return Err(E::PicksLocked.into());
    }
    is(
        permission,
        &er::acl::permission_pda_from_permissioned_account(shot.address()),
    )?;
    require_private(permission, shot.address())?;
    let sel = normalize(Selection { market, extras });
    validate(&sel, s.extras).map_err(E::from)?;
    if Some(revision) != s.revision.get().checked_add(1) {
        return Err(E::RevisionConflict.into());
    }
    s.revision.set(revision);
    s.market = sel.market;
    s.extra_cells = sel.extras;
    s.last_accepted_at.set(t);
    Ok(())
}

/// `[wallet (s), entry_or_shot (w)]` The owning wallet revokes the session
/// key: on base (Entry, and an unarmed Shot) or inside the PER (Shot).
#[inline(never)]
pub fn revoke_session(a: &mut [AccountView]) -> ProgramResult {
    let [wallet, target, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(wallet)?;
    let wk = key(wallet);
    if let Ok(e) = load_mut::<Entry>(target) {
        if e.wallet != wk {
            return Err(E::Unauthorized.into());
        }
        e.session_signer = [0; 32];
    } else {
        let s: &mut Shot = load_mut(target)?;
        if s.wallet != wk {
            return Err(E::Unauthorized.into());
        }
        s.session_signer = [0; 32];
    }
    emit(ev::SESSION_REVOKED, &[&wk]);
    Ok(())
}

/// PER: `[payer (s,w), shot (w), magic_context (w), magic_program]`
/// Permissionless at or after t_end on the PER clock: seal and return the
/// record to base by this program's own commit+undelegate.
#[inline(never)]
pub fn seal_and_return_shot(a: &mut [AccountView]) -> ProgramResult {
    let [payer, shot, magic_context, magic_program, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    is(magic_program, &MAGIC_PROGRAM_ID)?;
    {
        let s: &mut Shot = load_mut(shot)?;
        if s.armed != 1 {
            return Err(E::InvalidExecutionLane.into());
        }
        let t = now()?.unix_timestamp;
        if t < s.t_end.get() {
            return Err(E::RevealTooEarly.into());
        }
        if s.sealed == 0 {
            s.sealed = 1;
            s.sealed_at.set(t);
        }
    }
    er::instruction::commit_and_undelegate::commit_and_undelegate_accounts(
        payer,
        core::slice::from_ref(shot),
        magic_context,
        magic_program,
        None,
        None,
    )
}

/// Delegation program → owner callback when a record is returned to base.
#[inline(never)]
pub fn undelegate_callback(a: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let [delegated, buffer, payer, _system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    er::instruction::undelegate::undelegate(delegated, &ID, buffer, payer, args)
}

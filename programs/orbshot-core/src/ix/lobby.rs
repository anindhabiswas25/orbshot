//! Round creation bound to one official ORE round, grant-gated joins with
//! separate market escrow and mining reserve, sealing and timeouts.

use super::*;
use crate::consts::*;
use crate::cpi::{ed25519, ore};
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use crate::ID;
use orbshot_spec::admission;
use orbshot_spec::grant::Grant;
use orbshot_spec::package::{mining_terms, setup_cost};
use pinocchio::cpi::{Seed, Signer};
use pinocchio::{AccountView, ProgramResult};
use pinocchio_system::instructions::Transfer;

/// `[admission_signer (s), payer (s,w), config (w), arena (w), rules, round (w),
///   vault (w), ore_board, ore_programdata, system]` args: expected_round_id u64.
///
/// Opens the 15-second signing window. Binds the current official ORE round
/// only if its window is active and finite with at least
/// `rules.admission_min_slots` remaining, and only if that ORE round is newer
/// than every previous binding (one game per ORE round, never re-bound).
#[inline(never)]
pub fn create_round(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admission_signer, payer, config, arena, rules, round, vault, board, programdata, _system, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(admission_signer)?;
    signer(payer)?;
    let mut x = Args::new(d);
    let id = x.u64()?;
    x.end()?;
    let c: &mut Config = load_mut(config)?;
    if c.admission_signer != key(admission_signer) {
        return Err(E::Unauthorized.into());
    }
    if c.pause & PAUSE_ADMISSIONS != 0 {
        return Err(E::Paused.into());
    }
    if id != c.next_round_id.get() {
        return Err(E::WrongPhase.into());
    }
    let ar: &mut Arena = load_mut(arena)?;
    if ar.has_active != 0 {
        return Err(E::WrongPhase.into());
    }
    let rv = rules_for(rules, &c.active_rules)?;
    #[cfg(not(feature = "privacy-harness"))]
    if c.ore_program_slot.get() != 0 {
        ore::check_pin(c, programdata)?;
    }
    #[cfg(not(feature = "privacy-harness"))]
    let b = ore::board(board)?;
    // Devnet privacy harness: no official ORE exists there; bind a synthetic,
    // strictly increasing id instead (never compiled into the deploy artifact).
    #[cfg(feature = "privacy-harness")]
    let b = ore::Board {
        round_id: ar.binding_high_water.get() + 1,
        end_slot: u64::MAX,
    };
    let clock = now()?;
    #[cfg(not(feature = "privacy-harness"))]
    {
        if !admission::admit(b.end_slot, clock.slot, rv.admission_min_slots) {
            return Err(E::OreWindowUnsafe.into());
        }
        if b.round_id <= ar.binding_high_water.get() {
            return Err(E::OreWindowUnsafe.into());
        }
    }

    let idb = id.to_le_bytes();
    let (rk, rb) = find(&[SEED_ROUND, &idb], &ID);
    is(round, &rk)?;
    let (vk, vb) = find(&[SEED_VAULT, rk.as_ref()], &ID);
    is(vault, &vk)?;
    let rbb = [rb];
    create::<Round>(
        payer,
        round,
        &[Seed::from(SEED_ROUND), Seed::from(&idb), Seed::from(&rbb)],
        rb,
    )?;
    let vbb = [vb];
    create::<Vault>(
        payer,
        vault,
        &[
            Seed::from(SEED_VAULT),
            Seed::from(rk.as_ref()),
            Seed::from(&vbb),
        ],
        vb,
    )?;

    let r: &mut Round = load_mut(round)?;
    r.vault_bump = vb;
    r.status = status::OPEN;
    r.round_id.set(id);
    r.official_round.set(b.round_id);
    r.rules_hash = c.active_rules;
    r.created_slot.set(clock.slot);
    r.offer_deadline.set(
        clock
            .unix_timestamp
            .checked_add(rv.offer_s as i64)
            .ok_or(E::Overflow)?,
    );
    r.winning_square = u8::MAX;
    r.rent_payer = key(payer);
    let v: &mut Vault = load_mut(vault)?;
    v.round = rk.to_bytes();
    v.rent_payer = key(payer);

    c.next_round_id.set(id + 1);
    ar.has_active = 1;
    ar.active_round.set(id);
    ar.binding_high_water.set(b.round_id);
    emit(
        ev::ROUND_CREATED,
        &[
            &idb,
            &b.round_id.to_le_bytes(),
            &c.active_rules,
            &r.offer_deadline.0,
        ],
    );
    Ok(())
}

/// `[wallet (s,w), config, round (w), vault (w), entry (w), rules, instructions_sysvar,
///   system, wallet_miner (w), ore_auth (w), ore_miner, ore_programdata, allow]`
/// args: seat u8, extras u8, nonce u64, expires_at i64, max_debit u64,
///       session_signer[32], ed25519_ix u16.
///
/// Requires an Ed25519 instruction in the same transaction verifying the
/// admission signer's grant for exactly these values. Atomically: market
/// entry to the vault, Entry rent, and (extras > 0) the mining cap plus the
/// chain-read setup to the wallet's ORE authority. The total wallet debit is
/// checked against the grant's `max_debit`.
#[inline(never)]
pub fn join_round(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [wallet, config, round, vault, entry, rules, ix_sysvar, _system, wallet_miner, ore_auth, ore_miner, programdata, allow, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(wallet)?;
    writable(wallet)?;
    let mut x = Args::new(d);
    let (seat, extras, nonce, expires_at, max_debit, session, ed_ix) = (
        x.u8()?,
        x.u8()?,
        x.u64()?,
        x.i64()?,
        x.u64()?,
        x.take::<32>()?,
        x.u16()?,
    );
    x.end()?;

    let c: &mut Config = load(config)?;
    if c.pause & PAUSE_ADMISSIONS != 0 {
        return Err(E::Paused.into());
    }
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    let clock = now()?;
    if r.status != status::OPEN {
        return Err(E::WrongPhase.into());
    }
    if clock.unix_timestamp >= r.offer_deadline.get() || clock.unix_timestamp >= expires_at {
        return Err(E::OfferExpired.into());
    }
    if seat >= rv.max_players || r.entry_count >= rv.max_players {
        return Err(E::LobbyFull.into());
    }
    if r.m.funded.get() & bit(seat) != 0 {
        return Err(E::AlreadyJoined.into());
    }
    if r.roster.iter().any(|k| k == &key(wallet)) {
        return Err(E::AlreadyJoined.into());
    }
    let v: &mut Vault = load(vault)?;
    if v.round != key(round) {
        return Err(E::InvalidAccount.into());
    }
    // On-chain allowlist: a direct join that skips the service still needs it.
    let (alk, _) = find(&[SEED_ALLOW, &key(wallet)], &ID);
    is(allow, &alk)?;
    if allow.data_len() == 0 {
        return Err(E::NotAllowlisted.into()); // never listed
    }
    let al: &mut Allow = load(allow)?;
    if al.allowed != 1 || al.wallet != key(wallet) {
        return Err(E::NotAllowlisted.into());
    }

    // Wallet-bound grant: cluster, program, arena, round, binding, wallet,
    // seat, package, nonce, expiry, rules, max debit and session key.
    let g = Grant {
        program_id: ID.to_bytes(),
        cluster: c.cluster,
        arena: ARENA_ID,
        round_id: r.round_id.get(),
        official_round: r.official_round.get(),
        wallet: key(wallet),
        seat,
        extras,
        nonce,
        expires_at,
        rules_hash: r.rules_hash,
        max_debit,
        session_signer: session,
    };
    ed25519::verify_grant(ix_sysvar, ed_ix, &c.admission_signer, &g.encode())?;

    let terms = mining_terms(extras, rv.extra_unit_lamports).map_err(E::from)?;
    if extras > rv.max_extras {
        return Err(E::InvalidSelection.into());
    }
    let wk = key(wallet);
    let rk = key(round);
    let (ek, eb) = find(&[SEED_ENTRY, &rk, &wk], &ID);
    is(entry, &ek)?;
    let before = wallet.lamports();
    let ebb = [eb];
    create::<Entry>(
        wallet,
        entry,
        &[
            Seed::from(SEED_ENTRY),
            Seed::from(&rk),
            Seed::from(&wk),
            Seed::from(&ebb),
        ],
        eb,
    )?;
    Transfer {
        from: wallet,
        to: vault,
        lamports: rv.entry_lamports,
    }
    .invoke()?;

    let (ak, abump) = find(&[SEED_ORE_AUTH, &wk], &ID);
    let mut setup = 0u64;
    let mut floor = 0u64;
    let mut pre = 0u64;
    if extras > 0 {
        // Devnet privacy harness is market-only: no official ORE to mine on.
        #[cfg(feature = "privacy-harness")]
        return Err(E::NotDeployable.into());
        #[cfg(not(feature = "privacy-harness"))]
        if c.pause & PAUSE_DEPLOYMENTS != 0 {
            return Err(E::DeploymentsPaused.into());
        }
        ore::check_pin(c, programdata)?;
        is(ore_auth, &ak)?;
        if !ore_auth.owned_by(&SYSTEM) || ore_auth.data_len() != 0 {
            return Err(E::InvalidAddress.into());
        }
        // One open mining obligation per wallet across rounds.
        let (wmk, wmb) = find(&[SEED_WALLET_MINER, &wk], &ID);
        is(wallet_miner, &wmk)?;
        if wallet_miner.data_len() == 0 {
            let wbb = [wmb];
            create::<WalletMiner>(
                wallet,
                wallet_miner,
                &[
                    Seed::from(SEED_WALLET_MINER),
                    Seed::from(&wk),
                    Seed::from(&wbb),
                ],
                wmb,
            )?;
            let wm: &mut WalletMiner = load_mut(wallet_miner)?;
            wm.auth_bump = abump;
            wm.wallet = wk;
            wm.rent_payer = wk;
        }
        let wm: &mut WalletMiner = load_mut(wallet_miner)?;
        if wm.open != 0 {
            return Err(E::OrePositionOpen.into());
        }
        let m = ore::miner(ore_miner, &ak)?;
        if m.exists && m.checkpoint_id != m.round_id {
            return Err(E::OrePositionOpen.into());
        }
        pre = ore_auth.lamports();
        let floor_need = rent_min(0)?;
        floor = floor_need.saturating_sub(pre);
        setup = setup_cost(
            m.exists,
            m.checkpoint_fee,
            pre,
            rent_min(MINER_LEN)?,
            ORE_CHECKPOINT_FEE,
            0,
        ) + floor;
        if setup > rv.setup_cap_max {
            return Err(E::SetupCapExceeded.into());
        }
        let fund = terms.cap.checked_add(setup).ok_or(E::Overflow)?;
        Transfer {
            from: wallet,
            to: ore_auth,
            lamports: fund,
        }
        .invoke()?;
        wm.open = 1;
        wm.open_round.set(r.round_id.get());
        wm.rounds.set(wm.rounds.get() + 1);
    }
    let debited = before.checked_sub(wallet.lamports()).ok_or(E::Overflow)?;
    if debited > max_debit {
        return Err(E::MaxDebitExceeded.into());
    }

    let e: &mut Entry = load_mut(entry)?;
    e.seat = seat;
    e.extras = extras;
    e.wallet = wk;
    e.round = rk;
    e.session_signer = session;
    e.rent_payer = wk;
    e.grant_nonce.set(nonce);
    e.max_debit.set(max_debit);
    e.deposit.set(rv.entry_lamports);
    e.joined_at.set(clock.unix_timestamp);
    e.market = [orbshot_spec::NO_CELL; 2];
    e.extra_cells = [orbshot_spec::NO_CELL; 3];
    e.auth_bump = abump;
    e.cells_n = terms.cells;
    e.cap.set(terms.cap);
    e.unit.set(terms.unit);
    e.setup_cap.set(setup);
    e.floor.set(floor);
    e.pre_balance.set(pre);
    e.mining_state = if extras > 0 {
        mstate::RESERVED
    } else {
        mstate::DISABLED
    };

    let sb = bit(seat);
    r.roster[seat as usize] = wk;
    r.entry_count += 1;
    r.m.funded.set(r.m.funded.get() | sb);
    r.gross_deposits.set(
        r.gross_deposits
            .get()
            .checked_add(rv.entry_lamports)
            .ok_or(E::Overflow)?,
    );
    if extras > 0 {
        r.m.mining.set(r.m.mining.get() | sb);
        r.mining_reserved
            .set(r.mining_reserved.get() + terms.cap + setup);
    } else {
        // Proven no-deploy at join: nothing was reserved.
        r.m.release.set(r.m.release.get() | sb);
        r.m.resolved.set(r.m.resolved.get() | sb);
        r.m.no_deploy.set(r.m.no_deploy.get() | sb);
    }
    emit(
        ev::ENTRY_CONFIRMED,
        &[&r.round_id.0, &[seat, extras], &wk, &debited.to_le_bytes()],
    );
    Ok(())
}

/// `[config, round (w), rules]` Permissionless. Freezes the roster when the
/// lobby is full or the offer window has ended; cancels below the minimum.
#[inline(never)]
pub fn seal_lobby(a: &mut [AccountView]) -> ProgramResult {
    let [_config, round, rules, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    if r.status != status::OPEN {
        return Err(E::WrongPhase.into());
    }
    let t = now()?.unix_timestamp;
    if !(r.entry_count == rv.max_players || t >= r.offer_deadline.get()) {
        return Err(E::WrongPhase.into());
    }
    r.sealed_at.set(t);
    if r.entry_count < rv.min_players {
        cancel(r, E::InsufficientPlayers);
        return Ok(());
    }
    r.status = status::PREPARING;
    r.prep_deadline
        .set(t.checked_add(rv.prep_timeout_s as i64).ok_or(E::Overflow)?);
    emit(ev::LOBBY_SEALED, &[&r.round_id.0, &[r.entry_count]]);
    Ok(())
}

/// `[round (w)]` Permissionless all-refund cancel once a deadline is missed.
/// At exactly the settlement deadline the timeout wins over finalize.
#[inline(never)]
pub fn cancel_timeout(a: &mut [AccountView]) -> ProgramResult {
    let [round, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let t = now()?.unix_timestamp;
    let ready = r.has(rflag::READY);
    let reason = match r.status {
        status::FINALIZED | status::CANCELLED => return Err(E::AlreadySettled.into()),
        status::OPEN if t >= r.offer_deadline.get() => E::InsufficientPlayers,
        status::PREPARING if t >= r.prep_deadline.get() => E::PrepExpired,
        status::SCHEDULED | status::SETTLING if !ready && t >= r.t0.get() => E::NotReady,
        status::SCHEDULED | status::SETTLING if t >= r.settle_deadline.get() => {
            E::SettlementExpired
        }
        _ => return Err(E::WrongPhase.into()),
    };
    if r.sealed_at.get() == 0 {
        r.sealed_at.set(t);
    }
    cancel(r, reason);
    Ok(())
}

/// PDA signer seeds for a wallet's ORE authority.
pub fn auth_signer<'a>(wallet: &'a [u8; 32], bump: &'a [u8; 1]) -> [Seed<'a>; 3] {
    [
        Seed::from(SEED_ORE_AUTH),
        Seed::from(wallet),
        Seed::from(bump),
    ]
}

pub fn _signer_of<'a>(seeds: &'a [Seed<'a>; 3]) -> Signer<'a, 'a> {
    Signer::from(seeds)
}

//! Optional mining on official ORE (PRD §5). Per seat, permissionless,
//! deterministic: after the market finalizes, the mapping VRF fixes the
//! 25-of-81 map; each mining seat then either deploys exactly once into the
//! bound ORE round (unused reserve returned in the same instruction) or is
//! skipped with an immutable on-chain reason and fully released. After the
//! official round resolves: checkpoint → SOL sweep → ORE delivery.
//!
//! Round-level accounting: `mining_reserved = mining_released +
//! mining_deployed + outstanding`, where `mining_deployed` is everything
//! spent into ORE (principal and setup) and the authority floor stays
//! outstanding until the final sweep.

use super::*;
use crate::consts::*;
use crate::cpi::{ore, token, vrf};
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use crate::ID;
use orbshot_spec::admission::may_deploy;
use orbshot_spec::map::{self, MapInput};
use orbshot_spec::pair::map_caller_seed;
use orbshot_spec::selection::Selection;
use pinocchio::cpi::{Seed, Signer};
use pinocchio::instruction::InstructionAccount;
use pinocchio::{AccountView, ProgramResult};
use pinocchio_system::instructions::Transfer;

/// `[payer (s,w), round (w), vrf_queue (w), program_identity, vrf_program,
///   slot_hashes, system, config]` Permissionless, once, after FINALIZED when
/// any seat mines. The caller seed binds round, official round and the
/// folded final selections, so the map cannot be drawn before picks lock.
#[inline(never)]
pub fn request_mapping(a: &mut [AccountView]) -> ProgramResult {
    let [payer, round, queue, identity, vrf_program, slot_hashes, system, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    load::<Config>(config)?;
    let r: &mut Round = load_mut(round)?;
    if r.status != status::FINALIZED || r.m.mining.get() == 0 {
        return Err(E::WrongPhase.into());
    }
    if r.has(rflag::MAP_REQUESTED) {
        return Err(E::VrfAlreadyRequested.into());
    }
    r.flags |= rflag::MAP_REQUESTED;
    let seed = map_caller_seed::<SolSha>(&key(round), r.official_round.get(), &r.selection_commit);
    let metas = [
        InstructionAccount::writable(round.address()),
        InstructionAccount::readonly(config.address()),
    ];
    vrf::request(
        &vrf::Request {
            payer,
            queue,
            identity,
            vrf: vrf_program,
            slot_hashes,
            system,
        },
        seed,
        crate::tag::CONSUME_MAPPING,
        &metas,
    )
}

/// `[vrf_identity (s), round (w), config]` data: vrf_output[32]. No-op when unexpected.
#[inline(never)]
pub fn consume_mapping(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [identity, round, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    vrf::check_callback(identity)?;
    let out: [u8; 32] = Args::new(d).take()?;
    let c: &mut Config = load(config)?;
    let r: &mut Round = load_mut(round)?;
    if !r.has(rflag::MAP_REQUESTED) || r.has(rflag::MAPPED) {
        return Ok(());
    }
    let input = MapInput {
        program_id: ID.as_array(),
        cluster: &c.cluster,
        orbshot_round: r.round_id.get(),
        official_round: r.official_round.get(),
        rules_hash: &r.rules_hash,
        vrf_output: &out,
    };
    let seed = map::seed::<SolSha>(&input);
    let Some(m) = map::map_from_seed::<SolSha>(&seed) else {
        return Ok(()); // exhausted: seats skip WINDOW_CLOSED later
    };
    r.map = m;
    r.map_seed = seed;
    r.flags |= rflag::MAPPED;
    emit(
        ev::MAPPING_PUBLISHED,
        &[&r.round_id.0, &r.official_round.0, &seed, &r.map],
    );
    Ok(())
}

/// Deployment decision for one seat. `Ok(None)` = deployable now with this
/// mask; `Ok(Some(reason))` = terminal skip; `Err` = not decidable yet.
fn decide(
    r: &Round,
    e: &Entry,
    c: &Config,
    board: &ore::Board,
    slot: u64,
    guard: u64,
    pin_ok: bool,
) -> Result<(u8, u32), E> {
    if r.status == status::CANCELLED {
        return Ok((skip::MARKET_CANCELLED, 0));
    }
    if r.status != status::FINALIZED {
        return Err(E::WrongPhase);
    }
    let sel = Selection {
        market: e.market,
        extras: e.extra_cells,
    };
    if sel.market_count() == 0 {
        return Ok((skip::NO_VALID_SHOT, 0));
    }
    if board.round_id != r.official_round.get() {
        return Ok((skip::BOARD_MOVED, 0));
    }
    if !may_deploy(slot, board.end_slot, guard) {
        return Ok((skip::WINDOW_CLOSED, 0));
    }
    if c.pause & PAUSE_DEPLOYMENTS != 0 {
        return Ok((skip::DEPLOYMENTS_PAUSED, 0));
    }
    if !pin_ok {
        return Ok((skip::PROVIDER_CHANGED, 0));
    }
    if !r.has(rflag::MAPPED) {
        return Err(E::NotMapped);
    }
    let cells = sel.all_cells();
    let n = sel.market_count() + sel.extra_count();
    let mask = map::mask(&r.map, &cells[..n]);
    if mask == 0 {
        return Ok((skip::NO_MAPPED_PICK, 0));
    }
    Ok((skip::NONE, mask))
}

fn mining_entry<'a>(
    round: &AccountView,
    entry: &'a AccountView,
    wallet: &AccountView,
    ore_auth: &AccountView,
) -> R<&'a mut Entry> {
    let e = entry_of(entry, round)?;
    if e.wallet != key(wallet) {
        return Err(E::InvalidAccount.into());
    }
    pda(ore_auth, &[SEED_ORE_AUTH, &e.wallet], e.auth_bump, &ID)?;
    Ok(e)
}

fn wallet_miner_of<'a>(wm: &'a AccountView, wallet: &[u8; 32]) -> R<&'a mut WalletMiner> {
    let w: &mut WalletMiner = load_mut(wm)?;
    if &w.wallet != wallet {
        return Err(E::InvalidAccount.into());
    }
    Ok(w)
}

fn sys_transfer(
    from_auth: &AccountView,
    to: &AccountView,
    lamports: u64,
    wallet: &[u8; 32],
    bump: u8,
) -> ProgramResult {
    if lamports == 0 {
        return Ok(());
    }
    let b = [bump];
    let seeds = [
        Seed::from(SEED_ORE_AUTH),
        Seed::from(wallet),
        Seed::from(&b),
    ];
    Transfer {
        from: from_auth,
        to,
        lamports,
    }
    .invoke_signed(&[Signer::from(&seeds)])
}

/// `[payer (s), config, rules, round (w), entry (w), wallet (w), wallet_miner (w),
///   ore_auth (w), automation (w), board (w), ore_config, miner (w), ore_round (w),
///   treasury (w), system, ore_program, var (w), entropy_program, ore_programdata]`
///
/// Deploys `unit` lamports on every official tile mapped from the seat's
/// final cells, measures the actual position and setup from chain state,
/// and returns the unused reserve to the wallet in the same instruction.
#[inline(never)]
pub fn deploy_ore(a: &mut [AccountView]) -> ProgramResult {
    let [payer, config, rules, round, entry, wallet, wallet_miner, ore_auth, automation, board, ore_config, miner, ore_round, treasury, system, ore_program, var, entropy, programdata, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    let c: &mut Config = load(config)?;
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    let e = mining_entry(round, entry, wallet, ore_auth)?;
    if e.mining_state != mstate::RESERVED {
        return Err(E::NotDeployable.into());
    }
    let b = ore::board(board)?;
    let pin_ok = ore::check_pin(c, programdata).is_ok();
    let slot = now()?.slot;
    let (reason, mask) = decide(r, e, c, &b, slot, rv.deploy_guard_slots, pin_ok)?;
    if reason != skip::NONE {
        return Err(E::NotDeployable.into());
    }
    let official = r.official_round.get();
    let before = ore::miner(miner, ore_auth.address())?;
    let auth_before = ore_auth.lamports();
    let ab = [e.auth_bump];
    let seeds = [
        Seed::from(SEED_ORE_AUTH),
        Seed::from(&e.wallet),
        Seed::from(&ab),
    ];
    ore::deploy(
        &ore::DeployAccounts {
            authority: ore_auth,
            automation,
            board,
            config: ore_config,
            miner,
            round: ore_round,
            treasury,
            system,
            ore: ore_program,
            var,
            entropy,
        },
        e.unit.get(),
        mask,
        &[Signer::from(&seeds)],
    )?;
    let after = ore::miner(miner, ore_auth.address())?;
    if after.round_id != official {
        return Err(E::OreMismatch.into());
    }
    // Actual position from the miner's per-tile delta (a fresh round resets
    // the per-tile amounts, so the baseline is zero unless this round).
    let base = if before.exists && before.round_id == official {
        before.sol
    } else {
        [0; 25]
    };
    let (mut deployed, mut exec) = (0u64, 0u32);
    for (i, (a1, b0)) in after.sol.iter().zip(base.iter()).enumerate() {
        let dlt = a1.checked_sub(*b0).ok_or(E::OreMismatch)?;
        if dlt > 0 {
            deployed = deployed.checked_add(dlt).ok_or(E::Overflow)?;
            exec |= 1 << i;
        }
    }
    if exec & !mask != 0 {
        return Err(E::OreMismatch.into());
    }
    let spent = auth_before
        .checked_sub(ore_auth.lamports())
        .ok_or(E::OreMismatch)?;
    let setup = spent.checked_sub(deployed).ok_or(E::OreMismatch)?;
    let floor = e.floor.get();
    if deployed > e.cap.get() || setup > e.setup_cap.get() - floor {
        return Err(E::SetupCapExceeded.into());
    }
    let unused = e.cap.get() + e.setup_cap.get() - floor - spent;
    let (wk, bump) = (e.wallet, e.auth_bump);
    sys_transfer(ore_auth, wallet, unused, &wk, bump)?;

    e.requested_mask.set(mask);
    e.executed_mask.set(exec);
    e.deployed.set(deployed);
    e.setup_actual.set(setup);
    e.released.set(unused);
    e.mining_state = mstate::DEPLOYED;
    let sb = bit(e.seat);
    r.m.resolved.set(r.m.resolved.get() | sb);
    r.m.release.set(r.m.release.get() | sb);
    r.mining_deployed.set(r.mining_deployed.get() + spent);
    r.mining_released.set(r.mining_released.get() + unused);
    let wm = wallet_miner_of(wallet_miner, &wk)?;
    wm.total_deployed.set(wm.total_deployed.get() + deployed);
    emit(
        ev::MINING_DEPLOYED,
        &[
            &r.round_id.0,
            &[e.seat],
            &mask.to_le_bytes(),
            &exec.to_le_bytes(),
            &deployed.to_le_bytes(),
            &setup.to_le_bytes(),
        ],
    );
    if unused > 0 {
        emit(
            ev::RESERVE_RELEASED,
            &[&r.round_id.0, &[e.seat], &unused.to_le_bytes()],
        );
    }
    Ok(())
}

/// `[config, rules, round (w), entry (w), wallet (w), wallet_miner (w), ore_auth (w),
///   board, ore_programdata, system]` Permissionless terminal skip: records the
/// immutable reason and returns the whole authority balance (principal,
/// setup reserve, floor) to the wallet. Refused while the seat can deploy.
#[inline(never)]
pub fn release_unused(a: &mut [AccountView]) -> ProgramResult {
    let [config, rules, round, entry, wallet, wallet_miner, ore_auth, board, programdata, system, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    let c: &mut Config = load(config)?;
    let r: &mut Round = load_mut(round)?;
    let rv = rules_for(rules, &r.rules_hash)?;
    is(system, &SYSTEM)?;
    let e = mining_entry(round, entry, wallet, ore_auth)?;
    if e.mining_state != mstate::RESERVED {
        return Err(E::NotDeployable.into());
    }
    let b = ore::board(board)?;
    let pin_ok = ore::check_pin(c, programdata).is_ok();
    // A map that never arrives becomes WINDOW_CLOSED once the window shuts
    // (window checks precede the map check in `decide`).
    let (reason, _) = decide(r, e, c, &b, now()?.slot, rv.deploy_guard_slots, pin_ok)?;
    if reason == skip::NONE {
        return Err(E::NotDeployable.into());
    }
    let total = ore_auth.lamports();
    let reserved = e.cap.get() + e.setup_cap.get();
    let (wk, bump) = (e.wallet, e.auth_bump);
    sys_transfer(ore_auth, wallet, total, &wk, bump)?;
    e.released.set(reserved);
    e.recovered.set(total.saturating_sub(reserved));
    e.skip_reason = reason;
    e.mining_state = mstate::SKIPPED;
    let sb = bit(e.seat);
    r.m.resolved.set(r.m.resolved.get() | sb);
    r.m.release.set(r.m.release.get() | sb);
    r.m.no_deploy.set(r.m.no_deploy.get() | sb);
    r.mining_released.set(r.mining_released.get() + reserved);
    let wm = wallet_miner_of(wallet_miner, &wk)?;
    wm.open = 0;
    emit(
        ev::MINING_SKIPPED,
        &[&r.round_id.0, &[e.seat, reason], &total.to_le_bytes()],
    );
    Ok(())
}

/// `[payer (s,w), round (w), entry (w), ore_auth (w), automation, board, miner (w),
///   ore_round (w), treasury (w), system, ore_program]`
/// Permissionless official checkpoint of the bound round (skipped when
/// someone already checkpointed directly on ORE); verified from the miner.
#[inline(never)]
pub fn checkpoint(a: &mut [AccountView]) -> ProgramResult {
    let [payer, round, entry, ore_auth, automation, board, miner, ore_round, treasury, system, ore_program, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    is(ore_program, &ORE_PROGRAM)?;
    let r: &mut Round = load_mut(round)?;
    let e = entry_of(entry, round)?;
    pda(ore_auth, &[SEED_ORE_AUTH, &e.wallet], e.auth_bump, &ID)?;
    if e.mining_state != mstate::DEPLOYED {
        return Err(E::WrongPhase.into());
    }
    let official = r.official_round.get();
    let b = ore::board(board)?;
    if b.round_id <= official {
        return Err(E::CheckpointPending.into());
    }
    let m = ore::miner(miner, ore_auth.address())?;
    if m.round_id != official {
        return Err(E::OreMismatch.into());
    }
    if m.checkpoint_id != official {
        // A closed (expired) round still checkpoints: ORE marks the miner
        // checkpointed with no rewards, so the floor and returned SOL flow back.
        ore::ore_round_or_closed(ore_round, official)?;
        ore::checkpoint(
            payer, ore_auth, automation, board, miner, ore_round, treasury, system,
        )?;
    }
    let m = ore::miner(miner, ore_auth.address())?;
    if m.checkpoint_id != official {
        return Err(E::CheckpointPending.into());
    }
    let slot = now()?.slot;
    e.checkpoint_slot.set(slot);
    e.ore_gross.set(m.ore_refined + m.ore_unrefined);
    e.mining_state = mstate::CHECKPOINTED;
    r.m.checkpoint.set(r.m.checkpoint.get() | bit(e.seat));
    emit(
        ev::MINING_CHECKPOINTED,
        &[&r.round_id.0, &[e.seat], &slot.to_le_bytes()],
    );
    Ok(())
}

fn maybe_settled(r: &mut Round, e: &mut Entry, wm: &mut WalletMiner) {
    let sb = bit(e.seat);
    if r.m.sol.get() & sb != 0 && r.m.ore.get() & sb != 0 {
        e.mining_state = mstate::SETTLED;
        wm.open = 0;
    }
}

/// `[round (w), entry (w), wallet (w), wallet_miner (w), ore_auth (w), board (w),
///   miner (w), system, ore_program]` Permissionless after the checkpoint:
/// official ClaimSOL into the authority, then the whole authority balance
/// (winnings, returned SOL, floor, any donation) to the wallet.
#[inline(never)]
pub fn settle_mining_sol(a: &mut [AccountView]) -> ProgramResult {
    let [round, entry, wallet, wallet_miner, ore_auth, board, miner, system, ore_program, ..] = a
    else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    let e = mining_entry(round, entry, wallet, ore_auth)?;
    let sb = bit(e.seat);
    if r.m.checkpoint.get() & sb == 0 || r.m.sol.get() & sb != 0 {
        return Err(E::WrongPhase.into());
    }
    ore::board(board)?;
    ore::miner(miner, ore_auth.address())?;
    let (wk, bump) = (e.wallet, e.auth_bump);
    let ab = [bump];
    let seeds = [Seed::from(SEED_ORE_AUTH), Seed::from(&wk), Seed::from(&ab)];
    ore::claim_sol(
        ore_auth,
        board,
        miner,
        system,
        ore_program,
        &[Signer::from(&seeds)],
    )?;
    let total = ore_auth.lamports();
    sys_transfer(ore_auth, wallet, total, &wk, bump)?;
    e.sol_paid.set(total);
    r.m.sol.set(r.m.sol.get() | sb);
    r.mining_released
        .set(r.mining_released.get() + e.floor.get());
    r.mining_sol_paid.set(r.mining_sol_paid.get() + total);
    let wm = wallet_miner_of(wallet_miner, &wk)?;
    wm.total_sol_paid.set(wm.total_sol_paid.get() + total);
    emit(
        ev::MINING_SOL_PAID,
        &[&r.round_id.0, &[e.seat], &total.to_le_bytes()],
    );
    maybe_settled(r, e, wm);
    Ok(())
}

/// `[payer (s,w), round (w), entry (w), wallet, wallet_miner (w), ore_auth (w), board (w),
///   miner (w), mint (w), auth_ata (w), treasury (w), treasury_ata (w), system,
///   token, ata_program, ore_program, wallet_ata (w)]`
/// Permissionless after the checkpoint: official ClaimORE (all) into the
/// authority's token account, transfer to the wallet's canonical ATA, close
/// the authority's token account. The payer fronts the token-account rent
/// and the wallet ATA rent if missing; it is refunded on close (the ATA rent
/// is the approved cranker cost).
#[inline(never)]
pub fn claim_ore(a: &mut [AccountView]) -> ProgramResult {
    let [payer, round, entry, wallet, wallet_miner, ore_auth, board, miner, mint, auth_ata, treasury, treasury_ata, system, token_prog, ata_program, ore_program, wallet_ata, ..] =
        a
    else {
        return Err(E::InvalidAccount.into());
    };
    signer(payer)?;
    let r: &mut Round = load_mut(round)?;
    let e = mining_entry(round, entry, wallet, ore_auth)?;
    let sb = bit(e.seat);
    if r.m.checkpoint.get() & sb == 0 || r.m.ore.get() & sb != 0 {
        return Err(E::WrongPhase.into());
    }
    let m = ore::miner(miner, ore_auth.address())?;
    let (wk, bump) = (e.wallet, e.auth_bump);
    let mut paid = 0u64;
    if m.ore_refined + m.ore_unrefined > 0 {
        is(mint, &ORE_MINT)?;
        is(auth_ata, &token::ata(ore_auth.address(), &ORE_MINT))?;
        is(wallet_ata, &token::ata(wallet.address(), &ORE_MINT))?;
        token::create_ata_idempotent(
            payer,
            wallet_ata,
            wallet,
            mint,
            system,
            token_prog,
            ata_program,
        )?;
        if auth_ata.data_len() == 0 {
            Transfer {
                from: payer,
                to: ore_auth,
                lamports: rent_min(TOKEN_ACCOUNT_LEN)?,
            }
            .invoke()?;
        }
        let ab = [bump];
        let seeds = [Seed::from(SEED_ORE_AUTH), Seed::from(&wk), Seed::from(&ab)];
        let signer = [Signer::from(&seeds)];
        ore::claim_ore(
            &ore::ClaimOreAccounts {
                authority: ore_auth,
                board,
                miner,
                mint,
                recipient: auth_ata,
                treasury,
                treasury_ata,
                system,
                token: token_prog,
                ata_program,
                ore: ore_program,
            },
            &signer,
        )?;
        paid = token::amount(auth_ata, &ORE_MINT, ore_auth.address())?;
        token::transfer(auth_ata, wallet_ata, ore_auth, paid, &signer)?;
        token::close_account(auth_ata, payer, ore_auth, &signer)?;
    }
    e.ore_paid.set(paid);
    r.m.ore.set(r.m.ore.get() | sb);
    r.ore_paid.set(r.ore_paid.get() + paid);
    let wm = wallet_miner_of(wallet_miner, &wk)?;
    wm.total_ore_paid.set(wm.total_ore_paid.get() + paid);
    emit(
        ev::ORE_PAID,
        &[&r.round_id.0, &[e.seat], &paid.to_le_bytes()],
    );
    maybe_settled(r, e, wm);
    Ok(())
}

/// `[round (w), board, ore_round]` Permissionless once the bound official
/// round has ended (board advanced past it). Three distinct results:
///
/// * verified outcome: canonical, ORE-owned, terminal round with RNG →
///   `OUTCOME`, winning square = rng % 25;
/// * verified empty: canonical terminal round without RNG (zero or all-ones
///   entropy) → `OUTCOME` + `OUTCOME_EMPTY`, no square;
/// * missing evidence: the canonical account was already closed by ORE →
///   `OUTCOME_MISSING` only. `OUTCOME` is never set, so `complete_round`
///   refuses a normal result and the arena stays bound (RECOVERY).
///
/// Keepers (primary and rescue) capture it well before ORE's `closes_at`
/// (end + 1 day). Each result is recorded once.
#[inline(never)]
pub fn record_ore_outcome(a: &mut [AccountView]) -> ProgramResult {
    let [round, board, ore_round, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let r: &mut Round = load_mut(round)?;
    if r.has(rflag::OUTCOME) || r.aux & aux::OUTCOME_MISSING != 0 {
        return Err(E::AlreadySettled.into());
    }
    let official = r.official_round.get();
    if ore::board(board)?.round_id <= official {
        return Err(E::OutcomeUnverified.into());
    }
    match ore::ore_round_or_closed(ore_round, official)? {
        Some(o) => {
            match ore::rng(&o.entropy) {
                Some(v) => r.winning_square = (v % 25) as u8,
                None => {
                    r.winning_square = u8::MAX;
                    r.aux |= aux::OUTCOME_EMPTY;
                }
            }
            r.ore_entropy = o.entropy;
            r.ore_winner = o.winner;
        }
        None => {
            r.winning_square = u8::MAX;
            r.aux |= aux::OUTCOME_MISSING;
            emit(
                ev::ORE_OUTCOME_MISSING,
                &[&r.round_id.0, &r.official_round.0],
            );
            return Ok(());
        }
    }
    r.flags |= rflag::OUTCOME;
    emit(
        ev::ORE_RESET,
        &[
            &r.round_id.0,
            &r.official_round.0,
            &[r.winning_square],
            &r.ore_entropy,
        ],
    );
    Ok(())
}

//! Step 5 on LiteSVM: private shot lane and settlement. Needs `anchor build`.
//!
//! Base-layer setup (init, delegate, mark_ready) runs against the real devnet
//! delegation program. PER instructions run here after `enter_per` gives the
//! record back to Orbshot ownership exactly as the rollup sees it, with a
//! synthetic permission account; the PER's own privacy and the real
//! commit+undelegate are proven on devnet (scripts/src/devnet-step5.ts).

mod common;
use common::flow::*;

use anchor_lang::AccountSerialize;
use anchor_lang::prelude::AccountMeta;
use ephemeral_rollups_sdk::access_control::structs::PERMISSION_SEED;
use ephemeral_rollups_sdk::consts::{DELEGATION_PROGRAM_ID, PERMISSION_PROGRAM_ID};
use orbshot::instructions::shots::TEE_VALIDATOR;
use orbshot::state::{ShotRecord, SnapshotKind};
use session_keys::SessionTokenV2;

// ------------------------------------------------------------------ setup

fn setup5() -> (Env, Oracle) {
    let (mut env, o) = setup(rules(1));
    env.svm
        .add_program_from_file(DELEGATION_PROGRAM_ID, fixture("magicblock_delegation.so"))
        .unwrap();
    (env, o)
}

/// SCHEDULED round with `n` players (blank records for every seat).
fn scheduled(env: &mut Env, n: usize) -> (Pubkey, Vec<Keypair>) {
    let (round, players) = preparing_round_with(env, n);
    request_pair(env, &round).unwrap();
    callback(env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    schedule(env, &round).unwrap();
    (round, players)
}

fn dlp_pda(tag: &[u8], shot: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tag, shot.as_ref()], &DELEGATION_PROGRAM_ID).0
}

fn delegate_with(env: &mut Env, round: &Pubkey, wallet: &Pubkey, validator: Pubkey) -> Result<(), InstructionError> {
    let shot = shot_pda(round, wallet);
    let ix = Instruction {
        program_id: ID,
        accounts: acc::DelegateShot {
            payer: env.keeper.pubkey(),
            round: *round,
            wallet: *wallet,
            buffer_shot: Pubkey::find_program_address(&[b"buffer", shot.as_ref()], &ID).0,
            delegation_record_shot: dlp_pda(b"delegation", &shot),
            delegation_metadata_shot: dlp_pda(b"delegation-metadata", &shot),
            shot,
            validator,
            owner_program: ID,
            delegation_program: DELEGATION_PROGRAM_ID,
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::DelegateShot {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

fn delegate(env: &mut Env, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
    delegate_with(env, round, wallet, TEE_VALIDATOR)
}

fn mark_ready(env: &mut Env, round: &Pubkey, seats: &[u8]) -> Result<(), InstructionError> {
    let r: Round = env.account(round);
    let mut metas = acc::MarkReady { round: *round }.to_account_metas(None);
    for &s in seats {
        let shot = shot_pda(round, &r.roster[s as usize]);
        metas.push(AccountMeta::new_readonly(shot, false));
        metas.push(AccountMeta::new_readonly(dlp_pda(b"delegation", &shot), false));
    }
    let ix = Instruction { program_id: ID, accounts: metas, data: ix::MarkReady { seats: seats.to_vec() }.data() };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

/// SCHEDULED, every record delegated, round ready.
fn ready_round(env: &mut Env, n: usize) -> (Pubkey, Vec<Keypair>) {
    let (round, players) = scheduled(env, n);
    for p in &players {
        delegate(env, &round, &p.pubkey()).unwrap();
    }
    let seats: Vec<u8> = (0..n as u8).collect();
    mark_ready(env, &round, &seats).unwrap();
    assert!(env.account::<Round>(&round).ready);
    (round, players)
}

fn shot_of(env: &Env, round: &Pubkey, wallet: &Pubkey) -> ShotRecord {
    let a = env.svm.get_account(&shot_pda(round, wallet)).unwrap();
    ShotRecord::try_deserialize(&mut a.data.as_slice()).unwrap()
}

fn write_shot(env: &mut Env, round: &Pubkey, wallet: &Pubkey, owner: Pubkey, f: impl FnOnce(&mut ShotRecord)) {
    let key = shot_pda(round, wallet);
    let mut a = env.svm.get_account(&key).unwrap();
    let mut rec = ShotRecord::try_deserialize(&mut a.data.as_slice()).unwrap();
    f(&mut rec);
    let mut data = Vec::new();
    rec.try_serialize(&mut data).unwrap();
    data.resize(a.data.len(), 0);
    a.data = data;
    a.owner = owner;
    env.svm.set_account(key, a).unwrap();
}

fn permission_pda(shot: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[PERMISSION_SEED, shot.as_ref()], &PERMISSION_PROGRAM_ID).0
}

fn set_permission(env: &mut Env, shot: &Pubkey, private: bool) {
    let mut data = vec![0u8, 255];
    data.extend_from_slice(shot.as_ref());
    data.push(private as u8);
    env.svm
        .set_account(
            permission_pda(shot),
            Account { lamports: 1_000_000, data, owner: PERMISSION_PROGRAM_ID, executable: false, rent_epoch: 0 },
        )
        .unwrap();
}

/// The record as the PER holds it: owned by Orbshot (not the delegation
/// program), with its private permission.
fn enter_per(env: &mut Env, round: &Pubkey, wallet: &Pubkey) {
    write_shot(env, round, wallet, ID, |_| {});
    set_permission(env, &shot_pda(round, wallet), true);
}

/// What `seal_and_return_shot` leaves on base after commit+undelegate.
fn return_sealed(env: &mut Env, round: &Pubkey, wallet: &Pubkey) {
    let t = env.now();
    write_shot(env, round, wallet, ID, |r| {
        r.sealed = true;
        r.sealed_at = t;
    });
}

fn replace(env: &mut Env, round: &Pubkey, signer: &Keypair, wallet: &Pubkey, session: Option<Pubkey>, rev: u32, cells: &[u8]) -> Result<(), InstructionError> {
    let shot = shot_pda(round, wallet);
    let ix = Instruction {
        program_id: ID,
        accounts: acc::ReplaceShots { signer: signer.pubkey(), shot, permission: permission_pda(&shot), session_token: session }
            .to_account_metas(None),
        data: ix::ReplaceShots { revision: rev, cells: cells.to_vec() }.data(),
    };
    env.send(&[ix], signer, &[])
}

fn session_pda(signer: &Pubkey, owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[SessionTokenV2::SEED_PREFIX.as_bytes(), ID.as_ref(), signer.as_ref(), owner.as_ref()],
        &session_keys::ID,
    )
    .0
}

fn set_session(env: &mut Env, key: Pubkey, token: SessionTokenV2) {
    let mut data = Vec::new();
    token.try_serialize(&mut data).unwrap();
    env.svm
        .set_account(key, Account { lamports: 10_000_000, data, owner: session_keys::ID, executable: false, rent_epoch: 0 })
        .unwrap();
}

fn reveal(env: &mut Env, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RegisterReveal { round: *round, entry: entry_pda(round, wallet), shot: shot_pda(round, wallet) }
            .to_account_metas(None),
        data: ix::RegisterReveal {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

fn score_entry(env: &mut Env, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
    let ix = Instruction {
        program_id: ID,
        accounts: acc::ScoreEntry { round: *round, entry: entry_pda(round, wallet) }.to_account_metas(None),
        data: ix::ScoreEntry {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

fn finalize(env: &mut Env, round: &Pubkey) -> Result<(), InstructionError> {
    env.transition(round, ix::FinalizeRound {}.data())
}

/// Accept OPEN and CLOSE snapshots moving X by `dx_ppb` and Y by `dy_ppb`.
fn settle_orb(env: &mut Env, o: &Oracle, round: &Pubkey, dx_ppb: i64, dy_ppb: i64) {
    let r: Round = env.account(round);
    let open = open_prices(env, round);
    let close = [open[0] + open[0] / 1_000_000_000 * dx_ppb, open[1] + open[1] / 1_000_000_000 * dy_ppb];
    let now = env.now().max(r.t_end);
    env.set_time(now);
    let m = pair_message(env, o, round, us(r.t0), open);
    submit(env, o, round, SnapshotKind::Open, &m, NORMAL).0.unwrap();
    let m = pair_message(env, o, round, us(r.t_end), close);
    submit(env, o, round, SnapshotKind::Close, &m, NORMAL).0.unwrap();
}

/// Cell whose center is nearest the settled orb.
fn nearest_cell(x: i64, y: i64) -> u8 {
    (0..81u8).min_by_key(|&c| orbshot::math::cell_score(c, x, y).unwrap()).unwrap()
}

// ------------------------------------------------------------ setup tests

#[test]
fn every_seat_gets_one_blank_record_before_schedule() {
    let (mut env, _) = setup5();
    let round = env.create_round(0).unwrap();
    let players: Vec<Keypair> = (0..3).map(|_| env.funded(10 * D)).collect();
    for p in &players {
        env.join(&round, p).unwrap();
    }
    expect_err(init_shot(&mut env, &round, &players[0].pubkey()), OrbshotError::WrongPhase); // still OPEN
    let t = env.now() + 60;
    env.set_time(t);
    env.seal(&round).unwrap();
    request_pair(&mut env, &round).unwrap();
    callback(&mut env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    init_shot(&mut env, &round, &players[0].pubkey()).unwrap();
    init_shot(&mut env, &round, &players[1].pubkey()).unwrap();
    expect_err(schedule(&mut env, &round), OrbshotError::MissingShotRecord); // seat 2 has no record
    assert!(init_shot(&mut env, &round, &players[0].pubkey()).is_err(), "second record for a seat");
    let stranger = env.funded(D);
    assert!(init_shot(&mut env, &round, &stranger.pubkey()).is_err(), "no record without an entry");
    init_shot(&mut env, &round, &players[2].pubkey()).unwrap();
    schedule(&mut env, &round).unwrap();
    let rec = shot_of(&env, &round, &players[1].pubkey());
    assert_eq!((rec.seat, rec.armed, rec.count, rec.revision, rec.max_shots), (1, false, 0, 0, 2));
}

#[test]
fn delegation_is_verified_on_base_before_ready() {
    let (mut env, _) = setup5();
    let (round, players) = scheduled(&mut env, 3);
    let r: Round = env.account(&round);

    // Only the pinned TEE validator.
    expect_err(delegate_with(&mut env, &round, &players[0].pubkey(), Pubkey::new_unique()), OrbshotError::InvalidDelegation);
    for p in &players[..2] {
        delegate(&mut env, &round, &p.pubkey()).unwrap();
    }
    let shot0 = shot_pda(&round, &players[0].pubkey());
    let acct = env.svm.get_account(&shot0).unwrap();
    assert_eq!(acct.owner, DELEGATION_PROGRAM_ID);
    let rec = ShotRecord::try_deserialize(&mut acct.data.as_slice()).unwrap();
    assert!(rec.armed && rec.count == 0 && rec.t0 == r.t0 && rec.t_end == r.t_end, "base copy: armed, blank");
    assert!(delegate(&mut env, &round, &players[0].pubkey()).is_err(), "already delegated");

    // Seat 2 not delegated yet: verifying it fails; partial batches are fine.
    expect_err(mark_ready(&mut env, &round, &[2]), OrbshotError::InvalidDelegation);
    mark_ready(&mut env, &round, &[0, 1]).unwrap();
    assert!(!env.account::<Round>(&round).ready);

    // A delegation record that names another validator, or allows periodic
    // commits, is refused.
    delegate(&mut env, &round, &players[2].pubkey()).unwrap();
    let rec_key = dlp_pda(b"delegation", &shot_pda(&round, &players[2].pubkey()));
    let genuine = env.svm.get_account(&rec_key).unwrap();
    let mut forged = genuine.clone();
    forged.data[8..40].copy_from_slice(Pubkey::new_unique().as_ref()); // authority
    env.svm.set_account(rec_key, forged).unwrap();
    expect_err(mark_ready(&mut env, &round, &[2]), OrbshotError::InvalidDelegation);
    let mut periodic = genuine.clone();
    let off = 8 + 32 + 32 + 8 + 8;
    periodic.data[off..off + 8].copy_from_slice(&1_000u64.to_le_bytes());
    env.svm.set_account(rec_key, periodic).unwrap();
    expect_err(mark_ready(&mut env, &round, &[2]), OrbshotError::InvalidDelegation);
    env.svm.set_account(rec_key, genuine).unwrap();

    mark_ready(&mut env, &round, &[2]).unwrap();
    assert!(env.account::<Round>(&round).ready);

    // After t0 nothing more can be delegated or verified.
    env.set_time(r.t0);
    expect_err(mark_ready(&mut env, &round, &[0]), OrbshotError::NotReady);
}

#[test]
fn not_all_delegated_by_t0_cancels() {
    let (mut env, _) = setup5();
    let (round, players) = scheduled(&mut env, 3);
    delegate(&mut env, &round, &players[0].pubkey()).unwrap();
    let r: Round = env.account(&round);
    env.set_time(r.t0);
    expect_err(delegate(&mut env, &round, &players[1].pubkey()), OrbshotError::NotReady);
    env.cancel(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).cancel_reason, custom(OrbshotError::NotReady));
}

// --------------------------------------------------------------- PER lane

#[test]
fn shots_only_from_owner_or_session_inside_the_window() {
    let (mut env, _) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let (a, b) = (players[0].insecure_clone(), players[1].insecure_clone());
    let r: Round = env.account(&round);

    // On base the record is owned by the delegation program: unusable.
    env.set_time(r.t0);
    expect_anchor_err(
        replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40]),
        anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram as u32,
    );

    enter_per(&mut env, &round, &a.pubkey());
    env.set_time(r.t0 - 1);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40]), OrbshotError::InputClosed);
    env.set_time(r.t0);
    replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40, 51]).unwrap();
    let rec = shot_of(&env, &round, &a.pubkey());
    assert_eq!((rec.revision, rec.count, rec.cells, rec.last_accepted_at), (1, 2, [40, 51], r.t0));

    // Opponent, wrong revision, bad lists.
    expect_err(replace(&mut env, &round, &b, &a.pubkey(), None, 2, &[0]), OrbshotError::UnauthorizedSession);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[1]), OrbshotError::InvalidRevision);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 3, &[1]), OrbshotError::InvalidRevision);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[1, 2, 3]), OrbshotError::InvalidShotCount);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[5, 5]), OrbshotError::DuplicateCell);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[9, 3]), OrbshotError::InvalidCell);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[81]), OrbshotError::InvalidCell);

    // Session key: valid V2 token for (program, signer, owner), short-lived.
    let s = env.funded(D);
    let token = session_pda(&s.pubkey(), &a.pubkey());
    let t = |valid_until: i64, authority: Pubkey| SessionTokenV2 {
        authority,
        target_program: ID,
        session_signer: s.pubkey(),
        fee_payer: a.pubkey(),
        valid_until,
    };
    set_session(&mut env, token, t(r.t_end, a.pubkey()));
    replace(&mut env, &round, &s, &a.pubkey(), Some(token), 2, &[42]).unwrap();
    expect_err(replace(&mut env, &round, &s, &a.pubkey(), None, 3, &[43]), OrbshotError::UnauthorizedSession);
    set_session(&mut env, token, t(r.t0 + 301, a.pubkey())); // too long-lived
    expect_err(replace(&mut env, &round, &s, &a.pubkey(), Some(token), 3, &[43]), OrbshotError::UnauthorizedSession);
    set_session(&mut env, token, t(r.t0, a.pubkey())); // expired
    expect_err(replace(&mut env, &round, &s, &a.pubkey(), Some(token), 3, &[43]), OrbshotError::UnauthorizedSession);
    // Round scope: a token outliving this round's t_end (one that could still
    // be valid when a later round opens) is refused, even though it is short.
    set_session(&mut env, token, t(r.t_end + 1, a.pubkey()));
    expect_err(replace(&mut env, &round, &s, &a.pubkey(), Some(token), 3, &[43]), OrbshotError::UnauthorizedSession);
    // A token minted for B cannot write A's record.
    let tb = session_pda(&s.pubkey(), &b.pubkey());
    set_session(&mut env, tb, SessionTokenV2 { authority: b.pubkey(), ..t(r.t_end, b.pubkey()) });
    expect_err(replace(&mut env, &round, &s, &a.pubkey(), Some(tb), 3, &[43]), OrbshotError::UnauthorizedSession);

    // Clearing is allowed; the window closes at t_lock.
    replace(&mut env, &round, &a, &a.pubkey(), None, 3, &[]).unwrap();
    env.set_time(r.t_lock);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 4, &[1]), OrbshotError::InputClosed);
}

#[test]
fn shots_need_a_private_permission_and_an_armed_unsealed_record() {
    let (mut env, _) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let a = players[0].insecure_clone();
    let shot = shot_pda(&round, &a.pubkey());
    let r: Round = env.account(&round);
    env.set_time(r.t0);
    write_shot(&mut env, &round, &a.pubkey(), ID, |_| {});

    // No permission account yet.
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40]), OrbshotError::InvalidDelegation);
    set_permission(&mut env, &shot, false);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40]), OrbshotError::InvalidDelegation);
    set_permission(&mut env, &shot, true);
    replace(&mut env, &round, &a, &a.pubkey(), None, 1, &[40]).unwrap();

    write_shot(&mut env, &round, &a.pubkey(), ID, |r| r.armed = false);
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[41]), OrbshotError::InvalidExecutionLane);
    write_shot(&mut env, &round, &a.pubkey(), ID, |r| {
        r.armed = true;
        r.sealed = true;
    });
    expect_err(replace(&mut env, &round, &a, &a.pubkey(), None, 2, &[41]), OrbshotError::InputClosed);
}

// ------------------------------------------------------------- settlement

#[test]
fn full_round_with_split_pot_and_no_shot_refund() {
    let (mut env, o) = setup5();
    let (round, players) = ready_round(&mut env, 4);
    let r: Round = env.account(&round);

    // Orb: X +0.10%, Y -0.05%. Precompute so seats 0 and 1 tie on the best cell.
    let open = open_prices(&env, &round);
    let rules = rules(1);
    let step = |a: u16| rules.assets.iter().find(|p| p.asset_id == a).unwrap().cell_step_ppb;
    let x = orbshot::math::coordinate(open[0], open[0] + open[0] / 1_000_000_000 * 1_000_000, step(r.asset_x)).unwrap();
    let y = orbshot::math::coordinate(open[1], open[1] - open[1] / 1_000_000_000 * 500_000, step(r.asset_y)).unwrap();
    let best = nearest_cell(x, y);
    let far = if best < 40 { 80 } else { 0 };

    env.set_time(r.t0 + 2);
    let picks: [&[u8]; 4] = [&[best], &[best.min(far), best.max(far)], &[far], &[]];
    for (p, cells) in players.iter().zip(picks) {
        enter_per(&mut env, &round, &p.pubkey());
        if !cells.is_empty() {
            replace(&mut env, &round, p, &p.pubkey(), None, 1, cells).unwrap();
        }
    }

    // Reveal is refused before t_end and while records are still in the PER.
    env.set_time(r.t_end - 1);
    expect_err(reveal(&mut env, &round, &players[0].pubkey()), OrbshotError::RevealTooEarly);
    env.set_time(r.t_end);
    expect_err(reveal(&mut env, &round, &players[0].pubkey()), OrbshotError::MissingReveal); // not sealed

    // Seats 0-1 reveal before the snapshots, 2-3 after.
    for p in &players {
        return_sealed(&mut env, &round, &p.pubkey());
    }
    reveal(&mut env, &round, &players[0].pubkey()).unwrap();
    reveal(&mut env, &round, &players[1].pubkey()).unwrap();
    reveal(&mut env, &round, &players[1].pubkey()).unwrap(); // duplicate: no-op
    assert_eq!(env.account::<Round>(&round).scored_bitmap, 0);
    settle_orb(&mut env, &o, &round, 1_000_000, -500_000);
    let rr: Round = env.account(&round);
    assert_eq!((rr.x, rr.y), (x, y));
    reveal(&mut env, &round, &players[2].pubkey()).unwrap();
    expect_err(finalize(&mut env, &round), OrbshotError::MissingReveal);
    reveal(&mut env, &round, &players[3].pubkey()).unwrap();
    expect_err(finalize(&mut env, &round), OrbshotError::MissingReveal); // 0, 1 unscored
    score_entry(&mut env, &round, &players[0].pubkey()).unwrap();
    score_entry(&mut env, &round, &players[1].pubkey()).unwrap();
    finalize(&mut env, &round).unwrap();

    let f: Round = env.account(&round);
    assert_eq!(f.status, RoundStatus::Finalized);
    assert_eq!((f.valid_bitmap, f.winner_bitmap, f.valid_count, f.winner_count), (0b0111, 0b0011, 3, 2));
    assert_eq!((f.prize_liability, f.refund_liability), (3 * D, D));
    assert_eq!(env.account::<Config>(&config_pda()).active_round, Pubkey::default());
    let e1: Entry = env.account(&entry_pda(&round, &players[1].pubkey()));
    assert!(e1.revealed && e1.scored && e1.shot_count == 2);

    // Claims: winners split 3D, the no-shot seat is refunded, the loser has nothing.
    let paid = |env: &mut Env, w: &Pubkey| {
        let before = env.lamports(w);
        env.claim(&round, w).map(|_| env.lamports(w) - before)
    };
    assert_eq!(paid(&mut env, &players[0].pubkey()).unwrap(), 3 * D / 2);
    assert_eq!(paid(&mut env, &players[1].pubkey()).unwrap(), 3 * D / 2);
    expect_err(paid(&mut env, &players[2].pubkey()), OrbshotError::NoEntitlement);
    assert_eq!(paid(&mut env, &players[3].pubkey()).unwrap(), D);
    env.close_vault(&round).unwrap();
}

#[test]
fn fewer_than_three_valid_seats_cancels_with_refunds() {
    let (mut env, o) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let r: Round = env.account(&round);
    env.set_time(r.t0);
    for (i, p) in players.iter().enumerate() {
        enter_per(&mut env, &round, &p.pubkey());
        if i < 2 {
            replace(&mut env, &round, p, &p.pubkey(), None, 1, &[40]).unwrap();
        }
        return_sealed(&mut env, &round, &p.pubkey());
    }
    settle_orb(&mut env, &o, &round, 0, 0);
    for p in &players {
        reveal(&mut env, &round, &p.pubkey()).unwrap();
    }
    finalize(&mut env, &round).unwrap();
    let f: Round = env.account(&round);
    assert_eq!(f.status, RoundStatus::Cancelled);
    assert_eq!(f.cancel_reason, custom(OrbshotError::InsufficientPlayers));
    for p in &players {
        env.claim(&round, &p.pubkey()).unwrap();
    }
    env.close_vault(&round).unwrap();
}

#[test]
fn settlement_guards() {
    let (mut env, o) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let r: Round = env.account(&round);
    env.set_time(r.t_end);
    for p in &players {
        enter_per(&mut env, &round, &p.pubkey());
        return_sealed(&mut env, &round, &p.pubkey());
    }
    // A record with a write outside [t0, t_lock) is refused at reveal.
    write_shot(&mut env, &round, &players[0].pubkey(), ID, |s| {
        s.count = 1;
        s.cells = [40, 0];
        s.last_accepted_at = r.t_lock;
    });
    expect_err(reveal(&mut env, &round, &players[0].pubkey()), OrbshotError::InputClosed);
    // A record armed with another schedule is refused.
    write_shot(&mut env, &round, &players[0].pubkey(), ID, |s| {
        s.last_accepted_at = r.t0;
        s.t_end += 1;
    });
    expect_err(reveal(&mut env, &round, &players[0].pubkey()), OrbshotError::InvalidDelegation);
    // Another wallet's record cannot stand in for this entry.
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RegisterReveal {
            round,
            entry: entry_pda(&round, &players[1].pubkey()),
            shot: shot_pda(&round, &players[2].pubkey()),
        }
        .to_account_metas(None),
        data: ix::RegisterReveal {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    expect_anchor_err(env.send(&[ix], &keeper, &[]), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);

    // Finalize needs SETTLING (close snapshot) and every seat; the deadline wins.
    expect_err(finalize(&mut env, &round), OrbshotError::WrongPhase);
    settle_orb(&mut env, &o, &round, 0, 0);
    env.set_time(r.settle_deadline);
    expect_err(reveal(&mut env, &round, &players[1].pubkey()), OrbshotError::SettlementExpired);
    expect_err(finalize(&mut env, &round), OrbshotError::SettlementExpired);
    env.cancel(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).cancel_reason, custom(OrbshotError::SettlementExpired));
}

#[test]
fn init_permission_is_idempotent_only_for_a_real_private_permission() {
    use ephemeral_rollups_sdk::consts::{EPHEMERAL_VAULT_ID, MAGIC_PROGRAM_ID};
    let (mut env, _) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let a = players[0].pubkey();
    let shot = shot_pda(&round, &a);
    write_shot(&mut env, &round, &a, ID, |_| {});
    let init = |env: &mut Env| {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::InitPermission {
                payer: env.keeper.pubkey(),
                shot,
                permission: permission_pda(&shot),
                permission_program: PERMISSION_PROGRAM_ID,
                ephemeral_vault: EPHEMERAL_VAULT_ID,
                magic_program: MAGIC_PROGRAM_ID,
            }
            .to_account_metas(None),
            data: ix::InitPermission {}.data(),
        };
        let keeper = env.keeper.insecure_clone();
        env.send(&[ix], &keeper, &[])
    };

    // The real private permission: a no-op.
    set_permission(&mut env, &shot, true);
    init(&mut env).unwrap();
    // A public permission is not accepted as "exists".
    set_permission(&mut env, &shot, false);
    expect_err(init(&mut env), OrbshotError::InvalidDelegation);
    // Lamports alone (a stranger pre-funding the PDA) are not a permission:
    // creation is attempted (the permission program isn't loaded here, so
    // the CPI fails) instead of silently returning Ok.
    env.svm
        .set_account(
            permission_pda(&shot),
            Account { lamports: 1_000_000, data: vec![], owner: SYSTEM, executable: false, rent_epoch: 0 },
        )
        .unwrap();
    assert!(init(&mut env).is_err(), "lamports-only decoy must not count as a permission");
}

fn close_shot(env: &mut Env, round: &Pubkey, wallet: &Pubkey, rent_payer: Pubkey) -> Result<(), InstructionError> {
    let ix = Instruction {
        program_id: ID,
        accounts: acc::CloseShot { round: *round, shot: shot_pda(round, wallet), rent_payer }.to_account_metas(None),
        data: ix::CloseShot {}.data(),
    };
    let anyone = env.funded(1_000_000_000);
    env.send(&[ix], &anyone, &[])
}

#[test]
fn close_shot_reclaims_rent_only_for_returned_records_of_terminal_rounds() {
    let (mut env, o) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let r: Round = env.account(&round);
    let sponsor = env.keeper.pubkey();
    let p0 = players[0].pubkey();

    // Still delegated (owned by the delegation program): refused, whatever the phase.
    assert_ne!(env.svm.get_account(&shot_pda(&round, &p0)).unwrap().owner, ID);
    assert!(close_shot(&mut env, &round, &p0, sponsor).is_err());

    env.set_time(r.t0);
    for p in &players {
        enter_per(&mut env, &round, &p.pubkey());
        replace(&mut env, &round, p, &p.pubkey(), None, 1, &[40]).unwrap();
        return_sealed(&mut env, &round, &p.pubkey());
    }
    // Back on base but the round is not terminal: refused.
    expect_err(close_shot(&mut env, &round, &p0, sponsor), OrbshotError::WrongPhase);

    settle_orb(&mut env, &o, &round, 0, 0);
    for p in &players {
        reveal(&mut env, &round, &p.pubkey()).unwrap();
    }
    finalize(&mut env, &round).unwrap();
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Finalized);

    // Rent goes only to the record's rent payer.
    let thief = Keypair::new().pubkey();
    expect_err(close_shot(&mut env, &round, &p0, thief), OrbshotError::WrongRound);
    for p in &players {
        let key = shot_pda(&round, &p.pubkey());
        let rent = env.lamports(&key);
        let before = env.lamports(&sponsor);
        close_shot(&mut env, &round, &p.pubkey(), sponsor).unwrap();
        assert_eq!(env.lamports(&sponsor) - before, rent);
        assert!(env.svm.get_account(&key).map_or(true, |a| a.lamports == 0));
    }
    // Closed once; the outcome is still in Round/Entry and claims are unaffected.
    assert!(close_shot(&mut env, &round, &p0, sponsor).is_err());
    let e0: Entry = env.account(&entry_pda(&round, &p0));
    assert!(e0.revealed && e0.scored);
    for p in &players {
        env.claim(&round, &p.pubkey()).unwrap();
    }
    env.close_vault(&round).unwrap();
}

/// The forged-return attack from the security review: an attacker hand-builds
/// the undelegation callback (or the delegation program's own undelegate) to
/// recreate a delegated record on base with chosen, "sealed" contents.
#[test]
fn hand_built_undelegation_cannot_forge_a_returned_record() {
    let (mut env, _o) = setup5();
    let (round, players) = ready_round(&mut env, 3);
    let wallet = players[0].pubkey();
    let shot = shot_pda(&round, &wallet);
    let before = env.svm.get_account(&shot).unwrap();
    assert_eq!(before.owner, DELEGATION_PROGRAM_ID);
    let attacker = env.funded(1_000_000_000);
    let seeds = vec![orbshot::seeds::SHOT.to_vec(), round.to_bytes().to_vec(), wallet.to_bytes().to_vec()];

    // Strongest setting: the canonical buffer already holds a forged sealed record.
    let buffer = Pubkey::find_program_address(&[b"undelegate-buffer", shot.as_ref()], &DELEGATION_PROGRAM_ID).0;
    let mut forged = shot_of(&env, &round, &wallet);
    forged.sealed = true;
    forged.count = 1;
    forged.cells = [40, 0];
    let mut data = Vec::new();
    forged.try_serialize(&mut data).unwrap();
    env.svm
        .set_account(buffer, Account { lamports: 10_000_000, data, owner: DELEGATION_PROGRAM_ID, executable: false, rent_epoch: 0 })
        .unwrap();

    let callback = |buffer: Pubkey, signer: bool| Instruction {
        program_id: ID,
        accounts: {
            let mut m = acc::InitializeAfterUndelegation { base_account: shot, buffer, payer: attacker.pubkey(), system_program: SYSTEM }
                .to_account_metas(None);
            m[1].is_signer = signer;
            m
        },
        data: ix::ProcessUndelegation { account_seeds: seeds.clone() }.data(),
    };
    // 1. Canonical buffer: only the delegation program can sign for it.
    assert!(env.send(&[callback(buffer, false)], &attacker, &[]).is_err());
    // 2. A buffer the attacker can sign for is not the canonical buffer.
    let fake = Keypair::new();
    assert!(env.send(&[callback(fake.pubkey(), true)], &attacker, &[&fake]).is_err());
    // 3. The delegation program's own undelegate, signed by a non-validator.
    //    Hand-built from magicblock-delegation-program-api 3.1.0 build_undelegate.
    let dlp = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &DELEGATION_PROGRAM_ID).0;
    let undelegate = Instruction {
        program_id: DELEGATION_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(attacker.pubkey(), true),
            AccountMeta::new(shot, false),
            AccountMeta::new_readonly(ID, false),
            AccountMeta::new(buffer, false),
            AccountMeta::new_readonly(dlp_pda(b"state-diff", &shot), false),
            AccountMeta::new_readonly(dlp_pda(b"commit-state-record", &shot), false),
            AccountMeta::new(dlp_pda(b"delegation", &shot), false),
            AccountMeta::new(dlp_pda(b"delegation-metadata", &shot), false),
            AccountMeta::new(env.keeper.pubkey(), false),
            AccountMeta::new(dlp(&[b"fees-vault"]), false),
            AccountMeta::new(dlp(&[b"v-fees-vault", attacker.pubkey().as_ref()]), false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: 3u64.to_le_bytes().to_vec(), // DlpDiscriminator::Undelegate
    };
    assert!(env.send(&[undelegate], &attacker, &[]).is_err());

    // Nothing moved: still delegated, unchanged; the round cannot use it.
    let after = env.svm.get_account(&shot).unwrap();
    assert_eq!((after.owner, &after.data, after.lamports), (before.owner, &before.data, before.lamports));
    let r: Round = env.account(&round);
    env.set_time(r.t_end);
    // Anchor's owner check refuses a record the delegation program still owns.
    expect_anchor_err(reveal(&mut env, &round, &wallet), 3007); // AccountOwnedByWrongProgram
}

//! End-to-end: one complete paid round on the SBF build — grant-gated
//! joins, VRF pair, delegated private shots, Pyth Pro evidence, scoring,
//! market claims, VRF mapping, official ORE deploy/reset/checkpoint/claims,
//! the completion barrier, replay, and full rent recovery — plus the
//! cancellation path and adversarial cases.

mod common;
use common::*;
use orbshot_core::error::E;
use orbshot_core::state::*;
use orbshot_spec::map::{self, MapInput};
use orbshot_spec::math::{entry_score, finalized_entitlement};
use orbshot_spec::pair::select_ordered_pair;
use orbshot_spec::HostSha;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

struct Player {
    kp: Keypair,
    seat: u8,
    extras: u8,
    market: [u8; 2],
    extra_cells: [u8; 3],
}

/// Start official ORE round K with a direct (non-Orbshot) first deploy, so
/// the board has a finite countdown, and return K.
fn start_ore_round(h: &mut H) -> u64 {
    let k = h.ore_fresh_round();
    let e = h.funded(10 * SOL);
    h.tx(
        &[h.ore_deploy_direct(&e.pubkey(), k, SOL / 100, 1 << 24)],
        &e,
        &[],
    )
    .expect("direct ORE first deploy");
    let (_, start, end) = h.board();
    assert!(
        end != u64::MAX && end > start,
        "first deploy starts the official countdown"
    );
    k
}

fn host_map(h: &H, id: u64, official: u64, out: &[u8; 32]) -> Option<[u8; 25]> {
    map::map::<HostSha>(&MapInput {
        program_id: &orbshot_core::ID.to_bytes(),
        cluster: &CLUSTER,
        orbshot_round: id,
        official_round: official,
        rules_hash: &h.rules_hash,
        vrf_output: out,
    })
}

fn all_cells(p: &Player) -> Vec<u8> {
    p.market
        .iter()
        .chain(p.extra_cells.iter())
        .copied()
        .filter(|&c| c != NO)
        .collect()
}

#[test]
fn e2e_market_and_mining_round() {
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);

    // ---------------------------------------------------------------- lobby
    h.create_round(1).expect("create_round");
    let r = h.round(1);
    assert_eq!(
        r.official_round.get(),
        k,
        "round bound to the live official ORE round"
    );
    assert_eq!(h.arena().binding_high_water.get(), k);
    h.create_round(2)
        .expect_err(E::WrongPhase, "only one active round");

    let mut players = vec![
        Player {
            kp: h.funded(10 * SOL),
            seat: 0,
            extras: 0,
            market: [10, 20],
            extra_cells: [NO; 3],
        },
        Player {
            kp: h.funded(10 * SOL),
            seat: 1,
            extras: 2,
            market: [3, 17],
            extra_cells: [40, 41, NO],
        },
        Player {
            kp: h.funded(10 * SOL),
            seat: 2,
            extras: 3,
            market: [3, 52],
            extra_cells: [12, 66, 80],
        },
        Player {
            kp: h.funded(10 * SOL),
            seat: 3,
            extras: 1,
            market: [NO, NO],
            extra_cells: [NO; 3],
        }, // never picks
    ];
    let session_b = h.funded(SOL);
    let before: Vec<u64> = players.iter().map(|p| h.lamports(&p.kp.pubkey())).collect();

    // Adversarial admission: forged grant, wallet-bound grant used by another
    // wallet, debit above the signed maximum.
    {
        let p = &players[0];
        let g = h.grant(1, &p.kp.pubkey(), 0, 0, SOL, &Pubkey::default());
        let forged = ed25519_dalek::SigningKey::from_bytes(&[1u8; 32]);
        let ixs = h.join_ixs(&g, &forged);
        h.tx(&ixs, &p.kp, &[])
            .expect_err(E::InvalidGrant, "grant by a non-admission key");
        let thief = h.funded(SOL);
        h.set_allowed(&thief.pubkey(), 1)
            .expect("thief is allowlisted: only the grant binding can stop it");
        let ixs = h.join_ixs(&g, &h.admission.clone());
        let mut ix = ixs[1].clone();
        ix.accounts[0].pubkey = thief.pubkey();
        ix.accounts[4].pubkey = entry_pda(&round_pda(1), &thief.pubkey());
        ix.accounts[12].pubkey = allow_pda(&thief.pubkey());
        h.tx(&[ixs[0].clone(), ix], &thief, &[])
            .expect_err(E::InvalidGrant, "grant bound to another wallet");
        let g = h.grant(1, &players[2].kp.pubkey(), 2, 3, ENTRY, &Pubkey::default());
        let ixs = h.join_ixs(&g, &h.admission.clone());
        let w = players[2].kp.insecure_clone();
        h.tx(&ixs, &w, &[])
            .expect_err(E::MaxDebitExceeded, "debit above the signed max_debit");
    }

    for p in &players {
        let session = if p.seat == 1 {
            session_b.pubkey()
        } else {
            Pubkey::default()
        };
        let kp = p.kp.insecure_clone();
        h.join(1, &kp, p.seat, p.extras, &session).expect("join");
    }
    let kp0 = players[0].kp.insecure_clone();
    h.join(1, &kp0, 4, 0, &Pubkey::default())
        .expect_err(E::AlreadyJoined, "one seat per wallet");

    let miner_rent = h.rent(752);
    let floor = h.rent(0);
    for p in &players {
        let e = h.entry(1, &p.kp.pubkey());
        assert_eq!(e.deposit.get(), ENTRY);
        assert_eq!(
            e.cap.get(),
            p.extras as u64 * 10_000_000,
            "B = k × 0.01 SOL"
        );
        if p.extras > 0 {
            assert_eq!(
                e.setup_cap.get(),
                miner_rent + 10_000 + floor,
                "setup = miner rent + checkpoint fee + authority floor"
            );
            assert_eq!(
                h.lamports(&auth_pda(&p.kp.pubkey())),
                e.cap.get() + e.setup_cap.get(),
                "mining reserve held apart from market escrow"
            );
            assert_eq!(
                e.unit.get(),
                e.cap.get() / (2 + p.extras as u64),
                "unit = floor(B / (2 + k))"
            );
        }
    }
    let r = h.round(1);
    assert_eq!(
        h.lamports(&vault_pda(&round_pda(1))),
        h.rent(Vault::LEN) + 4 * ENTRY,
        "vault = rent + entries only"
    );
    assert_eq!(r.m.funded.get(), 0b1111);

    // ---------------------------------------------------------------- seal + pair
    h.seal_lobby(1)
        .expect_err(E::WrongPhase, "seal before offer deadline with open seats");
    h.warp(40, 16);
    h.seal_lobby(1).expect("seal_lobby");
    assert_eq!(h.round(1).status, status::PREPARING);
    let kp_late = h.funded(SOL);
    h.join(1, &kp_late, 7, 0, &Pubkey::default())
        .expect_err(E::WrongPhase, "no joins after sealing");

    h.request_pair(1).expect("request_pair (real VRF CPI)");
    h.request_pair(1)
        .expect_err(E::VrfAlreadyRequested, "pair requested once");
    let randomness = [0x42u8; 32];
    assert!(
        !h.consume_pair(1, Pubkey::new_unique(), randomness).ok(),
        "callback from a non-VRF signer"
    );
    h.consume_pair(1, vrf_identity(), randomness)
        .expect("consume_pair");
    let r = h.round(1);
    let ids: Vec<u16> = h.rules.assets().iter().map(|a| a.asset_id).collect();
    let (ax, ay) =
        select_ordered_pair::<HostSha>(&round_pda(1).to_bytes(), &randomness, &ids).unwrap();
    assert_eq!(
        (r.asset_x.get(), r.asset_y.get()),
        (ax, ay),
        "on-chain pair == host reference"
    );
    h.consume_pair(1, vrf_identity(), [1; 32])
        .expect("duplicate callback is a no-op");
    assert_eq!(
        h.round(1).asset_x.get(),
        ax,
        "duplicate callback cannot redraw"
    );

    // ---------------------------------------------------------------- shots
    h.schedule(1)
        .expect_err(E::NotReady, "schedule before every shot record exists");
    for p in &players {
        h.init_shot(1, &p.kp.pubkey()).expect("init_shot");
    }
    h.schedule(1).expect("schedule_round");
    let r = h.round(1);
    let (t0, t_lock, t_end) = (r.t0.get(), r.t_lock.get(), r.t_end.get());
    assert_eq!(
        (t_lock - t0, t_end - t_lock),
        (12, 6),
        "12 s picks + 6 s locked"
    );

    for p in &players {
        h.delegate_shot(1, &p.kp.pubkey())
            .expect("delegate_shot (real delegation program)");
        assert_eq!(h.owner(&shot_pda(&round_pda(1), &p.kp.pubkey())), Some(DLP));
    }
    let ready: Vec<(u8, Pubkey)> = players.iter().map(|p| (p.seat, p.kp.pubkey())).collect();
    h.mark_ready(1, &ready[..2]).expect("mark_ready (partial)");
    assert!(!h.round(1).has(rflag::READY));
    h.mark_ready(1, &ready[2..]).expect("mark_ready (rest)");
    assert!(
        h.round(1).has(rflag::READY),
        "READY only when every funded record is verified delegated"
    );

    // ---------------------------------------------------------------- PER (emulated lane)
    for p in &players {
        h.per_enter(1, &p.kp.pubkey());
    }
    let (wa, wb) = (players[0].kp.pubkey(), players[1].kp.pubkey());
    let ix = h.replace_selection_ix(1, &wa, &wa, 1, [10, 20], [NO; 3]);
    let kpa = players[0].kp.insecure_clone();
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::WrongPhase, "picks before t0");

    h.set_clock(h.clock().slot + 20, t0);
    let (fx, fy) = (h.feed_of(ax), h.feed_of(ay));
    let feeds = |a: i64, b: i64| [(fx, a), (fy, b)];
    let (ox, oy) = (47_000 * 100_000_000i64, 2_500 * 100_000_000i64);
    let f = feeds(ox, oy);
    h.submit_snapshot(1, 0, t0 - 1, f)
        .expect_err(E::WrongTimestamp, "open proof at the wrong timestamp");
    let wrong = [(fy, oy), (fx, ox)];
    h.submit_snapshot(1, 0, t0, wrong)
        .expect_err(E::WrongFeed, "feeds in the wrong order");
    h.submit_snapshot(1, 0, t0, f)
        .expect("open snapshot (real Pyth verifier)");
    h.submit_snapshot(1, 0, t0, f)
        .expect_err(E::AlreadySettled, "first valid proof is final");

    for p in &players {
        if p.market[0] == NO {
            continue;
        }
        let w = p.kp.pubkey();
        let (signer, kp) = if p.seat == 1 {
            (session_b.pubkey(), session_b.insecure_clone())
        } else {
            (w, p.kp.insecure_clone())
        };
        let ix = h.replace_selection_ix(1, &w, &signer, 1, p.market, p.extra_cells);
        h.tx(&[ix], &kp, &[]).expect("replace_selection");
    }
    // Adversarial PER writes.
    let evil = h.funded(SOL);
    let ix = h.replace_selection_ix(1, &wa, &evil.pubkey(), 2, [11, 21], [NO; 3]);
    h.tx(&[ix], &evil, &[])
        .expect_err(E::SessionInvalid, "stranger cannot write picks");
    let ix = h.replace_selection_ix(1, &wa, &wa, 1, [11, 21], [NO; 3]);
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::RevisionConflict, "stale revision");
    let ix = h.replace_selection_ix(1, &wa, &wa, 2, [11, 21], [5, NO, NO]);
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::InvalidSelection, "extras beyond the purchased package");
    let ix = h.replace_selection_ix(1, &wa, &wa, 2, [11, 11], [NO; 3]);
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::DuplicateCell, "duplicate cells");
    let ix = h.replace_selection_ix(1, &wb, &wa, 2, [3, 17], [NO; 3]);
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::SessionInvalid, "another wallet's key");
    // Final revision for A (owner) within the window.
    let ix = h.replace_selection_ix(1, &wa, &wa, 2, [10, 21], [NO; 3]);
    h.tx(&[ix], &kpa, &[]).expect("revision 2");
    players[0].market = [10, 21];

    h.set_clock(h.clock().slot + 30, t_lock);
    let ix = h.replace_selection_ix(1, &wa, &wa, 3, [30, 31], [NO; 3]);
    h.tx(&[ix], &kpa, &[])
        .expect_err(E::PicksLocked, "picks locked at t_lock");

    h.set_clock(h.clock().slot + 15, t_end - 1);
    h.seal_and_return(1, &wa)
        .expect_err(E::RevealTooEarly, "no reveal before t_end");
    h.set_clock(h.clock().slot + 3, t_end);
    for p in &players {
        h.seal_and_return(1, &p.kp.pubkey())
            .expect("seal_and_return_shot (magic stub)");
    }

    // ---------------------------------------------------------------- settle
    let (cx, cy) = (47_100 * 100_000_000i64, 2_490 * 100_000_000i64);
    h.submit_snapshot(1, 1, t_end, feeds(cx, cy))
        .expect("close snapshot");
    let r = h.round(1);
    assert_eq!(r.status, status::SETTLING);
    let step = |id| h.rules.asset(id).unwrap().cell_step_ppb;
    let x = orbshot_spec::math::coordinate(ox, cx, step(ax)).unwrap();
    let y = orbshot_spec::math::coordinate(oy, cy, step(ay)).unwrap();
    assert_eq!((r.x.get(), r.y.get()), (x, y), "orb == host reference");

    h.finalize(1)
        .expect_err(E::MissingReveal, "finalize before every seat is scored");
    for p in &players {
        h.register_reveal(1, &p.kp.pubkey())
            .expect("register_reveal");
    }
    h.register_reveal(1, &wa)
        .expect_err(E::AlreadySettled, "reveal once");
    for p in players.iter().rev() {
        h.score(1, &p.kp.pubkey()).expect("score_entry (any order)");
    }
    h.finalize(1).expect("finalize_round");
    let r = h.round(1);
    assert_eq!(r.status, status::FINALIZED);

    // Host reference for the winner set.
    let mut best = u64::MAX;
    let mut winners = 0u32;
    let mut valid = 0u32;
    for p in &players {
        let m: Vec<u8> = p.market.iter().copied().filter(|&c| c != NO).collect();
        if m.is_empty() {
            continue;
        }
        valid |= 1 << p.seat;
        let s = entry_score(&m, x, y).unwrap();
        if s < best {
            best = s;
            winners = 1 << p.seat;
        } else if s == best {
            winners |= 1 << p.seat;
        }
    }
    assert_eq!(
        (r.m.valid.get(), r.m.winner.get(), r.best_score.get()),
        (valid, winners, best),
        "winner set == host reference"
    );

    // ---------------------------------------------------------------- market claims
    for p in &players {
        h.claim_for(1, &p.kp.pubkey()).expect("claim_for");
        let want = finalized_entitlement(p.seat, 0b1111, ENTRY, valid, winners).unwrap();
        assert_eq!(h.entry(1, &p.kp.pubkey()).market_paid.get(), want);
    }
    h.claim_for(1, &wa)
        .expect_err(E::AlreadySettled, "claim once");
    assert_eq!(
        h.lamports(&vault_pda(&round_pda(1))),
        h.rent(Vault::LEN),
        "vault holds only rent after market claims"
    );
    h.publish_result(1)
        .expect_err(E::OutstandingLiability, "result waits for mining");

    // ---------------------------------------------------------------- mapping
    // Test VRF oracle: pick an output whose map hits B's and C's cells and shares a tile.
    let (pb, pc) = (all_cells(&players[1]), all_cells(&players[2]));
    let mut out = [0u8; 32];
    let mut seed = 0u64;
    let m = loop {
        out[..8].copy_from_slice(&seed.to_le_bytes());
        if let Some(m) = host_map(&h, 1, k, &out) {
            let (mb, mc) = (map::mask(&m, &pb), map::mask(&m, &pc));
            if mb.count_ones() >= 2 && mc.count_ones() >= 2 && mb & mc != 0 {
                break m;
            }
        }
        seed += 1;
    };
    let wd = players[3].kp.pubkey();
    h.deploy(1, &wb, k)
        .expect_err(E::NotMapped, "no deploy before the map");
    h.request_mapping(1)
        .expect("request_mapping (real VRF CPI)");
    h.consume_mapping(1, vrf_identity(), out)
        .expect("consume_mapping");
    assert_eq!(
        &h.round(1).map,
        &m,
        "on-chain SBF map == host reference map"
    );

    // ---------------------------------------------------------------- ORE deploy
    h.deploy(1, &wd, k)
        .expect_err(E::NotDeployable, "seat without a valid shot cannot deploy");
    h.release_unused(1, &wb)
        .expect_err(E::NotDeployable, "a deployable seat cannot be skipped");
    let wd_before = h.lamports(&wd);
    let d_res = h.lamports(&auth_pda(&wd));
    h.release_unused(1, &wd)
        .expect("release_unused(NO_VALID_SHOT)");
    let ed = h.entry(1, &wd);
    assert_eq!(
        (ed.mining_state, ed.skip_reason),
        (mstate::SKIPPED, skip::NO_VALID_SHOT)
    );
    assert_eq!(
        h.lamports(&wd) - wd_before,
        d_res,
        "skip returns the whole reserve, setup and floor"
    );
    assert_eq!(h.lamports(&auth_pda(&wd)), 0);

    for p in &players[1..3] {
        let w = p.kp.pubkey();
        let wb0 = h.lamports(&w);
        let o = h.deploy(1, &w, k);
        o.expect("deploy_ore (official ORE CPI)");
        let e = h.entry(1, &w);
        let mask = map::mask(&m, &all_cells(p));
        assert_eq!(
            e.requested_mask.get(),
            mask,
            "requested = mapped final cells"
        );
        assert_eq!(e.executed_mask.get(), mask, "executed = requested");
        assert_eq!(
            e.deployed.get(),
            e.unit.get() * mask.count_ones() as u64,
            "D = unit × mapped tiles"
        );
        assert_eq!(
            e.setup_actual.get(),
            miner_rent + 10_000,
            "actual setup = miner rent + checkpoint fee"
        );
        assert!(
            orbshot_spec::ledger::reserve_identity(
                e.cap.get(),
                e.setup_cap.get() - e.floor.get(),
                e.released.get(),
                e.deployed.get(),
                e.setup_actual.get()
            ),
            "B + setup = unused + D + S"
        );
        assert_eq!(
            h.lamports(&w) - wb0,
            e.released.get(),
            "unused principal returned in the same instruction"
        );
        assert_eq!(
            h.lamports(&auth_pda(&w)),
            e.floor.get(),
            "authority keeps only its rent floor"
        );
        let msol: u64 = (0..25)
            .map(|i| u64_at(&h.data(&miner_of(&auth_pda(&w))), 64 + 8 * i))
            .sum();
        assert_eq!(
            msol,
            e.deployed.get(),
            "entry ledger == official ORE position"
        );
    }
    h.deploy(1, &wb, k)
        .expect_err(E::NotDeployable, "deploy once");
    h.publish_result(1).expect_err(
        E::OutstandingLiability,
        "result waits for the official outcome and payments",
    );

    // ---------------------------------------------------------------- official resolution
    h.record_outcome(1, k).expect_err(
        E::OutcomeUnverified,
        "outcome not before the official round ends",
    );
    h.checkpoint(1, &wb, k).expect_err(
        E::CheckpointPending,
        "no checkpoint while the round is live",
    );
    let shared = (0..25u64)
        .find(|i| map::mask(&m, &pb) & map::mask(&m, &pc) & (1 << i) != 0)
        .unwrap();
    let cands = [
        miner_of(&auth_pda(&wb)),
        miner_of(&auth_pda(&players[2].kp.pubkey())),
    ];
    h.ore_finish_round(k, shared, &cands);
    h.record_outcome(1, k).expect("record_ore_outcome");
    assert_eq!(
        h.round(1).winning_square as u64,
        shared,
        "winning square = official rng % 25"
    );

    // A new round cannot be created yet: the arena waits for this result.
    h.create_round(2)
        .expect_err(E::WrongPhase, "no replay before the result");

    for p in &players[1..3] {
        let w = p.kp.pubkey();
        h.settle_sol(1, &w)
            .expect_err(E::WrongPhase, "SOL sweep requires the official checkpoint");
        h.checkpoint(1, &w, k)
            .expect("checkpoint (official ORE CPI)");
        let w0 = h.lamports(&w);
        h.settle_sol(1, &w).expect("settle_mining_sol");
        let e = h.entry(1, &w);
        assert_eq!(
            h.lamports(&w) - w0,
            e.sol_paid.get(),
            "all authority SOL to the wallet"
        );
        assert_eq!(h.lamports(&auth_pda(&w)), 0);
        assert!(e.sol_paid.get() >= e.floor.get(), "floor returned");
        h.claim_ore(1, &w).expect("claim_ore");
        let e = h.entry(1, &w);
        assert_eq!(e.mining_state, mstate::SETTLED);
        if e.ore_paid.get() > 0 {
            let d = h.data(&ata(&w, &MINT));
            assert_eq!(
                u64_at(&d, 64),
                e.ore_paid.get(),
                "ORE delivered to the wallet's ATA"
            );
        }
        assert!(
            !h.exists(&ata(&auth_pda(&w), &MINT)),
            "authority token account closed"
        );
    }
    // The shared tile won: both mining seats must have received SOL beyond the floor.
    for p in &players[1..3] {
        let e = h.entry(1, &p.kp.pubkey());
        assert!(
            e.sol_paid.get() > e.floor.get(),
            "winning-tile miner received official SOL rewards"
        );
    }

    // ---------------------------------------------------------------- completion + replay
    h.publish_result(1).expect("publish_result");
    let a = h.arena();
    assert_eq!(
        (a.has_active, a.last_kind, a.last_result_round.get()),
        (0, RESULT_NORMAL, 1)
    );
    h.publish_result(1)
        .expect_err(E::AlreadySettled, "result published once");

    let wallets: Vec<Pubkey> = players.iter().map(|p| p.kp.pubkey()).collect();
    let ledgers: Vec<(u64, u64, u64, u64, u64)> = wallets
        .iter()
        .map(|w| {
            let e = h.entry(1, w);
            (
                e.market_paid.get(),
                e.released.get() + e.sol_paid.get(),
                e.cap.get(),
                e.setup_cap.get(),
                e.floor.get(),
            )
        })
        .collect();
    h.close_all(1, &wallets);

    // Wallet conservation (PRD §4.2): net wallet SOL = market paid + mining
    // paid − entry − B − setup_cap − fees − rent funded + rent returned.
    // Entry rent is returned at close. Rent that stays with the wallet's own
    // records: the ORE miner (rent + checkpoint fee, reused next round) and
    // the WalletMiner record. Fees: the join tx pays two signatures (tx +
    // grant precompile); each pick revision signed by the wallet pays one.
    let wm_rent = h.rent(WalletMiner::LEN);
    let ore_setup = miner_rent + 10_000;
    for (i, p) in players.iter().enumerate() {
        let w = p.kp.pubkey();
        let (market, mining_back, cap, setup_cap, floor) = ledgers[i];
        let net = h.lamports(&w) as i128 - before[i] as i128;
        let deployed_setup = if p.seat == 1 || p.seat == 2 {
            ore_setup
        } else {
            0
        };
        let mut expect =
            market as i128 + mining_back as i128 - ENTRY as i128 - cap as i128 - setup_cap as i128;
        if p.extras > 0 {
            expect -= wm_rent as i128;
        }
        let _ = (floor, deployed_setup);
        // Signatures each wallet paid for, failed attempts included:
        // A: forged-grant join, join, duplicate join (2 each) + 8 pick txs;
        // B: join (picks signed by its session key); C: over-debit join,
        // join, one pick; D: join.
        let fees = [14, 2, 5, 2][i] as i128 * 5_000;
        assert_eq!(
            net,
            expect - fees,
            "wallet {i}: lamport conservation exact to the fee"
        );
        assert!(!h.exists(&entry_pda(&round_pda(1), &w)), "entry closed");
    }

    // Replay: the next round needs a newer official ORE round.
    h.create_round(2)
        .expect_err(E::OreWindowUnsafe, "an ORE round is never bound twice");
    let k2 = start_ore_round(&mut h);
    assert!(k2 > k);
    h.create_round(2)
        .expect("replay after the published result");
    assert_eq!(h.round(2).official_round.get(), k2);
    // Reuse: B's ORE miner already exists (deployed and checkpointed in round 1)
    // and its authority kept the floor, so no first-time setup is charged again.
    let kpb = players[1].kp.insecure_clone();
    assert!(
        h.exists(&miner_of(&auth_pda(&kpb.pubkey()))),
        "miner persists for reuse"
    );
    h.join(2, &kpb, 0, 1, &Pubkey::default())
        .expect("join round 2 with mining");
    let e2 = h.entry(2, &kpb.pubkey());
    // The authority floor is a refundable deposit (swept back by settle_mining_sol,
    // as the round-1 conservation check above proves); miner rent is never charged twice.
    assert_eq!(e2.floor.get(), h.rent(0), "refundable floor re-reserved");
    assert!(
        e2.setup_cap.get() <= h.rent(0) + 10_000,
        "no miner rent on reuse, got {}",
        e2.setup_cap.get()
    );
    assert!(
        e2.setup_cap.get() < h.rent(752),
        "first-time miner rent not charged again"
    );
    h.write_cu_report("cu-e2e");
    h.write_transcript(
        "transcript-e2e",
        serde_json::json!({
            "round_id": 1,
            "official_rounds": [k, k2],
            "wallets": players.iter().map(|p| p.kp.pubkey().to_string()).collect::<Vec<_>>(),
            "session": session_b.pubkey().to_string(),
        }),
    );
}

#[test]
fn cancellation_refunds_everything() {
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);
    h.create_round(1).expect("create_round");
    let a = h.funded(10 * SOL);
    let b = h.funded(10 * SOL);
    let (a0, b0) = (h.lamports(&a.pubkey()), h.lamports(&b.pubkey()));
    h.join(1, &a, 0, 0, &Pubkey::default()).expect("join a");
    h.join(1, &b, 4, 3, &Pubkey::default())
        .expect("join b (mining)");
    h.warp(40, 16);
    // Two funded wallets meet the beta minimum; preparation then never
    // completes, so the round cancels before any deployment.
    h.seal_lobby(1).expect("seal (two players)");
    assert_eq!(h.round(1).status, status::PREPARING);
    h.warp(200, 61);
    h.cancel_timeout(1).expect("preparation timeout → cancel");
    let r = h.round(1);
    assert_eq!(r.status, status::CANCELLED);
    assert_eq!(r.cancel_reason as u32 + 6000, E::PrepExpired as u32);
    for w in [a.pubkey(), b.pubkey()] {
        h.claim_for(1, &w).expect("refund");
    }
    h.publish_result(1)
        .expect_err(E::OutstandingLiability, "mining reserve outstanding");
    h.release_unused(1, &b.pubkey())
        .expect("release (MARKET_CANCELLED)");
    assert_eq!(h.entry(1, &b.pubkey()).skip_reason, skip::MARKET_CANCELLED);
    h.publish_result(1)
        .expect("cancelled result needs no ORE outcome");
    assert_eq!(h.arena().last_kind, RESULT_CANCELLED);
    h.close_all(1, &[a.pubkey(), b.pubkey()]);
    // Each wallet lost only its join fee (tx + grant precompile signature);
    // B's WalletMiner record persists for its later rounds.
    assert_eq!(
        a0 - h.lamports(&a.pubkey()),
        2 * 5_000,
        "market-only wallet: fees only"
    );
    let wm_rent = h.rent(WalletMiner::LEN);
    assert_eq!(
        b0 - h.lamports(&b.pubkey()),
        2 * 5_000 + wm_rent,
        "mining wallet: fees + its persistent WalletMiner record"
    );
    let _ = k;
}

#[test]
fn admission_rejects_unsafe_ore_windows() {
    let mut h = H::new();
    h.init_config();
    h.ore_fresh_round();
    h.create_round(1)
        .expect_err(E::OreWindowUnsafe, "u64::MAX end slot has no countdown");
    start_ore_round(&mut h);
    let (_, _, end) = h.board();
    let c = h.clock();
    h.set_clock(end - 100, c.unix_timestamp);
    h.create_round(1).expect_err(
        E::OreWindowUnsafe,
        "too few slots left in the official round",
    );
}

#[test]
fn governance_and_pauses() {
    let mut h = H::new();
    h.init_config();
    // Re-initialization and non-admin calls fail.
    let stranger = h.funded(SOL);
    let ix = h.ix(
        orbshot_core::tag::SET_PAUSE,
        &[1],
        vec![
            solana_instruction::AccountMeta::new(stranger.pubkey(), true),
            solana_instruction::AccountMeta::new(config_pda(), false),
        ],
    );
    h.tx(&[ix], &stranger, &[])
        .expect_err(E::Unauthorized, "pause by a stranger");
    h.admin_ix(orbshot_core::tag::SET_PAUSE, &[1])
        .expect("pause admissions");
    start_ore_round(&mut h);
    h.create_round(1).expect_err(E::Paused, "admissions paused");
    h.admin_ix(orbshot_core::tag::SET_PAUSE, &[0])
        .expect("unpause");
    // ORE upgrade detection: a pin that does not match the deployed program
    // refuses mining admission.
    let bad = (h.ore_slot + 1).to_le_bytes();
    h.admin_ix(orbshot_core::tag::SET_ORE_PIN, &bad)
        .expect("re-pin");
    h.create_round(1)
        .expect_err(E::ProviderChanged, "ORE program changed since approval");
    let good = h.ore_slot.to_le_bytes();
    h.admin_ix(orbshot_core::tag::SET_ORE_PIN, &good)
        .expect("restore pin");
    h.create_round(1).expect("create after restore");
    // Two-step admin transfer.
    let next = h.funded(SOL);
    h.admin_ix(orbshot_core::tag::PROPOSE_ADMIN, next.pubkey().as_ref())
        .expect("propose");
    let ix = h.ix(
        orbshot_core::tag::ACCEPT_ADMIN,
        &[],
        vec![
            solana_instruction::AccountMeta::new(next.pubkey(), true),
            solana_instruction::AccountMeta::new(config_pda(), false),
        ],
    );
    h.tx(&[ix], &next, &[]).expect("accept");
    h.admin_ix(orbshot_core::tag::SET_PAUSE, &[1])
        .expect_err(E::Unauthorized, "old admin revoked");
}

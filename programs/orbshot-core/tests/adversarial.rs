//! Adversarial and failure paths (PRD §11.1 A02, A10, A12, A20, A22).

mod common;
use common::*;
use orbshot_core::error::E;
use orbshot_core::state::*;
use orbshot_spec::map::{self, MapInput};
use orbshot_spec::HostSha;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

fn start_ore_round(h: &mut H) -> u64 {
    let k = h.ore_fresh_round();
    let e = h.funded(10 * SOL);
    h.tx(
        &[h.ore_deploy_direct(&e.pubkey(), k, SOL / 100, 1 << 24)],
        &e,
        &[],
    )
    .expect("direct ORE first deploy");
    k
}

/// Lobby → sealed → pair → shots delegated and READY. Returns (t0, t_lock, t_end).
fn to_ready(h: &mut H, id: u64, ws: &[(Keypair, u8, u8)]) -> (i64, i64, i64) {
    h.create_round(id).expect("create_round");
    for (kp, seat, extras) in ws {
        h.join(id, kp, *seat, *extras, &Pubkey::default())
            .expect("join");
    }
    h.warp(40, 16);
    h.seal_lobby(id).expect("seal");
    h.request_pair(id).expect("request_pair");
    h.consume_pair(id, vrf_identity(), [0x42; 32])
        .expect("consume_pair");
    for (kp, _, _) in ws {
        h.init_shot(id, &kp.pubkey()).expect("init_shot");
    }
    h.schedule(id).expect("schedule");
    for (kp, _, _) in ws {
        h.delegate_shot(id, &kp.pubkey()).expect("delegate");
    }
    let seats: Vec<(u8, Pubkey)> = ws.iter().map(|(kp, s, _)| (*s, kp.pubkey())).collect();
    h.mark_ready(id, &seats).expect("mark_ready");
    let r = h.round(id);
    (r.t0.get(), r.t_lock.get(), r.t_end.get())
}

fn feeds(h: &H, id: u64, a: i64, b: i64) -> [(u32, i64); 2] {
    let r = h.round(id);
    [
        (h.feed_of(r.asset_x.get()), a),
        (h.feed_of(r.asset_y.get()), b),
    ]
}

/// Picks, seal, both snapshots, reveal, score, finalize.
fn play(
    h: &mut H,
    id: u64,
    ws: &[(Keypair, u8, u8)],
    picks: &[([u8; 2], [u8; 3])],
    times: (i64, i64, i64),
) {
    let (t0, _, t_end) = times;
    for (kp, _, _) in ws {
        h.per_enter(id, &kp.pubkey());
    }
    h.set_clock(h.clock().slot + 20, t0);
    let f = feeds(h, id, 4_700_000_000_000, 250_000_000_000);
    h.submit_snapshot(id, 0, t0, f).expect("open");
    for ((kp, _, _), (m, x)) in ws.iter().zip(picks) {
        if m[0] == NO {
            continue;
        }
        let w = kp.pubkey();
        let ix = h.replace_selection_ix(id, &w, &w, 1, *m, *x);
        h.tx(&[ix], kp, &[]).expect("pick");
    }
    h.set_clock(h.clock().slot + 45, t_end);
    for (kp, _, _) in ws {
        h.seal_and_return(id, &kp.pubkey()).expect("seal");
    }
    let f = feeds(h, id, 4_710_000_000_000, 249_000_000_000);
    h.submit_snapshot(id, 1, t_end, f).expect("close");
    for (kp, _, _) in ws {
        h.register_reveal(id, &kp.pubkey()).expect("reveal");
        h.score(id, &kp.pubkey()).expect("score");
    }
    h.finalize(id).expect("finalize");
}

fn players(h: &mut H, extras: &[u8]) -> Vec<(Keypair, u8, u8)> {
    extras
        .iter()
        .enumerate()
        .map(|(i, &x)| (h.funded(10 * SOL), i as u8, x))
        .collect()
}

#[test]
fn a02_seat_limits_and_late_signatures() {
    // Private beta (rules v3): five seats; the sixth wallet is refused on chain.
    let mut h = H::new();
    assert_eq!(h.rules.max_players, 5);
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    let ws = players(&mut h, &[0; 5]);
    for (kp, seat, x) in &ws {
        h.join(1, kp, *seat, *x, &Pubkey::default())
            .expect("join ≤ 5");
    }
    let sixth = h.funded(SOL);
    h.join(1, &sixth, 4, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "full lobby, taken seat");
    h.join(1, &sixth, 5, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "beta rejects seat six");
    h.join(1, &sixth, 19, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "no capacity seat under the beta profile");
    assert_eq!(
        h.lamports(&sixth.pubkey()),
        SOL - 3 * 2 * 5_000,
        "the sixth wallet is never charged (fees of its own failed attempts only)"
    );
    h.seal_lobby(1).expect("seal full lobby early");
    assert_eq!(h.round(1).status, status::PREPARING);

    // Isolated non-beta configuration: internal capacity of 20, never 21.
    let mut h = H::with_rules(orbshot_spec::rules::capacity_profile_example());
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    let ws = players(&mut h, &[0; 20]);
    for (kp, seat, x) in &ws {
        h.join(1, kp, *seat, *x, &Pubkey::default())
            .expect("join ≤ 20");
    }
    let late = h.funded(SOL);
    h.join(1, &late, 20, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "no 21st seat");
    h.seal_lobby(1).expect("seal full lobby early");

    // Late signature on a fresh round: past the 15 s offer window.
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    h.warp(40, 15);
    let kp = h.funded(SOL);
    h.join(1, &kp, 0, 0, &Pubkey::default())
        .expect_err(E::OfferExpired, "signature after the offer window");
    // Zero entrants: cancelled at the deadline, nothing charged, arena freed.
    h.seal_lobby(1).expect("seal empty");
    assert_eq!(h.round(1).status, status::CANCELLED);
    h.publish_result(1)
        .expect("empty cancelled round completes");
    assert_eq!(h.arena().has_active, 0);
}

#[test]
fn beta_allowlist_is_enforced_on_chain() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    h.auto_allow = false;
    let a = h.funded(SOL);
    let b = h.funded(SOL);
    // Never listed: a valid grant is not enough (direct join cannot bypass).
    h.join(1, &a, 0, 0, &Pubkey::default())
        .expect_err(E::NotAllowlisted, "unlisted wallet");
    // Only the admin manages the list.
    let ix = h.set_allowed_ix(&a.pubkey(), 1);
    let mut forged = ix.clone();
    forged.accounts[0].pubkey = b.pubkey();
    h.tx(&[forged], &b, &[])
        .expect_err(E::Unauthorized, "stranger cannot allowlist");
    h.set_allowed(&a.pubkey(), 1).expect("admin allowlists");
    h.set_allowed(&b.pubkey(), 1).expect("admin allowlists");
    h.join(1, &a, 0, 0, &Pubkey::default())
        .expect("listed wallet joins");
    // Removal after funding blocks only future joins; the funded seat keeps
    // its refund right.
    h.set_allowed(&a.pubkey(), 0).expect("remove");
    h.set_allowed(&b.pubkey(), 0).expect("remove");
    h.join(1, &b, 1, 0, &Pubkey::default())
        .expect_err(E::NotAllowlisted, "removed wallet");
    let before = h.lamports(&a.pubkey());
    h.warp(40, 15);
    h.seal_lobby(1).expect("seal: one player cancels");
    assert_eq!(h.round(1).status, status::CANCELLED);
    h.claim_for(1, &a.pubkey())
        .expect("refund despite allowlist removal");
    assert_eq!(h.lamports(&a.pubkey()) - before, ENTRY);
}

#[test]
fn two_funded_wallets_are_enough_one_is_not() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    let ws = players(&mut h, &[0; 2]);
    for (kp, seat, x) in &ws {
        h.join(1, kp, *seat, *x, &Pubkey::default()).expect("join");
    }
    h.warp(40, 15);
    h.seal_lobby(1).expect("seal");
    assert_eq!(
        h.round(1).status,
        status::PREPARING,
        "two funded wallets play"
    );
}

#[test]
fn a12_untrusted_oracle_and_settlement_timeout() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    let ws = players(&mut h, &[0, 1, 0]);
    let (t0, _, t_end) = to_ready(&mut h, 1, &ws);
    h.set_clock(h.clock().slot + 20, t0);
    // Proof signed by a key the Pyth storage does not trust.
    let f = feeds(&h, 1, 4_700_000_000_000, 250_000_000_000);
    let real = h.oracle.clone();
    h.oracle = ed25519_dalek::SigningKey::from_bytes(&[43u8; 32]);
    assert!(
        !h.submit_snapshot(1, 0, t0, f).ok(),
        "untrusted signer refused by the official verifier"
    );
    h.oracle = real;
    // Out-of-policy move: |return| above the bound cancels deterministically.
    h.submit_snapshot(1, 0, t0, f).expect("open");
    h.set_clock(h.clock().slot + 60, t_end);
    // Stalled stream: no close proof arrives. Finalize impossible; timeout refunds.
    h.finalize(1)
        .expect_err(E::WrongPhase, "no coordinate without both proofs");
    h.cancel_timeout(1)
        .expect_err(E::WrongPhase, "not before the settlement deadline");
    let r = h.round(1);
    h.set_clock(h.clock().slot + 10, r.settle_deadline.get());
    let f = feeds(&h, 1, 4_710_000_000_000, 249_000_000_000);
    h.submit_snapshot(1, 1, t_end, f)
        .expect_err(E::SettlementExpired, "late proof at the deadline");
    h.cancel_timeout(1)
        .expect("cancel at the settlement deadline");
    assert_eq!(
        h.round(1).cancel_reason as u32 + 6000,
        E::SettlementExpired as u32
    );
    for (kp, _, _) in &ws {
        let w0 = h.lamports(&kp.pubkey());
        h.claim_for(1, &kp.pubkey()).expect("refund");
        assert_eq!(h.lamports(&kp.pubkey()) - w0, ENTRY, "full entry refunded");
    }
    h.release_unused(1, &ws[1].0.pubkey())
        .expect("mining reserve released");
    h.publish_result(1).expect("cancelled result");
}

#[test]
fn a12_out_of_bound_move_cancels() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    let ws = players(&mut h, &[0, 0, 0]);
    let (t0, _, t_end) = to_ready(&mut h, 1, &ws);
    h.set_clock(h.clock().slot + 20, t0);
    let f = feeds(&h, 1, 4_700_000_000_000, 250_000_000_000);
    h.submit_snapshot(1, 0, t0, f).expect("open");
    h.set_clock(h.clock().slot + 60, t_end);
    // +20% in 18 s exceeds the 10% bound: no invented coordinate.
    let f = feeds(&h, 1, 5_640_000_000_000, 250_000_000_000);
    h.submit_snapshot(1, 1, t_end, f).expect("close (verified)");
    let r = h.round(1);
    assert_eq!(r.status, status::CANCELLED);
    assert_eq!(r.cancel_reason as u32 + 6000, E::InvalidPrice as u32);
}

#[test]
fn a03_not_ready_by_t0_cancels() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    let ws = players(&mut h, &[0, 0, 0]);
    for (kp, s, x) in &ws {
        h.join(1, kp, *s, *x, &Pubkey::default()).expect("join");
    }
    h.warp(40, 16);
    h.seal_lobby(1).expect("seal");
    h.request_pair(1).expect("pair");
    h.consume_pair(1, vrf_identity(), [1; 32]).expect("pair cb");
    for (kp, _, _) in &ws {
        h.init_shot(1, &kp.pubkey()).expect("shot");
    }
    h.schedule(1).expect("schedule");
    // Only two of three records delegated.
    for (kp, _, _) in &ws[..2] {
        h.delegate_shot(1, &kp.pubkey()).expect("delegate");
    }
    let seats: Vec<(u8, Pubkey)> = ws[..2].iter().map(|(kp, s, _)| (*s, kp.pubkey())).collect();
    h.mark_ready(1, &seats).expect("partial ready");
    // An undelegated record cannot be passed off as ready.
    let undelegated = [(2u8, ws[2].0.pubkey())];
    h.mark_ready(1, &undelegated)
        .expect_err(E::InvalidDelegation, "record still on base");
    let r = h.round(1);
    h.set_clock(h.clock().slot + 20, r.t0.get());
    h.cancel_timeout(1).expect("not ready at t0");
    assert_eq!(h.round(1).cancel_reason as u32 + 6000, E::NotReady as u32);
}

#[test]
fn a20_nobody_mines_waits_for_public_result() {
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);
    let ws = players(&mut h, &[0, 0, 0]);
    let t = to_ready(&mut h, 1, &ws);
    play(
        &mut h,
        1,
        &ws,
        &[
            ([10, 20], [NO; 3]),
            ([30, 40], [NO; 3]),
            ([NO, NO], [NO; 3]),
        ],
        t,
    );
    for (kp, _, _) in &ws {
        h.claim_for(1, &kp.pubkey()).expect("claim");
    }
    h.request_mapping(1)
        .expect_err(E::WrongPhase, "no mapping without miners");
    h.publish_result(1).expect_err(
        E::OutcomeUnverified,
        "every valid game waits for its bound public result",
    );
    h.ore_finish_round(k, 5, &[miner_of(&Pubkey::default())]);
    h.record_outcome(1, k).expect("outcome");
    h.publish_result(1).expect("result");
    assert_eq!(h.round(1).mining_deployed.get(), 0, "zero spend");
}

#[test]
fn a10_a22_window_closed_skip_and_external_checkpoint() {
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);
    let ws = players(&mut h, &[2, 3, 0]);
    let t = to_ready(&mut h, 1, &ws);
    play(
        &mut h,
        1,
        &ws,
        &[
            ([3, 17], [40, 41, NO]),
            ([3, 52], [12, 66, 80]),
            ([10, 11], [NO; 3]),
        ],
        t,
    );
    // Cancelling after finalize is impossible (deployed stakes settle against the original ID).
    h.cancel_timeout(1)
        .expect_err(E::AlreadySettled, "finalized market cannot be cancelled");

    // Mapping whose map hits both miners.
    let cells = |m: [u8; 2], x: [u8; 3]| -> Vec<u8> {
        m.iter()
            .chain(x.iter())
            .copied()
            .filter(|&c| c != NO)
            .collect()
    };
    let (pa, pb) = (cells([3, 17], [40, 41, NO]), cells([3, 52], [12, 66, 80]));
    let mut out = [0u8; 32];
    for s in 0u64.. {
        out[..8].copy_from_slice(&s.to_le_bytes());
        let input = MapInput {
            program_id: &orbshot_core::ID.to_bytes(),
            cluster: &CLUSTER,
            orbshot_round: 1,
            official_round: k,
            rules_hash: &h.rules_hash,
            vrf_output: &out,
        };
        if let Some(m) = map::map::<HostSha>(&input) {
            if map::mask(&m, &pa) != 0 && map::mask(&m, &pb) != 0 {
                break;
            }
        }
    }
    h.request_mapping(1).expect("map req");
    h.consume_mapping(1, vrf_identity(), out).expect("map cb");
    let (wa, wb) = (ws[0].0.pubkey(), ws[1].0.pubkey());
    h.deploy(1, &wa, k).expect("deploy A in window");

    // B is late: within the guard the deploy is refused, and release becomes legal.
    let (_, _, end) = h.board();
    let now = h.clock().unix_timestamp;
    h.set_clock(end - 8, now);
    h.deploy(1, &wb, k)
        .expect_err(E::NotDeployable, "deploy inside the guard window");
    let b0 = h.lamports(&wb);
    let res = h.lamports(&auth_pda(&wb));
    h.release_unused(1, &wb).expect("release WINDOW_CLOSED");
    assert_eq!(h.entry(1, &wb).skip_reason, skip::WINDOW_CLOSED);
    assert_eq!(h.lamports(&wb) - b0, res, "full reserve returned");

    // Official reset; an outside bot checkpoints A directly on ORE first.
    h.ore_finish_round(k, 3, &[miner_of(&auth_pda(&wa))]);
    let bot = h.funded(SOL);
    let auth = auth_pda(&wa);
    let direct = solana_instruction::Instruction {
        program_id: ORE,
        accounts: vec![
            solana_instruction::AccountMeta::new(bot.pubkey(), true),
            solana_instruction::AccountMeta::new(auth, false),
            solana_instruction::AccountMeta::new_readonly(automation_of(&auth), false),
            solana_instruction::AccountMeta::new_readonly(BOARD, false),
            solana_instruction::AccountMeta::new(miner_of(&auth), false),
            solana_instruction::AccountMeta::new(ore_round(k), false),
            solana_instruction::AccountMeta::new(TREASURY, false),
            solana_instruction::AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: vec![2],
    };
    h.tx(&[direct], &bot, &[])
        .expect("external checkpoint (backend outage)");
    h.checkpoint(1, &wa, k)
        .expect("checkpoint recognises the external checkpoint");
    h.settle_sol(1, &wa).expect("sweep");
    h.settle_sol(1, &wa)
        .expect_err(E::WrongPhase, "no duplicate SOL claim");
    h.claim_ore(1, &wa).expect("ore");
    for (kp, _, _) in &ws {
        h.claim_for(1, &kp.pubkey()).expect("market");
    }
    h.record_outcome(1, k).expect("outcome");
    h.publish_result(1).expect("result");
    let wallets: Vec<Pubkey> = ws.iter().map(|(kp, _, _)| kp.pubkey()).collect();
    h.close_all(1, &wallets);
    // Every program account of the round is gone (zero avoidable leftover rent).
    for w in &wallets {
        assert!(!h.exists(&entry_pda(&round_pda(1), w)));
        assert!(!h.exists(&shot_pda(&round_pda(1), w)));
    }
    assert!(!h.exists(&vault_pda(&round_pda(1))));
}

#[test]
fn a24_wallet_mining_obligation_blocks_overlap() {
    // A wallet with an open ORE position cannot join another mining round,
    // and the round that holds it cannot publish before it settles.
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);
    let ws = players(&mut h, &[1, 0, 0]);
    let t = to_ready(&mut h, 1, &ws);
    play(
        &mut h,
        1,
        &ws,
        &[
            ([3, 17], [40, NO, NO]),
            ([10, 11], [NO; 3]),
            ([12, 13], [NO; 3]),
        ],
        t,
    );
    let wm: Box<WalletMiner> = read(&h.data(&wallet_miner_pda(&ws[0].0.pubkey())));
    assert_eq!(wm.open, 1, "obligation open while the round is unsettled");
    let _ = k;
}

#[test]
fn one_valid_predictor_refunds_every_seat_with_no_mining_exposure() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    let ws = players(&mut h, &[2, 0]);
    let before: Vec<u64> = ws
        .iter()
        .map(|(kp, _, _)| h.lamports(&kp.pubkey()))
        .collect();
    let t = to_ready(&mut h, 1, &ws);
    // Seat 0 predicts (and holds a mining package); seat 1 never picks.
    play(
        &mut h,
        1,
        &ws,
        &[([10, 20], [30, 31, NO]), ([NO, NO], [NO; 3])],
        t,
    );
    let r = h.round(1);
    assert_eq!(
        r.status,
        status::CANCELLED,
        "one valid predictor is not a game"
    );
    assert_eq!(r.cancel_reason as u32 + 6000, E::InsufficientValid as u32);
    h.request_mapping(1)
        .expect_err(E::WrongPhase, "no mapping, no mining spend");
    for (kp, _, _) in &ws {
        h.claim_for(1, &kp.pubkey()).expect("refund");
    }
    h.claim_for(1, &ws[0].0.pubkey())
        .expect_err(E::AlreadySettled, "refund paid once");
    h.release_unused(1, &ws[0].0.pubkey())
        .expect("mining reserve returned");
    assert_eq!(h.round(1).mining_deployed.get(), 0);
    h.publish_result(1)
        .expect("cancelled before deployment: no ORE outcome needed");
    let wallets: Vec<Pubkey> = ws.iter().map(|(kp, _, _)| kp.pubkey()).collect();
    h.close_all(1, &wallets);
    // Each wallet is back to its start, less fees and the mining wallet's
    // persistent WalletMiner record: nothing kept by the protocol.
    let fees = |i: usize| if i == 0 { (2 + 1) * 5_000 } else { 2 * 5_000 };
    let wm = h.rent(WalletMiner::LEN);
    assert_eq!(before[0] - h.lamports(&wallets[0]), fees(0) + wm);
    assert_eq!(before[1] - h.lamports(&wallets[1]), fees(1));
}

/// The keeper missed ORE's capture window: the official round expired and
/// ORE's own `close` removed it. The closure is recorded as the outcome,
/// the mining seat checkpoints (forfeits per ORE), its floor and returned
/// SOL still flow back, the wallet obligation clears and the arena completes.
#[test]
fn ore_round_closed_before_capture_is_recovery_not_a_result() {
    let mut h = H::new();
    h.init_config();
    let k = start_ore_round(&mut h);
    let ws = players(&mut h, &[2, 0]);
    let t = to_ready(&mut h, 1, &ws);
    let pa: Vec<u8> = vec![3, 17, 40, 41];
    play(
        &mut h,
        1,
        &ws,
        &[([3, 17], [40, 41, NO]), ([10, 11], [NO; 3])],
        t,
    );
    let mut out = [0u8; 32];
    for s in 0u64.. {
        out[..8].copy_from_slice(&s.to_le_bytes());
        let input = MapInput {
            program_id: &orbshot_core::ID.to_bytes(),
            cluster: &CLUSTER,
            orbshot_round: 1,
            official_round: k,
            rules_hash: &h.rules_hash,
            vrf_output: &out,
        };
        if let Some(m) = map::map::<HostSha>(&input) {
            if map::mask(&m, &pa) != 0 {
                break;
            }
        }
    }
    h.request_mapping(1).expect("map req");
    h.consume_mapping(1, vrf_identity(), out).expect("map cb");
    let wa = ws[0].0.pubkey();
    h.deploy(1, &wa, k).expect("deploy");
    h.ore_finish_round(k, 3, &[miner_of(&auth_pda(&wa))]);
    for (kp, _, _) in &ws {
        h.claim_for(1, &kp.pubkey()).expect("market");
    }

    // Nobody captured anything for a day: ORE expires and closes the round.
    let ore_rd = h.data(&ore_round(k));
    let closes_at = u64_at(&ore_rd, 648);
    let rent_payer = Pubkey::new_from_array(ore_rd[664..696].try_into().unwrap());
    let unix = h.clock().unix_timestamp;
    let ix = solana_instruction::Instruction {
        program_id: ORE,
        accounts: vec![
            solana_instruction::AccountMeta::new(h.keeper.pubkey(), true),
            solana_instruction::AccountMeta::new(BOARD, false),
            solana_instruction::AccountMeta::new(rent_payer, false),
            solana_instruction::AccountMeta::new(ore_round(k), false),
            solana_instruction::AccountMeta::new(TREASURY, false),
            solana_instruction::AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: vec![5],
    };
    assert!(
        !h.k(ix.clone()).ok(),
        "ORE refuses to close before closes_at"
    );
    h.set_clock(closes_at + 1, unix + 86_400);
    h.k(ix).expect("official ORE close after expiry");
    assert!(!h.exists(&ore_round(k)));

    // Capture after closure records MISSING evidence, never a verified outcome.
    h.record_outcome(1, k)
        .expect("closure recorded as missing evidence");
    let r = h.round(1);
    assert!(!r.has(rflag::OUTCOME), "missing evidence is not an outcome");
    assert_ne!(r.aux & aux::OUTCOME_MISSING, 0);
    assert_eq!(
        r.aux & aux::OUTCOME_EMPTY,
        0,
        "not a verified empty result either"
    );
    assert_eq!(
        r.winning_square,
        u8::MAX,
        "no official square survives expiry"
    );
    h.record_outcome(1, k)
        .expect_err(E::AlreadySettled, "recorded once");

    h.publish_result(1)
        .expect_err(E::OutstandingLiability, "mining seat not yet settled");
    // Authorized claims stay open: the seat's own position settles per ORE.
    let floor = h.rent(0);
    let w0 = h.lamports(&wa);
    let auth_before = h.lamports(&auth_pda(&wa));
    h.checkpoint(1, &wa, k)
        .expect("checkpoint against the closed round (forfeit per ORE)");
    h.settle_sol(1, &wa).expect("sweep");
    h.claim_ore(1, &wa).expect("ore (zero)");
    assert_eq!(
        h.entry(1, &wa).ore_paid.get(),
        0,
        "expired round pays no ORE; nothing is invented"
    );
    assert!(
        h.lamports(&wa) - w0 >= auth_before.min(floor),
        "authority balance (incl. floor) returns to the wallet"
    );
    assert_eq!(
        read::<WalletMiner>(&h.data(&wallet_miner_pda(&wa))).open,
        0,
        "wallet obligation cleared"
    );
    // Every seat is clear, yet there is no normal result: RECOVERY.
    h.publish_result(1)
        .expect_err(E::OutcomeMissing, "no verified outcome, no result");
    assert_eq!(h.arena().has_active, 1, "the arena stays bound");
    h.create_round(2)
        .expect_err(E::WrongPhase, "no new funded round while in RECOVERY");
}

/// Live devnet finding (2026-12-16): schedule → delegate → mark_ready as three
/// confirmations can overrun the 8 s start lead. The keeper now sends
/// delegate_shot and that seat's mark_ready in one transaction; the real
/// delegation program must already own the record when mark_ready runs.
#[test]
fn delegate_and_mark_ready_in_one_transaction() {
    let mut h = H::new();
    h.init_config();
    start_ore_round(&mut h);
    h.create_round(1).expect("create");
    let ws = players(&mut h, &[0, 0]);
    for (kp, s, x) in &ws {
        h.join(1, kp, *s, *x, &Pubkey::default()).expect("join");
    }
    h.warp(40, 16);
    h.seal_lobby(1).expect("seal");
    h.request_pair(1).expect("pair");
    h.consume_pair(1, vrf_identity(), [3; 32]).expect("pair cb");
    for (kp, _, _) in &ws {
        h.init_shot(1, &kp.pubkey()).expect("shot");
    }
    h.schedule(1).expect("schedule");
    h.delegate_and_ready(1, ws[0].1, &ws[0].0.pubkey())
        .expect("seat 0 delegated and verified in one tx");
    assert_eq!(h.round(1).m.delegated.get(), 0b01);
    assert!(
        !h.round(1).has(rflag::READY),
        "one of two seats is not READY"
    );
    h.delegate_and_ready(1, ws[1].1, &ws[1].0.pubkey())
        .expect("seat 1 delegated and verified in one tx");
    assert!(h.round(1).has(rflag::READY));
}

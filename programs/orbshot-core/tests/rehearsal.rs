//! Rules v3 local financial rehearsal (directive §7), one command:
//!
//!   cargo test -p orbshot-core --release --test rehearsal -- --nocapture
//!
//! Real orbshot-core SBF ELF, official ORE (source build 0dcb5c7) plus the
//! mainnet entropy and mint programs, MagicBlock VRF and delegation
//! programs, and the Pyth Lazer verifier, in LiteSVM with a controlled
//! clock. The PER leg is emulated (owner flip), as in every local suite.
//!
//! * 100 consecutive full games in one arena, 25 each at 2/3/4/5 seats,
//!   rotating allowlisted wallets, k ∈ 0..=3, re-edits, no-shot seats;
//! * the deterministic directive fixture k=[3,2,1,0,3];
//! * an isolated capacity-20 (non-beta) game; beta rejects seat six;
//! * a per-wallet ledger (JSONL) where every lamport and ORE token unit is
//!   attributed to a program-recorded amount: unexplained must be zero.
//!
//! Outputs: target/orbshot-core/rehearsal/{ledger.jsonl,summary.json,cu-*.json}.

#![recursion_limit = "256"]

mod common;

use common::*;
use orbshot_core::error::E;
use orbshot_core::state::*;
use orbshot_spec::map::{self, MapInput};
use orbshot_spec::HostSha;
use serde_json::{json, Value};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use std::io::Write;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// One seat's plan: package size and selection (market cells ascending, extras distinct).
#[derive(Clone)]
struct Plan {
    extras: u8,
    market: [u8; 2],
    extra_cells: [u8; 3],
    /// Edit twice (rev 1 then rev 2); the last accepted selection counts.
    reedit: bool,
}

fn token_amount(h: &H, a: &Pubkey) -> u64 {
    let d = h.data(a);
    if d.len() >= 72 {
        u64_at(&d, 64)
    } else {
        0
    }
}

fn start_ore_round(h: &mut H) -> (u64, Pubkey) {
    let k = h.ore_fresh_round();
    let e = h.funded(10 * SOL);
    h.tx(
        &[h.ore_deploy_direct(&e.pubkey(), k, SOL / 100, 1 << 24)],
        &e,
        &[],
    )
    .expect("direct ORE first deploy");
    (k, e.pubkey())
}

fn cells_of(p: &Plan) -> Vec<u8> {
    p.market
        .iter()
        .chain(p.extra_cells.iter())
        .copied()
        .filter(|&c| c != NO)
        .collect()
}

fn random_plan(rng: &mut Rng, no_shot: bool) -> Plan {
    let extras = rng.below(4) as u8;
    if no_shot {
        return Plan {
            extras,
            market: [NO, NO],
            extra_cells: [NO; 3],
            reedit: false,
        };
    }
    let mut picked: Vec<u8> = Vec::new();
    let two = extras > 0 || rng.below(2) == 0; // extras require both market shots
    let want_market = if two { 2 } else { 1 };
    while picked.len() < want_market {
        let c = rng.below(81) as u8;
        if !picked.contains(&c) {
            picked.push(c);
        }
    }
    picked.sort();
    let market = if two {
        [picked[0], picked[1]]
    } else {
        [picked[0], NO]
    };
    let mut ex: Vec<u8> = Vec::new();
    while ex.len() < extras as usize {
        let c = rng.below(81) as u8;
        if !picked.contains(&c) && !ex.contains(&c) {
            ex.push(c);
        }
    }
    ex.sort(); // extras: strictly ascending, separately from the market group
    let mut extra_cells = [NO; 3];
    extra_cells[..ex.len()].copy_from_slice(&ex);
    Plan {
        extras,
        market,
        extra_cells,
        reedit: rng.below(3) == 0,
    }
}

/// Plays one complete game; returns ledger rows (one per seat).
#[allow(clippy::too_many_arguments)]
fn play_game(
    h: &mut H,
    id: u64,
    ws: &[Keypair],
    plans: &[Plan],
    rng: &mut Rng,
    map_override: Option<[u8; 32]>,
    price_move: (i64, i64),
    game_label: &str,
) -> (Vec<Value>, Value) {
    let (k, direct) = start_ore_round(h);
    // The harness answers VRF requests directly as the VRF identity; the live
    // oracle pops each fulfilled request from the queue. Emulate that drain
    // so 100+ consecutive requests do not overflow the fixture queue.
    let queue = h.svm.get_account(&VRF_QUEUE).unwrap();
    let n = ws.len();
    let wallets: Vec<Pubkey> = ws.iter().map(|w| w.pubkey()).collect();
    for w in &wallets {
        if !h.exists(&allow_pda(w)) {
            h.set_allowed(w, 1).expect("allowlist");
        }
    }
    let start: Vec<u64> = wallets.iter().map(|w| h.lamports(w)).collect();
    let tok0: Vec<u64> = wallets
        .iter()
        .map(|w| token_amount(h, &ata(w, &MINT)))
        .collect();
    let wm_new: Vec<bool> = wallets
        .iter()
        .map(|w| !h.exists(&wallet_miner_pda(w)))
        .collect();

    h.create_round(id).expect("create_round");
    let mut join_debit = vec![0u64; n];
    for (i, w) in ws.iter().enumerate() {
        let b = h.lamports(&w.pubkey());
        h.join(id, w, i as u8, plans[i].extras, &Pubkey::default())
            .expect("join");
        join_debit[i] = b - h.lamports(&w.pubkey());
    }
    h.warp(40, 16);
    h.seal_lobby(id).expect("seal");
    assert_eq!(
        h.round(id).status,
        status::PREPARING,
        "{game_label}: {n} funded wallets play"
    );
    h.request_pair(id).expect("request_pair");
    let mut pr = [0u8; 32];
    pr[..8].copy_from_slice(&rng.next().to_le_bytes());
    h.consume_pair(id, vrf_identity(), pr)
        .expect("consume_pair");
    h.svm.set_account(VRF_QUEUE, queue.clone()).unwrap();
    for w in &wallets {
        h.init_shot(id, w).expect("init_shot");
    }
    h.schedule(id).expect("schedule");
    for w in &wallets {
        h.delegate_shot(id, w).expect("delegate");
    }
    // One seat per mark_ready, as the SDK planner sends it (a 20-seat batch
    // would exceed the 1,232-byte packet limit).
    for (i, w) in wallets.iter().enumerate() {
        h.mark_ready(id, &[(i as u8, *w)]).expect("mark_ready");
    }
    assert!(h.round(id).has(rflag::READY));
    let r = h.round(id);
    let (t0, t_end) = (r.t0.get(), r.t_end.get());
    let (fx, fy) = (h.feed_of(r.asset_x.get()), h.feed_of(r.asset_y.get()));
    for w in &wallets {
        h.per_enter(id, w);
    }
    h.set_clock(h.clock().slot + 20, t0);
    let (ox, oy) = (4_700_000_000_000i64, 250_000_000_000i64);
    h.submit_snapshot(id, 0, t0, [(fx, ox), (fy, oy)])
        .expect("open snapshot");
    for (i, w) in ws.iter().enumerate() {
        let p = &plans[i];
        if p.market[0] == NO {
            continue; // no-shot seat: never picks
        }
        let pk = w.pubkey();
        let mut rev = 1;
        if p.reedit {
            // A first selection that is then replaced: only the last accepted counts.
            let ix = h.replace_selection_ix(id, &pk, &pk, rev, [p.market[0], NO], [NO; 3]);
            h.tx(&[ix], w, &[]).expect("first pick");
            rev += 1;
        }
        let ix = h.replace_selection_ix(id, &pk, &pk, rev, p.market, p.extra_cells);
        h.tx(&[ix], w, &[]).expect("pick");
    }
    h.set_clock(h.clock().slot + 45, t_end);
    for w in &wallets {
        h.seal_and_return(id, w).expect("seal shot");
    }
    let (cx, cy) = (
        ox + ox / 1_000_000 * price_move.0,
        oy + oy / 1_000_000 * price_move.1,
    );
    h.submit_snapshot(id, 1, t_end, [(fx, cx), (fy, cy)])
        .expect("close snapshot");
    for w in &wallets {
        h.register_reveal(id, w).expect("reveal");
        h.score(id, w).expect("score");
    }
    h.finalize(id).expect("finalize");
    let r = h.round(id);
    assert_eq!(
        r.status,
        status::FINALIZED,
        "{game_label}: ≥2 valid predictors"
    );

    // ------------------------------------------------ mining
    let mining: Vec<usize> = (0..n).filter(|&i| plans[i].extras > 0).collect();
    let mut mapped_counts = vec![0u32; n];
    let mut deployed_seats = vec![];
    if !mining.is_empty() {
        let out = match map_override {
            Some(o) => o,
            None => loop {
                let mut o = [0u8; 32];
                o[..8].copy_from_slice(&rng.next().to_le_bytes());
                let input = MapInput {
                    program_id: &orbshot_core::ID.to_bytes(),
                    cluster: &CLUSTER,
                    orbshot_round: id,
                    official_round: k,
                    rules_hash: &h.rules_hash,
                    vrf_output: &o,
                };
                if map::map::<HostSha>(&input).is_some() {
                    break o;
                }
            },
        };
        let input = MapInput {
            program_id: &orbshot_core::ID.to_bytes(),
            cluster: &CLUSTER,
            orbshot_round: id,
            official_round: k,
            rules_hash: &h.rules_hash,
            vrf_output: &out,
        };
        let m = map::map::<HostSha>(&input).expect("map");
        h.request_mapping(id).expect("request_mapping");
        h.consume_mapping(id, vrf_identity(), out)
            .expect("consume_mapping");
        h.svm.set_account(VRF_QUEUE, queue.clone()).unwrap();
        for &i in &mining {
            mapped_counts[i] = map::mask(&m, &cells_of(&plans[i])).count_ones();
            let w = wallets[i];
            if mapped_counts[i] > 0 && plans[i].market[0] != NO {
                h.deploy(id, &w, k).expect("deploy_ore");
                deployed_seats.push(i);
            } else {
                h.deploy(id, &w, k)
                    .expect_err(E::NotDeployable, "no mapped pick");
                h.release_unused(id, &w).expect("release_unused");
            }
        }
    }
    let mut cands: Vec<Pubkey> = deployed_seats
        .iter()
        .map(|&i| miner_of(&auth_pda(&wallets[i])))
        .collect();
    cands.push(miner_of(&direct));
    cands.push(miner_of(&Pubkey::default()));
    let square = rng.below(25);
    h.ore_finish_round(k, square, &cands);
    for &i in &deployed_seats {
        let w = wallets[i];
        h.checkpoint(id, &w, k).expect("checkpoint");
        h.settle_sol(id, &w).expect("settle_mining_sol");
        h.claim_ore(id, &w).expect("claim_ore");
    }
    for w in &wallets {
        h.claim_for(id, w).expect("claim_for");
    }
    h.record_outcome(id, k).expect("record_ore_outcome");
    h.publish_result(id).expect("publish_result");

    // ------------------------------------------------ ledger (read records, then close)
    let r = h.round(id);
    let entries: Vec<Box<Entry>> = wallets.iter().map(|w| h.entry(id, w)).collect();
    let rent_entry = h.rent(Entry::LEN);
    let rent_wm = h.rent(WalletMiner::LEN);
    h.close_all(id, &wallets);
    assert_eq!(h.arena().has_active, 0);

    let mut rows = vec![];
    let mut market_total = 0u64;
    for i in 0..n {
        let e = &entries[i];
        let w = wallets[i];
        let end = h.lamports(&w);
        let tok = token_amount(h, &ata(&w, &MINT)) - tok0[i];
        let join_fee = 2 * 5_000u64;
        let wm = if wm_new[i] && plans[i].extras > 0 {
            rent_wm
        } else {
            0
        };
        let join_expected =
            join_fee + rent_entry + e.deposit.get() + wm + e.cap.get() + e.setup_cap.get();
        // Selection transactions are signed and paid by the wallet in this
        // harness (on base, PER emulated): one per accepted revision.
        let picks = if plans[i].market[0] == NO {
            0u64
        } else if plans[i].reedit {
            2
        } else {
            1
        };
        let pick_fees = picks * 5_000;
        let explained: i128 = -(join_expected as i128) - pick_fees as i128
            + e.market_paid.get() as i128
            + e.released.get() as i128
            + e.sol_paid.get() as i128
            + rent_entry as i128;
        let measured = end as i128 - start[i] as i128;
        market_total += e.market_paid.get();
        let pk = plans[i].extras.min(3);
        let row = json!({
            "game": game_label, "round_id": id, "official_round": k, "seats": n, "seat": i, "wallet": w.to_string(),
            "package_extras": pk, "package_cells": if pk > 0 { 2 + pk as u64 } else { 0 },
            "no_shot": plans[i].market[0] == NO, "reedited": plans[i].reedit, "valid": r.m.valid.get() & (1 << i) != 0,
            "winner": r.m.winner.get() & (1 << i) != 0, "score": e.score.get(),
            "mapped_cells": mapped_counts[i], "mining_state": e.mining_state, "skip_reason": e.skip_reason,
            "start_lamports": start[i], "end_lamports": end,
            "join_debit_measured": join_debit[i], "join_debit_expected": join_expected, "join_fee": join_fee, "selection_txs": picks, "selection_fees": pick_fees,
            "entry_rent": rent_entry, "wallet_miner_rent_new": wm, "deposit": e.deposit.get(), "max_debit": e.max_debit.get(),
            "cap": e.cap.get(), "unit": e.unit.get(), "setup_cap": e.setup_cap.get(), "setup_actual": e.setup_actual.get(), "floor": e.floor.get(),
            "market_paid": e.market_paid.get(), "deployed": e.deployed.get(), "released": e.released.get(), "sol_paid": e.sol_paid.get(),
            "ore_paid_tokens": e.ore_paid.get(), "ore_token_delta": tok, "entry_rent_returned": rent_entry,
            "delta_measured": measured.to_string(), "delta_explained": explained.to_string(),
            "unexplained_lamports": (measured - explained).to_string(), "unexplained_tokens": (tok as i128 - e.ore_paid.get() as i128).to_string(),
        });
        assert_eq!(
            join_debit[i], join_expected,
            "{game_label} seat {i}: join debit attributed"
        );
        assert!(
            join_debit[i] - join_fee <= e.max_debit.get(),
            "{game_label} seat {i}: within max_debit"
        );
        assert_eq!(
            measured, explained,
            "{game_label} seat {i}: zero unexplained lamports"
        );
        assert_eq!(
            tok,
            e.ore_paid.get(),
            "{game_label} seat {i}: zero unexplained ORE"
        );
        assert!(
            !(r.m.winner.get() & (1 << i) != 0 && r.m.valid.get() & (1 << i) == 0),
            "a winner is always valid"
        );
        rows.push(row);
    }
    // Market pot conservation: every deposited lamport is paid out exactly once.
    assert_eq!(
        market_total,
        r.gross_deposits.get(),
        "{game_label}: market pot conserved"
    );
    let summary = json!({
        "game": game_label, "round_id": id, "seats": n, "valid": r.m.valid.get().count_ones(), "winners": r.m.winner.get().count_ones(),
        "mining_seats": mining.len(), "deployed_seats": deployed_seats.len(), "mining_deployed": r.mining_deployed.get(),
        "mining_released": r.mining_released.get(), "ore_square": square, "pot": r.gross_deposits.get(),
    });
    (rows, summary)
}

fn out_dir() -> std::path::PathBuf {
    let d = std::path::PathBuf::from(format!("{}/target/orbshot-core/rehearsal", root()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn rehearsal_100_games_fixture_capacity_and_ledger() {
    let mut ledger = std::fs::File::create(out_dir().join("ledger.jsonl")).unwrap();
    let mut games = vec![];
    let t = std::time::Instant::now();

    // ---------------------------------------------------- 100 consecutive games
    let mut h = H::new();
    h.init_config();
    let pool: Vec<Keypair> = (0..9).map(|_| h.funded(1_000 * SOL)).collect();
    let mut rng = Rng(0x00DD_BA11_5EED_u64);
    let mut by_seats = std::collections::BTreeMap::<usize, u32>::new();
    for g in 0..100u64 {
        let n = 2 + (g % 4) as usize; // 2,3,4,5 × 25
        let off = (g as usize * 3) % pool.len();
        let ws: Vec<Keypair> = (0..n)
            .map(|i| pool[(off + i) % pool.len()].insecure_clone())
            .collect();
        // At most one no-shot seat, and only when ≥2 valid predictors remain.
        let no_shot = if n >= 3 && rng.below(4) == 0 {
            Some(rng.below(n as u64) as usize)
        } else {
            None
        };
        let plans: Vec<Plan> = (0..n)
            .map(|i| random_plan(&mut rng, no_shot == Some(i)))
            .collect();
        let mv = (
            (rng.below(4001) as i64) - 2000,
            (rng.below(4001) as i64) - 2000,
        ); // ±0.2%
        let (rows, s) = play_game(
            &mut h,
            g + 1,
            &ws,
            &plans,
            &mut rng,
            None,
            mv,
            &format!("g{:03}", g + 1),
        );
        for r in rows {
            writeln!(ledger, "{r}").unwrap();
        }
        *by_seats.entry(n).or_default() += 1;
        games.push(s);
    }
    assert_eq!(
        by_seats.values().copied().collect::<Vec<_>>(),
        vec![25, 25, 25, 25]
    );
    assert_eq!(
        h.arena().completed.get(),
        100,
        "100 completed results, 0 cancelled"
    );
    assert_eq!(h.arena().cancelled.get(), 0);
    h.write_cu_report("rehearsal-100");
    let cu100 = h.cu.clone();
    // Beta rejects seat six on the same arena.
    let (_, _) = start_ore_round(&mut h);
    h.create_round(101).expect("create");
    for (i, w) in pool.iter().take(5).enumerate() {
        h.join(101, w, i as u8, 0, &Pubkey::default())
            .expect("join");
    }
    h.join(101, &pool[5], 5, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "beta rejects seat six");

    // ---------------------------------------------------- deterministic directive fixture
    let mut h = H::new();
    h.init_config();
    let ws: Vec<Keypair> = (0..5).map(|_| h.funded(10 * SOL)).collect();
    // Seats 1 and 4 share the best market cell (a tie); every seat is valid.
    let plans = vec![
        Plan {
            extras: 3,
            market: [0, 1],
            extra_cells: [2, 3, 4],
            reedit: false,
        },
        Plan {
            extras: 2,
            market: [40, 70],
            extra_cells: [71, 72, NO],
            reedit: false,
        },
        Plan {
            extras: 1,
            market: [8, 9],
            extra_cells: [17, NO, NO],
            reedit: false,
        },
        Plan {
            extras: 0,
            market: [80, NO],
            extra_cells: [NO; 3],
            reedit: false,
        },
        Plan {
            extras: 3,
            market: [40, 60],
            extra_cells: [61, 62, 63],
            reedit: false,
        },
    ];
    let want = [2u32, 1, 0, 0, 3];
    // Official round id the fixture game will bind: the next board round.
    let k = u64_at(&h.data(&BOARD), 8);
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
            if (0..5).all(|i| map::mask(&m, &cells_of(&plans[i])).count_ones() == want[i]) {
                break;
            }
        }
    }
    let (rows, s) = play_game(
        &mut h,
        1,
        &ws,
        &plans,
        &mut Rng(7),
        Some(out),
        (0, 0),
        "fixture",
    );
    let e = |i: usize, f: &str| rows[i][f].as_u64().unwrap();
    assert_eq!(
        (0..5).map(|i| e(i, "cap")).sum::<u64>(),
        90_000_000,
        "reserves"
    );
    assert_eq!(
        (0..5).map(|i| e(i, "deployed")).sum::<u64>(),
        35_000_000,
        "deployed"
    );
    assert_eq!(
        (0..5).map(|i| e(i, "cap") - e(i, "deployed")).sum::<u64>(),
        55_000_000,
        "unused principal"
    );
    assert_eq!(s["pot"], 500_000_000u64, "pool");
    assert_eq!(
        (0..5).map(|i| e(i, "market_paid")).collect::<Vec<_>>(),
        vec![0, 250_000_000, 0, 0, 250_000_000],
        "tie of seats 1 and 4"
    );
    assert_eq!(
        (0..5)
            .map(|i| rows[i]["mapped_cells"].as_u64().unwrap() as u32)
            .collect::<Vec<_>>(),
        want
    );
    for r in &rows {
        writeln!(ledger, "{r}").unwrap();
    }
    let fixture = s;

    // ---------------------------------------------------- capacity-20 (non-beta) game
    let mut h = H::with_rules(orbshot_spec::rules::capacity_profile_example());
    assert_eq!(h.rules.max_players, 20);
    h.init_config();
    let ws: Vec<Keypair> = (0..20).map(|_| h.funded(10 * SOL)).collect();
    let mut rng = Rng(0xC0FFEE);
    let plans: Vec<Plan> = (0..20).map(|_| random_plan(&mut rng, false)).collect();
    let (rows, cap20) = play_game(
        &mut h,
        1,
        &ws,
        &plans,
        &mut rng,
        None,
        (300, -300),
        "capacity20",
    );
    for r in &rows {
        writeln!(ledger, "{r}").unwrap();
    }
    h.write_cu_report("capacity-20");
    let extra = h.funded(SOL);
    start_ore_round(&mut h);
    h.create_round(2).expect("create");
    h.join(2, &extra, 20, 0, &Pubkey::default())
        .expect_err(E::LobbyFull, "no 21st seat");

    for (name, cu) in [("100 games", &cu100), ("capacity-20", &h.cu)] {
        for (t, (_, _, sz)) in cu.iter() {
            assert!(
                *sz <= 1232,
                "{name}: instruction tag {t} built a {sz}-byte transaction (> 1,232)"
            );
        }
    }
    let names = |cu: &std::collections::BTreeMap<u8, (u64, u64, usize)>| -> Value {
        json!(cu
            .iter()
            .map(|(t, (lo, hi, sz))| (
                t.to_string(),
                json!({"cu_min": lo, "cu_max": hi, "tx_bytes_max": sz})
            ))
            .collect::<serde_json::Map<_, _>>())
    };
    let unexplained = |f: &str| {
        std::fs::read_to_string(out_dir().join("ledger.jsonl"))
            .unwrap()
            .lines()
            .filter(|l| {
                let v: Value = serde_json::from_str(l).unwrap();
                v[f].as_str() != Some("0")
            })
            .count()
    };
    let summary = json!({
        "evidence_class": format!(
            "LOCAL — LiteSVM with real orbshot-core ELF, {}, mainnet entropy/mint programs, MagicBlock VRF + delegation, Pyth Lazer verifier; PER emulated",
            if std::env::var("ORBSHOT_ORE_BINARY").as_deref() == Ok("mainnet") {
                "ORE = byte-exact dump of the deployed mainnet program (sha256 d8e7977e…)"
            } else {
                "ORE = source build of regolith-labs/ore 0dcb5c7"
            }
        ),
        "elf_sha256": sha256_file(&format!("{}/target/deploy/orbshot_core_program.so", root())),
        "games": 100, "by_seats": by_seats, "completed": 100, "cancelled": 0,
        "ledger_rows": 25 * (2 + 3 + 4 + 5) + 5 + 20,
        "unexplained_lamport_rows": unexplained("unexplained_lamports"),
        "unexplained_token_rows": unexplained("unexplained_tokens"),
        "beta_rejects_seat_six": true, "capacity20_rejects_seat_21": true,
        "fixture": fixture, "capacity20": cap20,
        "games_detail": games,
        "cu_100_games_by_tag": names(&cu100),
        "cu_capacity20_by_tag": names(&h.cu),
        "max_tx_bytes": cu100.values().chain(h.cu.values()).map(|v| v.2).max(),
        "wall_seconds": t.elapsed().as_secs_f64(),
    });
    assert_eq!(summary["unexplained_lamport_rows"], 0);
    assert_eq!(summary["unexplained_token_rows"], 0);
    std::fs::write(
        out_dir().join("summary.json"),
        serde_json::to_string_pretty(&summary).unwrap(),
    )
    .unwrap();
    println!(
        "rehearsal: 100 games {:?}, fixture ok, capacity-20 ok, ledger 0 unexplained ({:.1}s)",
        by_seats,
        t.elapsed().as_secs_f64()
    );
}

fn sha256_file(p: &str) -> String {
    use sha2::{Digest, Sha256};
    let b = std::fs::read(p).unwrap();
    Sha256::digest(&b)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

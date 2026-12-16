//! Writes `fixtures/orbshot-core/parity.json`: the byte-level contract the
//! TypeScript SDK v2 must reproduce (rules encoding and hash, grant bytes,
//! account layout offsets, PDAs, the ORE map, mining terms, VRF seeds,
//! instruction encodings and the error catalogue). `--check` mode (env
//! `PARITY_CHECK=1`) fails if the committed file differs.

mod common;
use common::*;
use core::mem::offset_of;
use orbshot_core::error::E;
use orbshot_core::state::*;
use orbshot_spec::grant::Grant;
use orbshot_spec::map::{self, MapInput};
use orbshot_spec::package::mining_terms;
use orbshot_spec::pair::{fold_selection, map_caller_seed, select_ordered_pair, vrf_caller_seed};
use orbshot_spec::rules::launch_profile_example;
use orbshot_spec::HostSha;
use serde_json::{json, Map, Value};
use solana_pubkey::Pubkey;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

macro_rules! offsets {
    ($t:ty; $($f:ident),*) => {{
        let mut m = Map::new();
        $( m.insert(stringify!($f).to_string(), json!(offset_of!($t, $f))); )*
        m.insert("__len".to_string(), json!(<$t as Layout>::LEN));
        m.insert("__tag".to_string(), json!(<$t as Layout>::TAG));
        Value::Object(m)
    }};
}

#[test]
fn parity_fixture() {
    let rules = launch_profile_example();
    let rules_hash = rules.hash::<HostSha>();
    let wallet = Pubkey::new_from_array([0x11; 32]);
    let round = round_pda(42);
    let grant = Grant {
        program_id: orbshot_core::ID.to_bytes(),
        cluster: CLUSTER,
        arena: 0,
        round_id: 42,
        official_round: 509_207,
        wallet: wallet.to_bytes(),
        seat: 7,
        extras: 2,
        nonce: 99,
        expires_at: 1_800_000_015,
        rules_hash,
        max_debit: 125_000_000,
        session_signer: [0x22; 32],
    };
    let vrf_out = [0x33u8; 32];
    let mi = MapInput {
        program_id: &orbshot_core::ID.to_bytes(),
        cluster: &CLUSTER,
        orbshot_round: 42,
        official_round: 509_207,
        rules_hash: &rules_hash,
        vrf_output: &vrf_out,
    };
    let m = map::map::<HostSha>(&mi).unwrap();
    let ids: Vec<u16> = rules.assets().iter().map(|a| a.asset_id).collect();

    // Instruction encodings exactly as the SBF tests send them.
    let h = H::new();
    let join = h.join_ixs(&grant, &h.admission.clone());
    let sel = h.replace_selection_ix(42, &wallet, &wallet, 3, [10, 20], [30, 40, NO]);

    let layouts = json!({
        "Config": offsets!(Config; tag, version, bump, pause, admin, pending_admin, admission_signer, cluster, active_rules, next_round_id, ore_program_slot, ore_programdata),
        "Arena": offsets!(Arena; tag, has_active, last_kind, active_round, binding_high_water, last_result_round, completed, cancelled),
        "Rules": offsets!(Rules; tag, hash, bytes),
        "Round": offsets!(Round; tag, bump, vault_bump, status, flags, aux, cancel_reason, round_id, official_round, rules_hash, created_slot,
            offer_deadline, prep_deadline, sealed_at, t0, t_lock, t_end, settle_deadline, asset_x, asset_y, entry_count, valid_count,
            winner_count, winning_square, pair_randomness, open_prices, close_prices, open_ts, close_ts, x, y, best_score, m,
            gross_deposits, refund_liability, prize_liability, claimed_total, mining_reserved, mining_deployed, mining_released,
            mining_sol_paid, ore_paid, selection_commit, map, map_seed, ore_entropy, ore_winner, rent_payer, roster),
        "Masks": {
            "funded": offset_of!(Masks, funded), "shot": offset_of!(Masks, shot), "delegated": offset_of!(Masks, delegated),
            "registered": offset_of!(Masks, registered), "scored": offset_of!(Masks, scored), "valid": offset_of!(Masks, valid),
            "winner": offset_of!(Masks, winner), "mining": offset_of!(Masks, mining), "market": offset_of!(Masks, market),
            "release": offset_of!(Masks, release), "resolved": offset_of!(Masks, resolved), "no_deploy": offset_of!(Masks, no_deploy),
            "checkpoint": offset_of!(Masks, checkpoint), "sol": offset_of!(Masks, sol), "ore": offset_of!(Masks, ore), "closed": offset_of!(Masks, closed),
        },
        "Vault": offsets!(Vault; tag, round, rent_payer),
        "Entry": offsets!(Entry; tag, bump, seat, extras, flags, mining_state, skip_reason, wallet, round, session_signer, rent_payer, grant_nonce,
            max_debit, deposit, joined_at, market, extra_cells, auth_bump, cells_n, score, market_paid, cap, unit, setup_cap, setup_actual,
            floor, pre_balance, requested_mask, executed_mask, deployed, released, recovered, sol_paid, ore_paid, ore_gross, checkpoint_slot),
        "Shot": offsets!(Shot; tag, seat, armed, sealed, extras, round, wallet, session_signer, rules_hash, t0, t_lock, t_end, revision, market, extra_cells, last_accepted_at, sealed_at, rent_payer),
        "Evidence": offsets!(Evidence; tag, kind, channel, round, timestamp_us, feed_ids, prices, exponents, confidences, feed_update_us, payload_hash, signer, submitter, submitted_slot, rent_payer),
        "WalletMiner": offsets!(WalletMiner; tag, auth_bump, open, wallet, open_round, rounds, total_deployed, total_sol_paid, total_ore_paid, rent_payer),
        "Allow": offsets!(Allow; tag, allowed, wallet, updated_slot, rent_payer),
    });
    let (masks_base, _) = (offset_of!(Round, m), 0);
    let mut errors = Map::new();
    for e in E::ALL {
        errors.insert(format!("{}", *e as u32), json!(format!("{e:?}")));
    }
    let terms: Vec<Value> = (0..=3u8)
        .map(|k| {
            let t = mining_terms(k, 10_000_000).unwrap();
            json!({"extras": k, "cells": t.cells, "cap": t.cap.to_string(), "unit": t.unit.to_string(), "dust": t.dust.to_string()})
        })
        .collect();
    let tags: Map<String, Value> = orbshot_core_tag_names()
        .into_iter()
        .map(|(t, n)| (n.to_string(), json!(t)))
        .collect();

    let out = json!({
        "program_id": orbshot_core::ID.to_string(),
        "cluster_hex": hex(&CLUSTER),
        "rules": { "bytes_hex": hex(&rules.encode()), "hash_hex": hex(&rules_hash) },
        "grant": {
            "round_id": "42", "official_round": "509207", "wallet": wallet.to_string(), "seat": 7, "extras": 2, "nonce": "99",
            "expires_at": "1800000015", "max_debit": "125000000", "session_signer_hex": hex(&[0x22; 32]),
            "bytes_hex": hex(&grant.encode()),
        },
        "pdas": {
            "config": config_pda().to_string(), "arena": arena_pda().to_string(), "rules": rules_pda(&rules_hash).to_string(),
            "round_42": round.to_string(), "vault": vault_pda(&round).to_string(), "entry": entry_pda(&round, &wallet).to_string(),
            "shot": shot_pda(&round, &wallet).to_string(), "evidence_open": evidence_pda(&round, 0).to_string(),
            "evidence_close": evidence_pda(&round, 1).to_string(), "wallet_miner": wallet_miner_pda(&wallet).to_string(),
            "ore_auth": auth_pda(&wallet).to_string(), "ore_miner": miner_of(&auth_pda(&wallet)).to_string(),
            "vrf_identity": vrf_identity().to_string(), "program_identity": program_identity().to_string(),
            "permission": permission_pda(&shot_pda(&round, &wallet)).to_string(),
        },
        "map": { "vrf_output_hex": hex(&vrf_out), "seed_hex": hex(&map::seed::<HostSha>(&mi)), "map": m.to_vec(),
                 "mask_10_20_30": map::mask(&m, &[10, 20, 30]) },
        "pair": { "randomness_hex": hex(&[0x42; 32]), "asset_ids": ids, "selected": select_ordered_pair::<HostSha>(&round.to_bytes(), &[0x42; 32], &ids).map(|(a, b)| vec![a, b]) },
        "seeds": {
            "vrf_caller_seed_hex": hex(&vrf_caller_seed::<HostSha>(&round.to_bytes(), &rules_hash)),
            "fold_hex": hex(&fold_selection::<HostSha>(&[0; 32], 3, &[10, 20], &[30, NO, NO])),
            "map_caller_seed_hex": hex(&map_caller_seed::<HostSha>(&round.to_bytes(), 509_207, &[0x44; 32])),
        },
        "mining_terms": terms,
        "layouts": layouts,
        "masks_base": masks_base,
        "errors": errors,
        "tags": tags,
        "ix": {
            "ed25519_join_hex": hex(&join[0].data),
            "join_round_hex": hex(&join[1].data),
            "join_round_accounts": join[1].accounts.iter().map(|a| json!({"pubkey": a.pubkey.to_string(), "signer": a.is_signer, "writable": a.is_writable})).collect::<Vec<_>>(),
            "replace_selection_hex": hex(&sel.data),
        },
    });
    let path = format!("{}/fixtures/orbshot-core/parity.json", root());
    let text = serde_json::to_string_pretty(&out).unwrap() + "\n";
    if std::env::var("PARITY_CHECK").is_ok() {
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            text,
            "parity fixture is stale: rerun without PARITY_CHECK"
        );
    } else {
        std::fs::create_dir_all(format!("{}/fixtures/orbshot-core", root())).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

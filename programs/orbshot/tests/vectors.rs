//! Golden vectors from fixtures/reference_model.py. Rust must match exactly.

use anchor_lang::prelude::Pubkey;
use anchor_lang::AnchorSerialize;
use orbshot::errors::OrbshotError;
use orbshot::math::*;
use orbshot::rules::{AssetProfile, RulesConfig};
use serde_json::Value;
use std::str::FromStr;

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/scoring_vectors.json")).unwrap()
}

fn i(v: &Value) -> i64 {
    v.as_i64().unwrap_or_else(|| panic!("not i64: {v}"))
}
fn u(v: &Value) -> u64 {
    v.as_u64().unwrap_or_else(|| panic!("not u64: {v}"))
}
fn cells(v: &Value) -> Vec<u8> {
    v.as_array().unwrap().iter().map(|c| u(c) as u8).collect()
}
fn err_name(e: OrbshotError) -> String {
    format!("{e:?}")
}

/// Compare a Result against {"ok": ...} or {"error": "Name"}.
fn check<T: std::fmt::Debug>(got: Result<T, OrbshotError>, expect: &Value, ok: impl Fn(&T, &Value) -> bool, ctx: &str) {
    match (got, expect.get("ok"), expect.get("error")) {
        (Ok(g), Some(e), None) => assert!(ok(&g, e), "{ctx}: got {g:?}, expected {e}"),
        (Err(g), None, Some(e)) => assert_eq!(err_name(g), e.as_str().unwrap(), "{ctx}"),
        (g, ..) => panic!("{ctx}: got {g:?}, expected {expect}"),
    }
}

#[test]
fn constants_match() {
    let c = &vectors()["constants"];
    assert_eq!(u(&c["R"]) as i128, R);
    assert_eq!(u(&c["U"]) as i128, U);
    assert_eq!(u(&c["grid"]) as u8, GRID);
    assert_eq!(i(&c["max_price"]), MAX_PRICE);
    assert_eq!(u(&c["min_step_ppb"]), MIN_STEP_PPB);
    assert_eq!(u(&c["max_step_ppb"]), MAX_STEP_PPB);
    assert_eq!(c["config_domain"].as_str().unwrap().as_bytes(), orbshot::rules::CONFIG_DOMAIN);
}

#[test]
fn coordinate_vectors() {
    for v in vectors()["coordinate"].as_array().unwrap() {
        let got = coordinate(i(&v["open"]), i(&v["close"]), u(&v["step_ppb"]));
        check(got, &v["expect"], |g, e| *g == i(e), &v.to_string());
    }
}

#[test]
fn cell_center_vectors() {
    for v in vectors()["cell_center"].as_array().unwrap() {
        let got = cell_center(u(&v["cell"]) as u8);
        check(got, &v["expect"], |g, e| g.0 == i(&e[0]) && g.1 == i(&e[1]), &v.to_string());
    }
}

#[test]
fn entry_score_vectors() {
    for v in vectors()["entry_score"].as_array().unwrap() {
        let got = entry_score(&cells(&v["cells"]), i(&v["x"]), i(&v["y"]));
        check(got, &v["expect"], |g, e| *g == u(e), &v.to_string());
    }
}

#[test]
fn entitlement_vectors() {
    for v in vectors()["entitlements"].as_array().unwrap() {
        let n = u(&v["n"]) as u8;
        let bitmap = |k: &str| {
            v[k].as_array().unwrap().iter().enumerate()
                .fold(0u32, |m, (s, b)| if b.as_bool().unwrap() { m | 1 << s } else { m })
        };
        let (valid, winners) = (bitmap("valid"), bitmap("winners"));
        for seat in 0..n {
            let got = finalized_entitlement(seat, n, u(&v["entry"]), valid, winners).unwrap();
            assert_eq!(got, u(&v["expect"][seat as usize]), "{v} seat {seat}");
        }
    }
}

/// Full round: coordinates → per-seat scores folded in seat order → payouts.
#[test]
fn round_vectors() {
    for v in vectors()["rounds"].as_array().unwrap() {
        let name = v["name"].as_str().unwrap();
        let e = &v["expect"];
        let seats = v["seats"].as_array().unwrap();
        let n = seats.len() as u8;
        let entry = u(&v["entry_lamports"]);
        let refund_all = || {
            for s in 0..n as usize {
                assert_eq!(u(&e["entitlements"][s]), cancelled_entitlement(entry), "{name}");
            }
        };
        if n < u(&v["min_players"]) as u8 {
            assert_eq!(e["cancel_reason"], "InsufficientPlayers", "{name}");
            refund_all();
            continue;
        }
        let axis = |k: &str| coordinate(i(&v[k]["open"]), i(&v[k]["close"]), u(&v[k]["step_ppb"]));
        let (x, y) = match (axis("asset_a"), axis("asset_b")) {
            (Ok(x), Ok(y)) => (x, y),
            (Err(err), _) | (_, Err(err)) => {
                assert_eq!(e["status"], "cancelled", "{name}");
                assert_eq!(err_name(err), e["cancel_reason"].as_str().unwrap(), "{name}");
                refund_all();
                continue;
            }
        };
        assert_eq!((x, y), (i(&e["x"]), i(&e["y"])), "{name}");

        let mut set = WinnerSet::default();
        let mut valid = 0u32;
        for (seat, c) in seats.iter().enumerate() {
            let c = cells(c);
            let want = &e["scores"][seat];
            if c.is_empty() {
                assert!(want.is_null(), "{name} seat {seat}");
                continue;
            }
            let s = entry_score(&c, x, y).unwrap();
            assert_eq!(s, u(want), "{name} seat {seat}");
            valid |= 1 << seat;
            set = set.fold(seat as u8, s);
        }
        if valid.count_ones() < u(&v["min_players"]) as u32 {
            assert_eq!(e["cancel_reason"], "InsufficientPlayers", "{name}");
            refund_all();
            continue;
        }
        assert_eq!(e["status"], "finalized", "{name}");
        assert_eq!(set.best_score, Some(u(&e["best_score"])), "{name}");
        assert_eq!(valid as u64, u(&e["valid_bitmap"]), "{name}");
        assert_eq!(set.winner_bitmap as u64, u(&e["winner_bitmap"]), "{name}");
        let mut total = 0u64;
        for seat in 0..n {
            let got = finalized_entitlement(seat, n, entry, valid, set.winner_bitmap).unwrap();
            assert_eq!(got, u(&e["entitlements"][seat as usize]), "{name} seat {seat}");
            total += got;
        }
        assert_eq!(total, n as u64 * entry, "{name}: entitlements must sum to deposits");
    }
}

fn rules_from(v: &Value) -> RulesConfig {
    let pk = |s: &Value| Pubkey::from_str(s.as_str().unwrap()).unwrap();
    RulesConfig {
        version: u(&v["version"]) as u32,
        program_version: u(&v["program_version"]) as u32,
        entry_lamports: u(&v["entry_lamports"]),
        min_players: u(&v["min_players"]) as u8,
        max_players: u(&v["max_players"]) as u8,
        lobby_timeout_s: u(&v["lobby_timeout_s"]) as u32,
        prep_timeout_s: u(&v["prep_timeout_s"]) as u32,
        start_lead_s: u(&v["start_lead_s"]) as u32,
        prediction_s: u(&v["prediction_s"]) as u32,
        suspense_s: u(&v["suspense_s"]) as u32,
        settlement_window_s: u(&v["settlement_window_s"]) as u32,
        grid_cols: u(&v["grid_cols"]) as u8,
        grid_rows: u(&v["grid_rows"]) as u8,
        max_shots: u(&v["max_shots"]) as u8,
        fee_bps: u(&v["fee_bps"]) as u16,
        channel: u(&v["channel"]) as u8,
        max_staleness_us: u(&v["max_staleness_us"]),
        max_conf_bps: u(&v["max_conf_bps"]) as u16,
        max_price_mantissa: u(&v["max_price_mantissa"]),
        max_abs_return_ppb: u(&v["max_abs_return_ppb"]),
        assets: v["assets"].as_array().unwrap().iter().map(|a| {
            let mut ticker = [0u8; 8];
            let t = a["ticker"].as_str().unwrap().as_bytes();
            ticker[..t.len()].copy_from_slice(t);
            AssetProfile {
                asset_id: u(&a["asset_id"]) as u16,
                ticker,
                lazer_feed_id: u(&a["lazer_feed_id"]) as u32,
                exponent: i(&a["exponent"]) as i8,
                cell_step_ppb: u(&a["cell_step_ppb"]),
                er_feed: pk(&a["er_feed"]),
                er_feed_owner: pk(&a["er_feed_owner"]),
                profile_version: u(&a["profile_version"]) as u16,
            }
        }).collect(),
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn config_hash_vectors() {
    for v in vectors()["config_hash"].as_array().unwrap() {
        let rules = rules_from(&v["rules"]);
        rules.validate().unwrap();
        let mut bytes = vec![];
        rules.serialize(&mut bytes).unwrap();
        assert_eq!(hex(&bytes), v["borsh_hex"].as_str().unwrap());
        assert_eq!(hex(&rules.config_hash().unwrap()), v["hash_hex"].as_str().unwrap());
    }
}

#[test]
fn rules_validation_rejects_bad_configs() {
    let base = rules_from(&vectors()["config_hash"][0]["rules"]);
    let bad: Vec<(&str, Box<dyn Fn(&mut RulesConfig)>, OrbshotError)> = vec![
        ("min players < 3", Box::new(|r| r.min_players = 2), OrbshotError::InvalidRules),
        ("max players > 20", Box::new(|r| r.max_players = 21), OrbshotError::InvalidRules),
        ("fee > 0", Box::new(|r| r.fee_bps = 1), OrbshotError::InvalidRules),
        ("grid 11", Box::new(|r| r.grid_cols = 11), OrbshotError::InvalidRules),
        ("too few assets", Box::new(|r| { r.assets.pop(); }), OrbshotError::InvalidRules),
        ("unsorted assets", Box::new(|r| r.assets.swap(0, 1)), OrbshotError::InvalidRules),
        ("duplicate lazer id", Box::new(|r| r.assets[1].lazer_feed_id = 1), OrbshotError::InvalidRules),
        ("step too small", Box::new(|r| r.assets[0].cell_step_ppb = 4_999), OrbshotError::InvalidStep),
        ("exponent > 0", Box::new(|r| r.assets[0].exponent = 1), OrbshotError::InvalidRules),
        ("zero feed key", Box::new(|r| r.assets[2].er_feed = Pubkey::default()), OrbshotError::InvalidRules),
    ];
    for (name, mutate, want) in bad {
        let mut r = base.clone();
        mutate(&mut r);
        assert_eq!(err_name(r.validate().unwrap_err()), err_name(want), "{name}");
    }
}

/// PDAs generated by the TS SDK (fixtures/pda_vectors.json) must match Rust.
#[test]
fn pda_vectors() {
    use orbshot::seeds;
    let v: Value = serde_json::from_str(include_str!("../../../fixtures/pda_vectors.json")).unwrap();
    assert_eq!(v["program_id"].as_str().unwrap(), orbshot::ID.to_string());
    let pk = |s: &Value| Pubkey::from_str(s.as_str().unwrap()).unwrap();
    for row in v["vectors"].as_array().unwrap() {
        let a = &row["args"];
        let (round, wallet) = (a.get("round").map(pk), a.get("wallet").map(pk));
        let (version, id, kind);
        let seeds_list: Vec<&[u8]> = match row["kind"].as_str().unwrap() {
            "config" => vec![seeds::CONFIG],
            "rules" => { version = (u(&a["version"]) as u32).to_le_bytes(); vec![seeds::RULES, &version] }
            "round" => { id = a["round_id"].as_str().unwrap().parse::<u64>().unwrap().to_le_bytes(); vec![seeds::ROUND, &id] }
            "vault" => vec![seeds::VAULT, round.as_ref().unwrap().as_ref()],
            "entry" => vec![seeds::ENTRY, round.as_ref().unwrap().as_ref(), wallet.as_ref().unwrap().as_ref()],
            "shot" => vec![seeds::SHOT, round.as_ref().unwrap().as_ref(), wallet.as_ref().unwrap().as_ref()],
            "control" => vec![seeds::CONTROL, round.as_ref().unwrap().as_ref()],
            "evidence" => { kind = [u(&a["kind"]) as u8]; vec![seeds::EVIDENCE, round.as_ref().unwrap().as_ref(), &kind] }
            other => panic!("unknown kind {other}"),
        };
        let (addr, bump) = Pubkey::find_program_address(&seeds_list, &orbshot::ID);
        assert_eq!(addr, pk(&row["address"]), "{row}");
        assert_eq!(bump as u64, u(&row["bump"]), "{row}");
    }
}

fn hex32(v: &Value) -> [u8; 32] {
    let s = v.as_str().unwrap();
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

#[test]
fn pair_selection_matches_reference() {
    for c in vectors()["pair"].as_array().unwrap() {
        let ids: Vec<u16> = c["asset_ids"].as_array().unwrap().iter().map(|v| u(v) as u16).collect();
        let got = orbshot::pair::select_pair(&hex32(&c["round_hex"]), &hex32(&c["randomness_hex"]), &ids);
        let want = c["expect"].as_array().map(|p| (u(&p[0]) as u16, u(&p[1]) as u16));
        assert_eq!(got, want, "{c}");
    }
}

#[test]
fn vrf_caller_seed_matches_reference() {
    for c in vectors()["vrf_caller_seed"].as_array().unwrap() {
        let got = orbshot::pair::vrf_caller_seed(&hex32(&c["round_hex"]), &hex32(&c["rules_hash_hex"]));
        assert_eq!(got, hex32(&c["expect_hex"]), "{c}");
    }
}

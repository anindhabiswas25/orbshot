//! A04 / A07 parity: the shared spec against the independent reference
//! models' fixtures (`fixtures/scoring_vectors.json` from
//! `fixtures/reference_model.py`, `prototypes/reference/mapping_vectors.json`
//! from `mapping_reference.py`), plus generated mapping and ledger cases.

use orbshot_spec::map::{self, MapInput, TILES};
use orbshot_spec::math::{self, low_mask, WinnerSet};
use orbshot_spec::package::mining_terms;
use orbshot_spec::pair;
use orbshot_spec::{HostSha, SpecError, CELLS, NO_CELL};
use proptest::prelude::*;
use serde_json::Value;

fn load(rel: &str) -> Value {
    let p = format!("{}/../../{rel}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
fn hex32(s: &str) -> [u8; 32] {
    let mut o = [0u8; 32];
    for i in 0..32 {
        o[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    o
}
fn err_name(e: SpecError) -> &'static str {
    match e {
        SpecError::InvalidPrice => "InvalidPrice",
        SpecError::InvalidStep => "InvalidStep",
        SpecError::InvalidCell => "InvalidCell",
        SpecError::InvalidShotCount => "InvalidShotCount",
        SpecError::DuplicateCell => "DuplicateCell",
        SpecError::Overflow => "ArithmeticOverflow",
        _ => "Other",
    }
}
fn check<T: PartialEq + std::fmt::Debug>(
    got: Result<T, SpecError>,
    expect: &Value,
    f: impl Fn(&Value) -> T,
) {
    if let Some(e) = expect.get("error") {
        assert_eq!(err_name(got.unwrap_err()), e.as_str().unwrap());
    } else {
        assert_eq!(got.unwrap(), f(&expect["ok"]));
    }
}

#[test]
fn scoring_vectors() {
    let v = load("fixtures/scoring_vectors.json");
    for c in v["coordinate"].as_array().unwrap() {
        let got = math::coordinate(
            c["open"].as_i64().unwrap(),
            c["close"].as_i64().unwrap(),
            c["step_ppb"].as_u64().unwrap(),
        );
        check(got, &c["expect"], |x| x.as_i64().unwrap());
    }
    for c in v["cell_center"].as_array().unwrap() {
        let got = math::cell_center(c["cell"].as_u64().unwrap() as u8);
        check(got, &c["expect"], |x| {
            (x[0].as_i64().unwrap(), x[1].as_i64().unwrap())
        });
    }
    for c in v["entry_score"].as_array().unwrap() {
        let cells: Vec<u8> = c["cells"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u8)
            .collect();
        let got = math::entry_score(&cells, c["x"].as_i64().unwrap(), c["y"].as_i64().unwrap());
        check(got, &c["expect"], |x| x.as_u64().unwrap());
    }
    for c in v["entitlements"].as_array().unwrap() {
        let n = c["n"].as_u64().unwrap() as u8;
        let bits = |k: &str| {
            c[k].as_array()
                .unwrap()
                .iter()
                .enumerate()
                .fold(0u32, |m, (i, b)| m | ((b.as_bool().unwrap() as u32) << i))
        };
        for (s, want) in c["expect"].as_array().unwrap().iter().enumerate() {
            let got = math::finalized_entitlement(
                s as u8,
                low_mask(n),
                c["entry"].as_u64().unwrap(),
                bits("valid"),
                bits("winners"),
            )
            .unwrap();
            assert_eq!(got, want.as_u64().unwrap());
        }
    }
    for c in v["pair"].as_array().unwrap() {
        let ids: Vec<u16> = c["asset_ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u16)
            .collect();
        let got = pair::select_pair::<HostSha>(
            &hex32(c["round_hex"].as_str().unwrap()),
            &hex32(c["randomness_hex"].as_str().unwrap()),
            &ids,
        );
        let e = &c["expect"];
        if e.is_null() {
            assert_eq!(got, None);
        } else {
            assert_eq!(
                got,
                Some((e[0].as_u64().unwrap() as u16, e[1].as_u64().unwrap() as u16))
            );
        }
    }
    for c in v["vrf_caller_seed"].as_array().unwrap() {
        let got = pair::vrf_caller_seed::<HostSha>(
            &hex32(c["round_hex"].as_str().unwrap()),
            &hex32(c["rules_hash_hex"].as_str().unwrap()),
        );
        assert_eq!(got, hex32(c["expect_hex"].as_str().unwrap()));
    }
}

/// Whole-round settlement through the spec, in every seat permutation order
/// for small rosters (A04 player permutation).
#[test]
fn round_vectors_any_order() {
    let v = load("fixtures/scoring_vectors.json");
    for c in v["rounds"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let e = &c["expect"];
        let seats: Vec<Vec<u8>> = c["seats"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                s.as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_u64().unwrap() as u8)
                    .collect()
            })
            .collect();
        let n = seats.len() as u8;
        let entry = c["entry_lamports"].as_u64().unwrap();
        let min = c["min_players"].as_u64().unwrap() as u8;
        let ax = |k: &str| {
            (
                c[k]["open"].as_i64().unwrap(),
                c[k]["close"].as_i64().unwrap(),
                c[k]["step_ppb"].as_u64().unwrap(),
            )
        };
        let ents: Vec<u64> = e["entitlements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap())
            .collect();
        if n < min {
            assert_eq!(e["status"], "cancelled", "{name}");
            assert!(ents.iter().all(|&x| x == entry));
            continue;
        }
        let (a, b) = (ax("asset_a"), ax("asset_b"));
        let (x, y) = match (
            math::coordinate(a.0, a.1, a.2),
            math::coordinate(b.0, b.1, b.2),
        ) {
            (Ok(x), Ok(y)) => (x, y),
            _ => {
                assert_eq!(e["status"], "cancelled", "{name}");
                continue;
            }
        };
        assert_eq!(
            (x, y),
            (e["x"].as_i64().unwrap(), e["y"].as_i64().unwrap()),
            "{name}"
        );
        let orders: Vec<Vec<u8>> = if n <= 5 {
            permutations(n)
        } else {
            vec![(0..n).collect(), (0..n).rev().collect()]
        };
        for order in orders {
            let (mut ws, mut valid) = (WinnerSet::default(), 0u32);
            for &s in &order {
                let cells = &seats[s as usize];
                if cells.is_empty() {
                    continue;
                }
                ws = ws.fold(s, math::entry_score(cells, x, y).unwrap());
                valid |= 1 << s;
            }
            if valid.count_ones() < min as u32 {
                assert_eq!(e["status"], "cancelled", "{name}");
                continue;
            }
            assert_eq!(
                ws.winner_bitmap as u64,
                e["winner_bitmap"].as_u64().unwrap(),
                "{name}"
            );
            let got: Vec<u64> = (0..n)
                .map(|s| {
                    math::finalized_entitlement(s, low_mask(n), entry, valid, ws.winner_bitmap)
                        .unwrap()
                })
                .collect();
            assert_eq!(got, ents, "{name}");
            assert_eq!(
                got.iter().sum::<u64>(),
                entry * n as u64,
                "{name}: conservation"
            );
        }
    }
}

fn permutations(n: u8) -> Vec<Vec<u8>> {
    let mut out = vec![];
    let mut a: Vec<u8> = (0..n).collect();
    fn heap(k: usize, a: &mut Vec<u8>, out: &mut Vec<Vec<u8>>) {
        if k <= 1 {
            out.push(a.clone());
            return;
        }
        for i in 0..k {
            heap(k - 1, a, out);
            let j = if k.is_multiple_of(2) { i } else { 0 };
            a.swap(j, k - 1);
        }
    }
    heap(n as usize, &mut a, &mut out);
    out
}

#[test]
fn mapping_golden_vectors_match_python_reference() {
    let v = load("prototypes/reference/mapping_vectors.json");
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 16);
    for c in cases {
        let (p, g, r, o) = (
            hex32(c["program_id"].as_str().unwrap()),
            hex32(c["genesis_hash"].as_str().unwrap()),
            hex32(c["rules_hash"].as_str().unwrap()),
            hex32(c["vrf_output"].as_str().unwrap()),
        );
        let mi = MapInput {
            program_id: &p,
            cluster: &g,
            orbshot_round: c["orbshot_round"].as_u64().unwrap(),
            official_round: c["official_round"].as_u64().unwrap(),
            rules_hash: &r,
            vrf_output: &o,
        };
        assert_eq!(
            map::seed::<HostSha>(&mi),
            hex32(c["seed"].as_str().unwrap())
        );
        let m = map::map::<HostSha>(&mi).unwrap();
        let want: Vec<u8> = c["map"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u8)
            .collect();
        assert_eq!(m.to_vec(), want);
        let sel: Vec<u8> = c["selection"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u8)
            .collect();
        assert_eq!(map::mask(&m, &sel) as u64, c["mask"].as_u64().unwrap());
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(10_000))]

    /// A07: exactly 25 distinct targets, 56 misses, deterministic masks.
    #[test]
    fn a07_map_shape(p in any::<[u8;32]>(), v in any::<[u8;32]>(), a in any::<u64>(), b in any::<u64>()) {
        let (g, r) = ([7u8; 32], [9u8; 32]);
        let mi = MapInput { program_id: &p, cluster: &g, orbshot_round: a, official_round: b, rules_hash: &r, vrf_output: &v };
        let m = map::map::<HostSha>(&mi).unwrap();
        prop_assert_eq!(map::map::<HostSha>(&mi).unwrap(), m);
        let mut seen = [false; CELLS as usize];
        for c in m { prop_assert!(c < CELLS); prop_assert!(!seen[c as usize]); seen[c as usize] = true; }
        prop_assert_eq!(seen.iter().filter(|&&s| !s).count(), 56);
    }

    /// A06/A07: per-wallet conservation of every lamport for any package,
    /// selection and map: cap = deployed + unused, unit × hits ≤ cap, dust returned.
    #[test]
    fn a06_conservation(v in any::<[u8;32]>(), k in 0u8..=3, picks in proptest::collection::btree_set(0u8..81, 0..=5)) {
        let (p, g, r) = ([1u8; 32], [2u8; 32], [3u8; 32]);
        let m = map::map::<HostSha>(&MapInput { program_id: &p, cluster: &g, orbshot_round: 1, official_round: 2, rules_hash: &r, vrf_output: &v }).unwrap();
        let t = mining_terms(k, 10_000_000).unwrap();
        let mut cells = [NO_CELL; 5];
        for (i, c) in picks.iter().take(t.cells as usize).enumerate() { cells[i] = *c; }
        let mask = if k == 0 { 0 } else { map::mask(&m, &cells) };
        prop_assert_eq!(mask & !map::TILE_MASK, 0);
        let deployed = mask.count_ones() as u64 * t.unit;
        prop_assert!(deployed <= t.cap);
        let unused = t.cap - deployed;
        prop_assert_eq!(unused + deployed, t.cap);
        prop_assert!(unused >= t.dust);
        for (i, cell) in m.iter().enumerate().take(TILES) { prop_assert_eq!(mask >> i & 1 == 1, k > 0 && cells.contains(cell)); }
    }
}

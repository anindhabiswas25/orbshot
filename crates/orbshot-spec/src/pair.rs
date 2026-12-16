//! VRF seed binding and pair selection (PRD §3). Encoding unchanged from the
//! v1 program (`orbshot:pair:v1`), pinned by `fixtures/scoring_vectors.json`.

use crate::Sha256;

pub const PAIR_DOMAIN: &[u8] = b"orbshot:pair:v1";
pub const VRF_SEED_DOMAIN: &[u8] = b"orbshot:vrf:v1";
pub const MAP_REQUEST_DOMAIN: &[u8] = b"orbshot:map-request:v1";
pub const SELECTION_COMMIT_DOMAIN: &[u8] = b"orbshot:selections:v1";
pub const PAIR_MAX_ATTEMPTS: u32 = 32;

/// `caller_seed` for the pair request: bound to the round and its rules.
pub fn vrf_caller_seed<H: Sha256>(round: &[u8; 32], rules_hash: &[u8; 32]) -> [u8; 32] {
    H::hashv(&[VRF_SEED_DOMAIN, round, rules_hash])
}

/// `caller_seed` for the mapping request: a distinct purpose bound to the
/// round, the official ORE round and the sealed selection commitment.
pub fn map_caller_seed<H: Sha256>(
    round: &[u8; 32],
    official_round: u64,
    selections: &[u8; 32],
) -> [u8; 32] {
    H::hashv(&[
        MAP_REQUEST_DOMAIN,
        round,
        &official_round.to_le_bytes(),
        selections,
    ])
}

/// Running commitment over registered selections:
/// `c' = H(domain || c || seat || market[2] || extras[3])`.
pub fn fold_selection<H: Sha256>(
    prev: &[u8; 32],
    seat: u8,
    market: &[u8; 2],
    extras: &[u8; 3],
) -> [u8; 32] {
    H::hashv(&[SELECTION_COMMIT_DOMAIN, prev, &[seat], market, extras])
}

/// Largest accepted 64-bit word for rejection sampling over `m` outcomes:
/// accept `w` iff `w < floor(2^64 / m) * m`, i.e. `w <= 2^64 - 1 - (2^64 mod m)`.
/// Computed in u64 (no 128-bit division); identical to the u128 form.
fn accept_max(m: u64) -> u64 {
    let rem = (u64::MAX % m + 1) % m; // 2^64 mod m
    u64::MAX - rem
}

/// Uniform unordered pair from sorted distinct `asset_ids`, lower ID on X.
pub fn select_pair<H: Sha256>(
    round: &[u8; 32],
    randomness: &[u8; 32],
    asset_ids: &[u16],
) -> Option<(u16, u16)> {
    let n = asset_ids.len() as u64;
    if n < 2 {
        return None;
    }
    let m = n * (n - 1) / 2;
    let max_accept = accept_max(m);
    for counter in 0..PAIR_MAX_ATTEMPTS {
        let h = H::hashv(&[PAIR_DOMAIN, round, randomness, &counter.to_le_bytes()]);
        let mut w = [0u8; 8];
        w.copy_from_slice(&h[..8]);
        let word = u64::from_le_bytes(w);
        if word > max_accept {
            continue;
        }
        let mut idx = word % m;
        for i in 0..n {
            let row = n - 1 - i;
            if idx < row {
                return Some((asset_ids[i as usize], asset_ids[(i + 1 + idx) as usize]));
            }
            idx -= row;
        }
    }
    None
}

/// Ordered-pair domain (beta rules v3). The x-axis and y-axis assets are an
/// ordered draw: with six assets all 30 ordered pairs are equally likely.
pub const ORDERED_PAIR_DOMAIN: &[u8] = b"orbshot:pair:v2";

/// Maps `idx < n·(n−1)` to the ordered pair (i, j), i ≠ j: `i = idx / (n−1)`,
/// `j = idx % (n−1)`, skipping `i`. A bijection onto all ordered pairs.
pub fn ordered_index(n: u64, idx: u64) -> Option<(usize, usize)> {
    if n < 2 || idx >= n * (n - 1) {
        return None;
    }
    let i = idx / (n - 1);
    let j = idx % (n - 1);
    let j = if j >= i { j + 1 } else { j };
    Some((i as usize, j as usize))
}

/// Unbiased ordered draw: 64-bit words from
/// `SHA256(ORDERED_PAIR_DOMAIN || round || randomness || counter_le32)`,
/// rejection-sampled below the largest multiple of `n·(n−1)` so every ordered
/// pair has probability exactly `1 / (n·(n−1))` per accepted word.
pub fn select_ordered_pair<H: Sha256>(
    round: &[u8; 32],
    randomness: &[u8; 32],
    asset_ids: &[u16],
) -> Option<(u16, u16)> {
    let n = asset_ids.len() as u64;
    if n < 2 {
        return None;
    }
    let m = n * (n - 1);
    let max_accept = accept_max(m);
    for counter in 0..PAIR_MAX_ATTEMPTS {
        let h = H::hashv(&[
            ORDERED_PAIR_DOMAIN,
            round,
            randomness,
            &counter.to_le_bytes(),
        ]);
        let mut w = [0u8; 8];
        w.copy_from_slice(&h[..8]);
        let word = u64::from_le_bytes(w);
        if word > max_accept {
            continue;
        }
        let (i, j) = ordered_index(n, word % m)?;
        return Some((asset_ids[i], asset_ids[j]));
    }
    None
}

#[cfg(test)]
mod ordered_tests {
    use super::*;
    use crate::HostSha;
    use std::collections::BTreeMap;

    const SIX: [u16; 6] = [1, 2, 3, 4, 5, 6];

    #[test]
    fn index_is_a_bijection_onto_the_30_ordered_pairs() {
        let mut seen = std::collections::BTreeSet::new();
        for idx in 0..30 {
            let (i, j) = ordered_index(6, idx).unwrap();
            assert_ne!(i, j);
            assert!(seen.insert((i, j)));
        }
        assert_eq!(seen.len(), 30);
        assert_eq!(ordered_index(6, 30), None);
        assert_eq!(ordered_index(1, 0), None);
    }

    /// Deterministic coverage: every ordered pair is reached, (a, b) and
    /// (b, a) are distinct outcomes, and the empirical frequency of each of
    /// the 30 pairs over 60,000 independent randomness values stays within
    /// 5 standard deviations of 2,000.
    #[test]
    fn all_30_ordered_pairs_reached_uniformly() {
        let round = [7u8; 32];
        let mut counts: BTreeMap<(u16, u16), u32> = BTreeMap::new();
        for k in 0u32..60_000 {
            let mut rnd = [0u8; 32];
            rnd[..4].copy_from_slice(&k.to_le_bytes());
            let (a, b) = select_ordered_pair::<HostSha>(&round, &rnd, &SIX).unwrap();
            assert_ne!(a, b);
            *counts.entry((a, b)).or_default() += 1;
        }
        assert_eq!(counts.len(), 30);
        // p = 1/30, n = 60,000: mean 2,000, sd ≈ 43.97.
        for (p, c) in &counts {
            assert!((1_780..=2_220).contains(c), "pair {p:?}: {c}");
        }
    }

    #[test]
    fn fewer_than_two_assets_has_no_pair() {
        assert_eq!(
            select_ordered_pair::<HostSha>(&[3u8; 32], &[9u8; 32], &SIX[..1]),
            None
        );
    }
}

#[cfg(test)]
mod accept_tests {
    use super::accept_max;

    #[test]
    fn u64_limit_equals_u128_limit() {
        for m in (1u64..5_000).chain([u64::MAX, u64::MAX - 1, 1 << 63, (1 << 32) + 1, 30, 15, 6]) {
            let limit = ((1u128 << 64) / m as u128) * m as u128;
            assert_eq!(accept_max(m) as u128, limit - 1, "m = {m}");
        }
    }
}

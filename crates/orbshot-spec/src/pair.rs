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
pub fn map_caller_seed<H: Sha256>(round: &[u8; 32], official_round: u64, selections: &[u8; 32]) -> [u8; 32] {
    H::hashv(&[MAP_REQUEST_DOMAIN, round, &official_round.to_le_bytes(), selections])
}

/// Running commitment over registered selections:
/// `c' = H(domain || c || seat || market[2] || extras[3])`.
pub fn fold_selection<H: Sha256>(prev: &[u8; 32], seat: u8, market: &[u8; 2], extras: &[u8; 3]) -> [u8; 32] {
    H::hashv(&[SELECTION_COMMIT_DOMAIN, prev, &[seat], market, extras])
}

/// Uniform unordered pair from sorted distinct `asset_ids`, lower ID on X.
pub fn select_pair<H: Sha256>(round: &[u8; 32], randomness: &[u8; 32], asset_ids: &[u16]) -> Option<(u16, u16)> {
    let n = asset_ids.len() as u64;
    if n < 2 {
        return None;
    }
    let m = n * (n - 1) / 2;
    let limit: u128 = ((1u128 << 64) / m as u128) * m as u128;
    for counter in 0..PAIR_MAX_ATTEMPTS {
        let h = H::hashv(&[PAIR_DOMAIN, round, randomness, &counter.to_le_bytes()]);
        let mut w = [0u8; 8];
        w.copy_from_slice(&h[..8]);
        let word = u64::from_le_bytes(w);
        if word as u128 >= limit {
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

//! VRF seed binding and pair selection (PRD §6). Pure functions, mirrored in
//! packages/sdk/src/pair.ts and fixtures/reference_model.py and pinned by the
//! `pair` vectors.

use solana_sha256_hasher::hashv;

pub const PAIR_DOMAIN: &[u8] = b"orbshot:pair:v1";
pub const VRF_SEED_DOMAIN: &[u8] = b"orbshot:vrf:v1";
pub const PAIR_MAX_ATTEMPTS: u32 = 32;

/// `caller_seed` for the VRF request: bound to the round and its frozen rules,
/// never supplied by a player or keeper.
pub fn vrf_caller_seed(round: &[u8; 32], rules_hash: &[u8; 32]) -> [u8; 32] {
    hashv(&[VRF_SEED_DOMAIN, round, rules_hash]).to_bytes()
}

/// Uniform choice of an unordered pair from `asset_ids` (sorted ascending,
/// distinct). Lexicographic `(i, j)` for `i < j`, rejection sampling over a
/// little-endian u64 from
/// `SHA-256(PAIR_DOMAIN || round || randomness || counter_u32_le)`.
/// Returns `(x, y)` with the lower asset ID on X, or `None` if all 32 draws
/// were rejected (probability below 2^-1000 for m <= 28).
pub fn select_pair(round: &[u8; 32], randomness: &[u8; 32], asset_ids: &[u16]) -> Option<(u16, u16)> {
    let n = asset_ids.len() as u64;
    if n < 2 {
        return None;
    }
    let m = n * (n - 1) / 2;
    let limit: u128 = ((1u128 << 64) / m as u128) * m as u128;
    for counter in 0..PAIR_MAX_ATTEMPTS {
        let h = hashv(&[PAIR_DOMAIN, round, randomness, &counter.to_le_bytes()]).to_bytes();
        let mut word_bytes = [0u8; 8];
        word_bytes.copy_from_slice(&h[..8]);
        let word = u64::from_le_bytes(word_bytes);
        if word as u128 >= limit {
            continue;
        }
        let mut idx = word % m;
        for i in 0..n {
            let row = n - 1 - i;
            if idx < row {
                let j = i + 1 + idx;
                return Some((asset_ids[i as usize], asset_ids[j as usize]));
            }
            idx -= row;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_ordered_and_covers_every_pair() {
        let ids = [1u16, 2, 3, 4, 5, 6];
        let round = [7u8; 32];
        let mut seen = std::collections::BTreeSet::new();
        for r in 0u8..=255 {
            let p = select_pair(&round, &[r; 32], &ids).unwrap();
            assert!(p.0 < p.1);
            assert_eq!(Some(p), select_pair(&round, &[r; 32], &ids));
            seen.insert(p);
        }
        assert_eq!(seen.len(), 15);
    }

    #[test]
    fn too_few_assets() {
        assert_eq!(select_pair(&[0; 32], &[0; 32], &[1]), None);
    }
}

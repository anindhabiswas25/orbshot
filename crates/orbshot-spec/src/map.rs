//! 25-of-81 ORE tile mapping (PRD §4.3), promoted from `prototypes/ore-map`
//! with the encoding unchanged, so the independent Python golden vectors in
//! `prototypes/reference/mapping_vectors.json` still apply.
//!
//! ```text
//! seed     = SHA256("orbshot:ore-map:v1" || program_id[32] || cluster[32]
//!                   || orbshot_round u64 LE || official_round u64 LE
//!                   || rules_hash[32] || vrf_output[32])
//! block(k) = SHA256(seed || k u32 LE), k = 0, 1, ...; eight u32 LE words each
//! ```
//! Partial Fisher–Yates over `[0..81)`: for `i` in `0..25`, `range = 81 - i`,
//! `limit = floor(2^32 / range) * range`; draw words until `x < limit`, then
//! swap `cells[i]` with `cells[i + x % range]`. Official tile `i` maps to
//! `cells[i]`; the remaining 56 cells are unmapped. At most [`MAX_WORDS`]
//! words are consumed; exhaustion fails closed and never re-seeds.

use crate::{Sha256, CELLS, NO_CELL};

pub const MAP_VERSION: u8 = 1;
pub const DOMAIN: &[u8] = b"orbshot:ore-map:v1";
pub const TILES: usize = 25;
pub const MAX_WORDS: u32 = 512;
/// All 25 tile bits.
pub const TILE_MASK: u32 = (1 << TILES) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MapInput<'a> {
    pub program_id: &'a [u8; 32],
    pub cluster: &'a [u8; 32],
    pub orbshot_round: u64,
    pub official_round: u64,
    pub rules_hash: &'a [u8; 32],
    pub vrf_output: &'a [u8; 32],
}

pub fn seed<H: Sha256>(m: &MapInput) -> [u8; 32] {
    H::hashv(&[
        DOMAIN,
        m.program_id,
        m.cluster,
        &m.orbshot_round.to_le_bytes(),
        &m.official_round.to_le_bytes(),
        m.rules_hash,
        m.vrf_output,
    ])
}

/// `map[i]` = Orbshot cell for official tile `i`. `None` only if the
/// rejection bound is exhausted.
pub fn map_from_seed<H: Sha256>(seed: &[u8; 32]) -> Option<[u8; TILES]> {
    let mut cells = [0u8; CELLS as usize];
    for (i, c) in cells.iter_mut().enumerate() {
        *c = i as u8;
    }
    let (mut block, mut counter, mut word, mut used) = ([0u8; 32], 0u32, 8usize, 0u32);
    for i in 0..TILES {
        let range = CELLS as u64 - i as u64;
        let limit = ((1u64 << 32) / range) * range;
        let j = loop {
            if used >= MAX_WORDS {
                return None;
            }
            if word == 8 {
                block = H::hashv(&[seed, &counter.to_le_bytes()]);
                counter += 1;
                word = 0;
            }
            let o = word * 4;
            let x = u32::from_le_bytes([block[o], block[o + 1], block[o + 2], block[o + 3]]) as u64;
            word += 1;
            used += 1;
            if x < limit {
                break i + (x % range) as usize;
            }
        };
        cells.swap(i, j);
    }
    let mut out = [0u8; TILES];
    out.copy_from_slice(&cells[..TILES]);
    Some(out)
}

pub fn map<H: Sha256>(m: &MapInput) -> Option<[u8; TILES]> {
    map_from_seed::<H>(&seed::<H>(m))
}

/// Bit `i` set iff the cell mapped to tile `i` is among `cells`
/// (`NO_CELL` slots ignored). Every mapped pick receives its full unit; no
/// truncation to the lowest tile IDs.
pub fn mask(map: &[u8; TILES], cells: &[u8]) -> u32 {
    let mut m = 0u32;
    for (i, &mc) in map.iter().enumerate() {
        if cells.iter().any(|&c| c != NO_CELL && c == mc) {
            m |= 1 << i;
        }
    }
    m
}

/// Inverse lookup: tile for a cell, if mapped.
pub fn tile_of(map: &[u8; TILES], cell: u8) -> Option<usize> {
    map.iter().position(|&c| c == cell)
}

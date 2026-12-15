//! ORB-ENG-003 §6.5 candidate wire format **v1-draft** for the 25-of-81 ORE
//! tile mapping, the deploy-mask derivation and the integer ledger identities
//! of §4.
//!
//! The PRD's companion `orbshot_mainnet_reference.py` (which pins the exact
//! bytes) is missing from the repository, so this file *defines* a candidate
//! that follows every rule the PRD states; it must be reconciled with the
//! reference (or re-versioned) before production. The Python model in
//! `prototypes/reference/` is an independent implementation of the same text
//! and is checked against this crate through golden vectors.
//!
//! Seed material (all fixed width, little-endian integers):
//! ```text
//! seed = SHA256( "orbshot:ore-map:v1"            (18 bytes, no length prefix)
//!              || program_id      [32]
//!              || genesis_hash    [32]
//!              || orbshot_round   u64 LE
//!              || official_round  u64 LE
//!              || rules_hash      [32]
//!              || vrf_output      [32] )
//! block(k) = SHA256( seed || k as u32 LE ),  k = 0, 1, ...
//! words    = each block split into eight u32 LE words, consumed in order
//! ```
//! Partial Fisher–Yates over `cells = [0, 1, ..., 80]`: for `i` in `0..25`,
//! `range = 81 - i`, `limit = floor(2^32 / range) * range` (computed in u64);
//! draw words until `x < limit`, then `j = i + x % range`, swap
//! `cells[i], cells[j]`. Official tile `i` maps to `cells[i]`.
//! At most [`MAX_WORDS`] words are consumed; exceeding it fails closed
//! (`None`), never re-seeds.

#![no_std]

pub const DOMAIN: &[u8] = b"orbshot:ore-map:v1";
pub const CELLS: u8 = 81;
pub const TILES: usize = 25;
pub const MAX_SELECTIONS: usize = 5;
pub const NO_CELL: u8 = 255;
/// Bound on consumed u32 words (64 blocks). The expected use is ~25.3 words;
/// the probability of needing more than 512 is far below 2^-128.
pub const MAX_WORDS: u32 = 512;

/// SHA-256 over concatenated slices. Programs pass the `sol_sha256` syscall;
/// host code passes `sha2`.
pub trait Sha256 {
    fn hashv(parts: &[&[u8]]) -> [u8; 32];
}

#[cfg(any(test, feature = "host-sha"))]
pub struct HostSha;
#[cfg(any(test, feature = "host-sha"))]
impl Sha256 for HostSha {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        use sha2::Digest;
        let mut h = sha2::Sha256::new();
        for p in parts {
            h.update(p);
        }
        h.finalize().into()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MapInput<'a> {
    pub program_id: &'a [u8; 32],
    pub genesis_hash: &'a [u8; 32],
    pub orbshot_round: u64,
    pub official_round: u64,
    pub rules_hash: &'a [u8; 32],
    pub vrf_output: &'a [u8; 32],
}

pub fn seed<H: Sha256>(m: &MapInput) -> [u8; 32] {
    H::hashv(&[
        DOMAIN,
        m.program_id,
        m.genesis_hash,
        &m.orbshot_round.to_le_bytes(),
        &m.official_round.to_le_bytes(),
        m.rules_hash,
        m.vrf_output,
    ])
}

struct Stream<'s> {
    seed: &'s [u8; 32],
    block: [u8; 32],
    counter: u32,
    word: usize,
    used: u32,
}

impl Stream<'_> {
    fn next<H: Sha256>(&mut self) -> Option<u32> {
        if self.used >= MAX_WORDS {
            return None;
        }
        if self.word == 8 {
            self.block = H::hashv(&[self.seed, &self.counter.to_le_bytes()]);
            self.counter += 1;
            self.word = 0;
        }
        let o = self.word * 4;
        let w = u32::from_le_bytes([self.block[o], self.block[o + 1], self.block[o + 2], self.block[o + 3]]);
        self.word += 1;
        self.used += 1;
        Some(w)
    }
}

/// `map[i]` = Orbshot cell (0..=80) for official ORE tile `i`. `None` only if
/// the rejection bound is exhausted (fail closed).
pub fn map_from_seed<H: Sha256>(seed: &[u8; 32]) -> Option<[u8; TILES]> {
    let mut cells = [0u8; CELLS as usize];
    let mut c = 0u8;
    while c < CELLS {
        cells[c as usize] = c;
        c += 1;
    }
    let mut s = Stream { seed, block: [0; 32], counter: 0, word: 8, used: 0 };
    for i in 0..TILES {
        let range = (CELLS as u64) - i as u64;
        let limit = ((1u64 << 32) / range) * range;
        let j = loop {
            let x = s.next::<H>()? as u64;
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionError {
    TooMany,
    OutOfRange,
    Duplicate,
}

/// Validate up to five selected cells (`NO_CELL` = empty slot, must be
/// trailing-agnostic: any position may be empty). Returns the count.
pub fn validate_selection(cells: &[u8; MAX_SELECTIONS]) -> Result<usize, SelectionError> {
    let mut seen = [false; CELLS as usize];
    let mut n = 0;
    for &c in cells {
        if c == NO_CELL {
            continue;
        }
        if c >= CELLS {
            return Err(SelectionError::OutOfRange);
        }
        if seen[c as usize] {
            return Err(SelectionError::Duplicate);
        }
        seen[c as usize] = true;
        n += 1;
    }
    if n > MAX_SELECTIONS {
        return Err(SelectionError::TooMany);
    }
    Ok(n)
}

/// Bit `i` set iff the cell mapped to official tile `i` is selected.
/// Only the low 25 bits can be set. Selection must already be validated.
pub fn mask(map: &[u8; TILES], cells: &[u8; MAX_SELECTIONS]) -> u32 {
    let mut m = 0u32;
    for (i, &mc) in map.iter().enumerate() {
        for &c in cells {
            if c != NO_CELL && c == mc {
                m |= 1 << i;
            }
        }
    }
    m
}

// ------------------------------------------------------------------ ledger

/// §4 mining position: `A = U + X` at terminal, entitlement `U + recovered`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct MiningPosition {
    /// Authorized reserve A (lamports), `A <= 5p`.
    pub reserve: u64,
    /// Fixed lamports per mapped selected tile.
    pub per_tile: u64,
    /// Actual confirmed deployed X (from the official position delta).
    pub deployed: u64,
    /// Actual SOL returned by the official protocol (after its fees).
    pub recovered: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LedgerError {
    ReserveTooLarge,
    DeployedExceedsReserve,
    Overflow,
}

impl MiningPosition {
    pub fn new(reserve: u64, per_tile: u64) -> Result<Self, LedgerError> {
        let cap = per_tile.checked_mul(MAX_SELECTIONS as u64).ok_or(LedgerError::Overflow)?;
        if reserve > cap {
            return Err(LedgerError::ReserveTooLarge);
        }
        Ok(Self { reserve, per_tile, deployed: 0, recovered: 0 })
    }
    /// Requested lamports for a mask, capped by the reserve in whole tiles.
    pub fn affordable_tiles(&self, mask: u32) -> u32 {
        let want = (mask & 0x01FF_FFFF).count_ones() as u64;
        let can = if self.per_tile == 0 { 0 } else { self.reserve / self.per_tile };
        want.min(can) as u32
    }
    /// Record the *actual* deployed amount observed from the official position.
    pub fn confirm_deployed(&mut self, actual: u64) -> Result<(), LedgerError> {
        if actual > self.reserve {
            return Err(LedgerError::DeployedExceedsReserve);
        }
        self.deployed = actual;
        Ok(())
    }
    pub fn unused(&self) -> u64 {
        self.reserve - self.deployed
    }
    pub fn sol_entitlement(&self) -> Result<u64, LedgerError> {
        self.unused().checked_add(self.recovered).ok_or(LedgerError::Overflow)
    }
}

/// Market: `N × D = no-shot refunds + winner pool`; ties split in seat order
/// (the first `pool % winners` winners get one extra lamport).
pub fn market_payouts(n: u32, d: u64, no_shot: u32, winners: u32, seat_rank: u32) -> Option<u64> {
    let total = (n as u64).checked_mul(d)?;
    let refunds = (no_shot as u64).checked_mul(d)?;
    let pool = total.checked_sub(refunds)?;
    if winners == 0 || seat_rank >= winners {
        return Some(0);
    }
    let base = pool / winners as u64;
    let dust = pool % winners as u64;
    Some(base + if (seat_rank as u64) < dust { 1 } else { 0 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn input<'a>(p: &'a [u8; 32], g: &'a [u8; 32], r: &'a [u8; 32], v: &'a [u8; 32], a: u64, b: u64) -> MapInput<'a> {
        MapInput { program_id: p, genesis_hash: g, orbshot_round: a, official_round: b, rules_hash: r, vrf_output: v }
    }

    #[test]
    fn rejection_limits_are_exact() {
        for i in 0..25u64 {
            let range = 81 - i;
            let limit = ((1u64 << 32) / range) * range;
            assert_eq!(limit % range, 0);
            assert!((1u64 << 32) - limit < range);
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(10_000))]
        #[test]
        fn map_is_25_distinct_in_range(p in any::<[u8;32]>(), v in any::<[u8;32]>(), a in any::<u64>(), b in any::<u64>()) {
            let g = [7u8; 32]; let r = [9u8; 32];
            let m = map::<HostSha>(&input(&p, &g, &r, &v, a, b)).unwrap();
            let mut seen = [false; 81];
            for c in m { prop_assert!(c < 81); prop_assert!(!seen[c as usize]); seen[c as usize] = true; }
        }

        #[test]
        fn mask_matches_definition(v in any::<[u8;32]>(), picks in proptest::collection::btree_set(0u8..81, 0..=5)) {
            let p=[1u8;32]; let g=[2u8;32]; let r=[3u8;32];
            let m = map::<HostSha>(&input(&p,&g,&r,&v,1,2)).unwrap();
            let mut cells = [NO_CELL; 5];
            for (k, c) in picks.iter().enumerate() { cells[k] = *c; }
            prop_assert_eq!(validate_selection(&cells).unwrap(), picks.len());
            let mk = mask(&m, &cells);
            prop_assert_eq!(mk & !0x01FF_FFFF, 0);
            for i in 0..25 { prop_assert_eq!((mk >> i) & 1 == 1, picks.contains(&m[i])); }
            prop_assert!(mk.count_ones() as usize <= picks.len());
        }

        #[test]
        fn mining_conservation(p in 1u64..1_000_000_000, k in 0u64..=5, tiles in 0u32..=5, ret_bps in 0u64..=20_000) {
            let a = p * k;
            let mut pos = MiningPosition::new(a, p).unwrap();
            let mask = (1u32 << tiles) - 1;
            let x = pos.affordable_tiles(mask) as u64 * p;
            pos.confirm_deployed(x).unwrap();
            pos.recovered = (x as u128 * ret_bps as u128 / 10_000) as u64;
            prop_assert_eq!(pos.unused() + pos.deployed, a);              // A = U + X
            prop_assert_eq!(pos.sol_entitlement().unwrap(), pos.unused() + pos.recovered);
        }

        #[test]
        fn market_conservation(n in 1u32..=20, d in 1u64..10_000_000_000, no_shot_raw in 0u32..=20, winners_raw in 0u32..=20) {
            let no_shot = no_shot_raw.min(n);
            let winners = winners_raw.min(n - no_shot);
            let paid: u64 = (0..winners).map(|r| market_payouts(n, d, no_shot, winners, r).unwrap()).sum();
            let refunds = no_shot as u64 * d;
            if winners > 0 { prop_assert_eq!(paid + refunds, n as u64 * d); }
        }
    }

    #[test]
    fn reserve_cap_and_deploy_bound() {
        assert_eq!(MiningPosition::new(5 * 10, 10).unwrap().reserve, 50);
        assert_eq!(MiningPosition::new(51, 10), Err(LedgerError::ReserveTooLarge));
        let mut p = MiningPosition::new(30, 10).unwrap();
        assert_eq!(p.affordable_tiles(0b11111), 3);
        assert_eq!(p.confirm_deployed(31), Err(LedgerError::DeployedExceedsReserve));
    }

    #[test]
    fn selection_rules() {
        assert_eq!(validate_selection(&[NO_CELL; 5]), Ok(0));
        assert_eq!(validate_selection(&[1, 2, 3, 4, 80]), Ok(5));
        assert_eq!(validate_selection(&[1, 1, NO_CELL, NO_CELL, NO_CELL]), Err(SelectionError::Duplicate));
        assert_eq!(validate_selection(&[81, NO_CELL, NO_CELL, NO_CELL, NO_CELL]), Err(SelectionError::OutOfRange));
    }

    /// Golden vectors shared with prototypes/reference/mapping_reference.py.
    #[test]
    fn golden_vectors_match_python_reference() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../reference/mapping_vectors.json");
        let Ok(text) = std::fs::read_to_string(path) else {
            panic!("generate with: python3 -I prototypes/reference/mapping_reference.py --write");
        };
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        let hex32 = |s: &str| -> [u8; 32] {
            let mut o = [0u8; 32];
            for i in 0..32 { o[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap(); }
            o
        };
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() >= 16);
        for c in cases {
            let (p, g, r, e) = (hex32(c["program_id"].as_str().unwrap()), hex32(c["genesis_hash"].as_str().unwrap()), hex32(c["rules_hash"].as_str().unwrap()), hex32(c["vrf_output"].as_str().unwrap()));
            let mi = input(&p, &g, &r, &e, c["orbshot_round"].as_u64().unwrap(), c["official_round"].as_u64().unwrap());
            let s = seed::<HostSha>(&mi);
            assert_eq!(s, hex32(c["seed"].as_str().unwrap()));
            let m = map::<HostSha>(&mi).unwrap();
            let want: std::vec::Vec<u8> = c["map"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect();
            assert_eq!(m.to_vec(), want);
            let mut cells = [NO_CELL; 5];
            for (k, x) in c["selection"].as_array().unwrap().iter().enumerate() { cells[k] = x.as_u64().unwrap() as u8; }
            assert_eq!(mask(&m, &cells) as u64, c["mask"].as_u64().unwrap());
        }
    }
}

#[cfg(test)]
extern crate std;

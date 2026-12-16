//! Deterministic scoring and payout math (PRD §3). Integer-only, checked.
//! Division truncates toward zero (Rust i128 `/`), matching the v1 program,
//! TS BigInt and `fixtures/reference_model.py` byte for byte.

use crate::{Result, SpecError, CELLS, GRID, MAX_MARKET_SHOTS, MAX_SEATS};

pub const R: i128 = 1_000_000_000;
pub const U: i128 = 1_000_000;
pub const CENTER: i64 = 4;
pub const MAX_PRICE: i64 = 1_000_000_000_000_000;
pub const MIN_STEP_PPB: u64 = 5_000;
pub const MAX_STEP_PPB: u64 = 2_000_000;

/// `trunc((close - open) * R * U / (open * step_ppb))` in micro-cells.
pub fn coordinate(open: i64, close: i64, step_ppb: u64) -> Result<i64> {
    if !(0 < open && open <= MAX_PRICE && 0 < close && close <= MAX_PRICE) {
        return Err(SpecError::InvalidPrice);
    }
    if !(MIN_STEP_PPB..=MAX_STEP_PPB).contains(&step_ppb) {
        return Err(SpecError::InvalidStep);
    }
    let open = open as i128;
    let delta = close as i128 - open;
    if delta.abs() > open {
        return Err(SpecError::InvalidPrice);
    }
    let num = delta.checked_mul(R * U).ok_or(SpecError::Overflow)?;
    let den = open
        .checked_mul(step_ppb as i128)
        .ok_or(SpecError::Overflow)?;
    // Truncation toward zero, exactly `num / den` (den > 0 here).
    let q = div_u128(num.unsigned_abs(), den as u128).ok_or(SpecError::Overflow)?;
    let q = i128::try_from(q).map_err(|_| SpecError::Overflow)?;
    i64::try_from(if num < 0 { -q } else { q }).map_err(|_| SpecError::Overflow)
}

/// Truncating unsigned 128-bit division by shift-and-subtract; `None` for a
/// zero divisor. Bit-for-bit equal to `n / d` (tested against it). Used
/// instead of `/` so the SBF image carries no compiler-builtins u128
/// division routine (~5 KiB of ProgramData rent).
#[inline(never)]
pub fn div_u128(n: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    if n < d {
        return Some(0);
    }
    let shift = d.leading_zeros() - n.leading_zeros();
    let (mut d, mut r, mut q) = (d << shift, n, 0u128);
    for _ in 0..=shift {
        q <<= 1;
        if r >= d {
            r -= d;
            q |= 1;
        }
        d >>= 1;
    }
    Some(q)
}

/// `|close - open| / open <= max_abs_return_ppb / R`.
pub fn within_return_bound(open: i64, close: i64, max_abs_return_ppb: u64) -> bool {
    let delta = (close as i128 - open as i128).abs();
    delta * R <= open as i128 * max_abs_return_ppb as i128
}

/// Centre of a 0-based row-major cell in micro-cells; cell 40 is (0, 0).
pub fn cell_center(cell: u8) -> Result<(i64, i64)> {
    if cell >= CELLS {
        return Err(SpecError::InvalidCell);
    }
    let col = (cell % GRID) as i64;
    let row = (cell / GRID) as i64;
    Ok(((col - CENTER) * U as i64, (CENTER - row) * U as i64))
}

/// Canonical market shot list: 1–2 cells, each < 81, strictly ascending.
pub fn validate_cells(cells: &[u8]) -> Result<()> {
    if cells.is_empty() || cells.len() > MAX_MARKET_SHOTS {
        return Err(SpecError::InvalidShotCount);
    }
    if cells.iter().any(|&c| c >= CELLS) {
        return Err(SpecError::InvalidCell);
    }
    if cells.len() == 2 {
        if cells[0] == cells[1] {
            return Err(SpecError::DuplicateCell);
        }
        if cells[0] > cells[1] {
            return Err(SpecError::InvalidCell);
        }
    }
    Ok(())
}

pub fn cell_score(cell: u8, x: i64, y: i64) -> Result<u64> {
    let (cx, cy) = cell_center(cell)?;
    let dx = (cx as i128 - x as i128).unsigned_abs();
    let dy = (cy as i128 - y as i128).unsigned_abs();
    u64::try_from(dx + dy).map_err(|_| SpecError::Overflow)
}

/// Lowest score over the market picks only. Extras never score.
pub fn entry_score(cells: &[u8], x: i64, y: i64) -> Result<u64> {
    validate_cells(cells)?;
    let mut best = u64::MAX;
    for &c in cells {
        best = best.min(cell_score(c, x, y)?);
    }
    Ok(best)
}

/// Order-independent running winner set.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WinnerSet {
    pub best_score: Option<u64>,
    pub winner_bitmap: u32,
}

impl WinnerSet {
    pub fn fold(self, seat: u8, score: u64) -> Self {
        let bit = 1u32 << seat;
        match self.best_score {
            Some(best) if score > best => self,
            Some(best) if score == best => Self {
                best_score: Some(best),
                winner_bitmap: self.winner_bitmap | bit,
            },
            _ => Self {
                best_score: Some(score),
                winner_bitmap: bit,
            },
        }
    }
}

pub fn low_mask(count: u8) -> u32 {
    if count >= 32 {
        u32::MAX
    } else {
        (1u32 << count) - 1
    }
}

/// Lamports owed to `seat` of a finalized round. `funded` is the roster
/// bitmap (seats need not be contiguous in v2). Invalid (no-shot) seat:
/// `entry`. Winner: `pool / W`, plus one lamport for each of the first
/// `pool % W` winners by ascending seat. Valid non-winner: 0.
pub fn finalized_entitlement(
    seat: u8,
    funded: u32,
    entry_lamports: u64,
    valid: u32,
    winners: u32,
) -> Result<u64> {
    if seat >= MAX_SEATS || funded & !low_mask(MAX_SEATS) != 0 {
        return Err(SpecError::InvalidRoster);
    }
    let bit = 1u32 << seat;
    if funded & bit == 0 || valid & !funded != 0 || winners & !valid != 0 || winners == 0 {
        return Err(SpecError::InvalidRoster);
    }
    if valid & bit == 0 {
        return Ok(entry_lamports);
    }
    if winners & bit == 0 {
        return Ok(0);
    }
    let pool = (valid.count_ones() as u64)
        .checked_mul(entry_lamports)
        .ok_or(SpecError::Overflow)?;
    let w = winners.count_ones() as u64;
    let (q, r) = (pool / w, pool % w);
    let rank = (winners & (bit - 1)).count_ones() as u64;
    Ok(q + u64::from(rank < r))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PRD A05: 5 paid, 1 no-shot, 3 winners.
    #[test]
    fn a05_five_paid_one_noshot_three_winners() {
        let funded = 0b11111;
        let valid = 0b11110; // seat 0 has no shot
        let winners = 0b10110; // seats 1, 2, 4
        let e = 100_000_000;
        let got: std::vec::Vec<u64> = (0..5)
            .map(|s| finalized_entitlement(s, funded, e, valid, winners).unwrap())
            .collect();
        assert_eq!(got, [100_000_000, 133_333_334, 133_333_333, 0, 133_333_333]);
        assert_eq!(got.iter().sum::<u64>(), 500_000_000);
    }

    #[test]
    fn sparse_roster_is_supported() {
        // seats 2, 7, 19 funded; 7 and 19 tie.
        let funded = (1 << 2) | (1 << 7) | (1 << 19);
        let v = funded;
        let w = (1 << 7) | (1 << 19);
        let e = 100_000_000;
        assert_eq!(
            finalized_entitlement(7, funded, e, v, w).unwrap(),
            150_000_000
        );
        assert_eq!(
            finalized_entitlement(19, funded, e, v, w).unwrap(),
            150_000_000
        );
        assert_eq!(finalized_entitlement(2, funded, e, v, w).unwrap(), 0);
        assert!(finalized_entitlement(3, funded, e, v, w).is_err());
    }
}

#[cfg(test)]
mod div_tests {
    use super::*;

    #[test]
    fn div_u128_matches_native_division() {
        // Edge cases plus a deterministic xorshift sweep over all magnitudes.
        let edge = [
            0u128,
            1,
            2,
            3,
            7,
            10,
            u64::MAX as u128,
            (u64::MAX as u128) + 1,
            u128::MAX - 1,
            u128::MAX,
            1 << 127,
            (1 << 127) - 1,
        ];
        for &n in &edge {
            for &d in &edge {
                assert_eq!(div_u128(n, d), n.checked_div(d), "{n} / {d}");
            }
        }
        let mut s = 0x9E37_79B9_7F4A_7C15_u64;
        let mut next = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s
        };
        for i in 0..200_000u32 {
            let n = ((next() as u128) << 64 | next() as u128) >> (i % 128);
            let d = ((next() as u128) << 64 | next() as u128) >> ((i / 7) % 128);
            assert_eq!(div_u128(n, d), n.checked_div(d), "{n} / {d}");
        }
    }

    #[test]
    fn coordinate_matches_reference_i128_division() {
        let reference = |open: i64, close: i64, step: u64| -> i128 {
            ((close as i128 - open as i128) * R * U) / (open as i128 * step as i128)
        };
        let mut s = 0x2545_F491_4F6C_DD1D_u64;
        let mut next = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s
        };
        for _ in 0..100_000 {
            let open = (next() % MAX_PRICE as u64) as i64 + 1;
            let close = (open as i128 + ((next() % (2 * open as u64 + 1)) as i128 - open as i128))
                .clamp(1, MAX_PRICE as i128) as i64;
            let step = MIN_STEP_PPB + next() % (MAX_STEP_PPB - MIN_STEP_PPB + 1);
            match coordinate(open, close, step) {
                Ok(v) => assert_eq!(v as i128, reference(open, close, step)),
                Err(e) => {
                    let r = reference(open, close, step);
                    assert!(
                        i64::try_from(r).is_err()
                            || (close as i128 - open as i128).abs() > open as i128,
                        "{e:?} for {open} {close} {step}"
                    );
                }
            }
        }
    }
}

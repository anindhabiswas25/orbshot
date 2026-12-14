//! Deterministic scoring and payout math (PRD §9.1, §10.1).
//!
//! Integer-only, checked arithmetic. Division truncates toward zero (Rust
//! i128 `/`), matching TS BigInt and fixtures/reference_model.py. Must give
//! byte-identical results to both; see tests/vectors.rs.

use crate::errors::OrbshotError;

pub const R: i128 = 1_000_000_000; // parts per billion
pub const U: i128 = 1_000_000; // micro-cells per cell
pub const GRID: u8 = 9;
pub const CELLS: u8 = GRID * GRID;
pub const CENTER: i64 = 4;
pub const MAX_PRICE: i64 = 1_000_000_000_000_000; // 10^15
pub const MIN_STEP_PPB: u64 = 5_000;
pub const MAX_STEP_PPB: u64 = 2_000_000;
pub const MAX_SHOTS: usize = 2;
pub const MAX_SEATS: u8 = 20;

type Result<T> = core::result::Result<T, OrbshotError>;

/// Orb coordinate on one axis in micro-cells:
/// `trunc((close - open) * R * U / (open * step_ppb))`.
pub fn coordinate(open: i64, close: i64, step_ppb: u64) -> Result<i64> {
    if !(0 < open && open <= MAX_PRICE && 0 < close && close <= MAX_PRICE) {
        return Err(OrbshotError::InvalidPrice);
    }
    if !(MIN_STEP_PPB..=MAX_STEP_PPB).contains(&step_ppb) {
        return Err(OrbshotError::InvalidStep);
    }
    let open = open as i128;
    let delta = close as i128 - open;
    if delta.abs() > open {
        return Err(OrbshotError::InvalidPrice); // v1 max absolute return 100%
    }
    let num = delta
        .checked_mul(R * U)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    let den = open
        .checked_mul(step_ppb as i128)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    i64::try_from(num / den).map_err(|_| OrbshotError::ArithmeticOverflow)
}

/// Center of a 0-based row-major cell, in micro-cells. Cell 40 is (0, 0).
pub fn cell_center(cell: u8) -> Result<(i64, i64)> {
    if cell >= CELLS {
        return Err(OrbshotError::InvalidCell);
    }
    let col = (cell % GRID) as i64;
    let row = (cell / GRID) as i64;
    Ok(((col - CENTER) * U as i64, (CENTER - row) * U as i64))
}

/// Canonical shot list: 1–2 cells, each < 81, strictly ascending.
pub fn validate_cells(cells: &[u8]) -> Result<()> {
    if cells.is_empty() || cells.len() > MAX_SHOTS {
        return Err(OrbshotError::InvalidShotCount);
    }
    if cells.iter().any(|&c| c >= CELLS) {
        return Err(OrbshotError::InvalidCell);
    }
    if cells.len() == 2 {
        if cells[0] == cells[1] {
            return Err(OrbshotError::DuplicateCell);
        }
        if cells[0] > cells[1] {
            return Err(OrbshotError::InvalidCell);
        }
    }
    Ok(())
}

/// Normalized Manhattan distance from a cell center to (x, y), micro-cells.
pub fn cell_score(cell: u8, x: i64, y: i64) -> Result<u64> {
    let (cx, cy) = cell_center(cell)?;
    let dx = (cx as i128 - x as i128).unsigned_abs();
    let dy = (cy as i128 - y as i128).unsigned_abs();
    u64::try_from(dx + dy).map_err(|_| OrbshotError::ArithmeticOverflow)
}

/// Best (lowest) score over a wallet's canonical shot list.
pub fn entry_score(cells: &[u8], x: i64, y: i64) -> Result<u64> {
    validate_cells(cells)?;
    let mut best = u64::MAX;
    for &c in cells {
        best = best.min(cell_score(c, x, y)?);
    }
    Ok(best)
}

/// Running winner set, updated one scored seat at a time in any order
/// (PRD §8.2 `score_entry`): smaller score replaces, equal adds, larger
/// leaves unchanged. Order-independent by construction.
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

/// Lamports owed to `seat` in a finalized round (PRD §9.1), derived from
/// immutable round fields at claim time.
///
/// Invalid (no-shot) seat: `entry`. Winner: `pool / W`, plus 1 lamport for the
/// first `pool % W` winners by ascending seat. Valid non-winner: 0.
pub fn finalized_entitlement(
    seat: u8,
    entry_count: u8,
    entry_lamports: u64,
    valid_bitmap: u32,
    winner_bitmap: u32,
) -> Result<u64> {
    if seat >= entry_count || entry_count > MAX_SEATS {
        return Err(OrbshotError::InvalidRoster);
    }
    let seat_mask = low_mask(entry_count);
    if valid_bitmap & !seat_mask != 0
        || winner_bitmap & !valid_bitmap != 0
        || winner_bitmap == 0
    {
        return Err(OrbshotError::InvalidRoster);
    }
    let bit = 1u32 << seat;
    if valid_bitmap & bit == 0 {
        return Ok(entry_lamports);
    }
    if winner_bitmap & bit == 0 {
        return Ok(0);
    }
    let pool = (valid_bitmap.count_ones() as u64)
        .checked_mul(entry_lamports)
        .ok_or(OrbshotError::ArithmeticOverflow)?;
    let w = winner_bitmap.count_ones() as u64;
    let (q, r) = (pool / w, pool % w);
    let rank = (winner_bitmap & (bit - 1)).count_ones() as u64; // winners before this seat
    Ok(q + u64::from(rank < r))
}

/// Every seat in a cancelled round is refunded its deposit.
pub fn cancelled_entitlement(entry_lamports: u64) -> u64 {
    entry_lamports
}

pub fn low_mask(count: u8) -> u32 {
    if count >= 32 {
        u32::MAX
    } else {
        (1u32 << count) - 1
    }
}

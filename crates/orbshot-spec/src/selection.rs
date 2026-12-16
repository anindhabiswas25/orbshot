//! Selection groups (PRD §3, §4.1).
//!
//! A wallet holds up to two market shots and up to `k` mining-only extras,
//! where `k` (0..=3) is frozen at signing. Rules:
//!
//! * market picks are unique and sorted ascending; extras likewise, separately
//!   (no sorting across groups);
//! * every choice in the wallet is distinct across both groups;
//! * extras require both market shots. A revision that keeps fewer than two
//!   market shots clears the extras in the same revision ([`normalize`]);
//! * more extras than authorized are rejected.
//!
//! Wire form: `market[2]`, `extras[3]`, each slot a cell or [`NO_CELL`],
//! populated slots first.

use crate::{SpecError, CELLS, MAX_EXTRAS, MAX_MARKET_SHOTS, NO_CELL};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Selection {
    pub market: [u8; MAX_MARKET_SHOTS],
    pub extras: [u8; MAX_EXTRAS],
}

impl Selection {
    pub const EMPTY: Self = Self {
        market: [NO_CELL; MAX_MARKET_SHOTS],
        extras: [NO_CELL; MAX_EXTRAS],
    };

    pub fn market_count(&self) -> usize {
        self.market.iter().take_while(|&&c| c != NO_CELL).count()
    }
    pub fn extra_count(&self) -> usize {
        self.extras.iter().take_while(|&&c| c != NO_CELL).count()
    }
    pub fn market_cells(&self) -> &[u8] {
        &self.market[..self.market_count()]
    }
    pub fn extra_cells(&self) -> &[u8] {
        &self.extras[..self.extra_count()]
    }
    /// All authorized cells: market then extras, for the mining mask.
    pub fn all_cells(&self) -> [u8; MAX_MARKET_SHOTS + MAX_EXTRAS] {
        let mut out = [NO_CELL; MAX_MARKET_SHOTS + MAX_EXTRAS];
        out[..MAX_MARKET_SHOTS].copy_from_slice(&self.market);
        out[MAX_MARKET_SHOTS..].copy_from_slice(&self.extras);
        out
    }
}

/// One group: populated prefix, then only `NO_CELL`; strictly ascending, in range.
fn check_group(g: &[u8]) -> Result<usize, SpecError> {
    let n = g.iter().take_while(|&&c| c != NO_CELL).count();
    if g[n..].iter().any(|&c| c != NO_CELL) {
        return Err(SpecError::InvalidSelection);
    }
    for i in 0..n {
        if g[i] >= CELLS {
            return Err(SpecError::InvalidCell);
        }
        if i > 0 && g[i - 1] >= g[i] {
            return Err(if g[i - 1] == g[i] {
                SpecError::DuplicateCell
            } else {
                SpecError::InvalidSelection
            });
        }
    }
    Ok(n)
}

/// Clear extras when fewer than two market shots remain (PRD §4.1).
pub fn normalize(mut s: Selection) -> Selection {
    if s.market_count() < MAX_MARKET_SHOTS {
        s.extras = [NO_CELL; MAX_EXTRAS];
    }
    s
}

/// Validate a normalized selection against the authorized extras count `k`.
/// An empty selection is valid (it is a no-shot wallet if still empty at t12).
pub fn validate(s: &Selection, k: u8) -> Result<(usize, usize), SpecError> {
    if k as usize > MAX_EXTRAS {
        return Err(SpecError::InvalidSelection);
    }
    let m = check_group(&s.market)?;
    let e = check_group(&s.extras)?;
    if e > k as usize || (e > 0 && m < MAX_MARKET_SHOTS) {
        return Err(SpecError::InvalidSelection);
    }
    for &x in s.extra_cells() {
        if s.market_cells().contains(&x) {
            return Err(SpecError::DuplicateCell);
        }
    }
    Ok((m, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    const N: u8 = NO_CELL;

    fn sel(m: [u8; 2], e: [u8; 3]) -> Selection {
        Selection {
            market: m,
            extras: e,
        }
    }

    #[test]
    fn rules() {
        assert_eq!(validate(&Selection::EMPTY, 0), Ok((0, 0)));
        assert_eq!(validate(&sel([40, N], [N; 3]), 0), Ok((1, 0)));
        assert_eq!(validate(&sel([3, 40], [1, 2, 80]), 3), Ok((2, 3)));
        // Extras are not sorted with the market group.
        assert_eq!(validate(&sel([50, 60], [1, 2, N]), 2), Ok((2, 2)));
        assert_eq!(
            validate(&sel([3, 40], [1, 2, 80]), 2),
            Err(SpecError::InvalidSelection)
        );
        assert_eq!(
            validate(&sel([40, N], [1, N, N]), 3),
            Err(SpecError::InvalidSelection)
        );
        assert_eq!(
            validate(&sel([40, 3], [N; 3]), 0),
            Err(SpecError::InvalidSelection)
        );
        assert_eq!(
            validate(&sel([3, 3], [N; 3]), 0),
            Err(SpecError::DuplicateCell)
        );
        assert_eq!(
            validate(&sel([3, 40], [40, N, N]), 1),
            Err(SpecError::DuplicateCell)
        );
        assert_eq!(
            validate(&sel([N, 40], [N; 3]), 0),
            Err(SpecError::InvalidSelection)
        );
        assert_eq!(
            validate(&sel([81, N], [N; 3]), 0),
            Err(SpecError::InvalidCell)
        );
        assert_eq!(
            validate(&Selection::EMPTY, 4),
            Err(SpecError::InvalidSelection)
        );
    }

    #[test]
    fn dropping_a_market_shot_clears_extras() {
        let s = normalize(sel([40, N], [1, 2, N]));
        assert_eq!(s.extras, [N; 3]);
        assert_eq!(validate(&s, 3), Ok((1, 0)));
        let keep = normalize(sel([3, 40], [1, N, N]));
        assert_eq!(keep.extras, [1, N, N]);
    }
}

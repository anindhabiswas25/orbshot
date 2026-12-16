//! Package terms (PRD §4.1, proposed `shared-budget-v1`).
//!
//! For `k` authorized extras: `N = 2 + k` distinct cells, mining cap
//! `B = k × extra_unit`, `unit = floor(B / N)`, `dust = B − unit × N`. `N` is
//! frozen at signing. Each mapped pick deploys exactly `unit`; a missing or
//! unmapped pick leaves its share unused; dust is always returned. `k = 0`
//! means no mining, no ORE authority funding and no setup.

use crate::{SpecError, MAX_EXTRAS, MAX_MARKET_SHOTS};

pub const MINING_POLICY_SHARED_BUDGET_V1: u16 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MiningTerms {
    pub extras: u8,
    pub cells: u8,
    pub cap: u64,
    pub unit: u64,
    pub dust: u64,
}

pub fn mining_terms(extras: u8, extra_unit: u64) -> Result<MiningTerms, SpecError> {
    if extras as usize > MAX_EXTRAS {
        return Err(SpecError::InvalidSelection);
    }
    if extras == 0 {
        return Ok(MiningTerms {
            extras: 0,
            cells: MAX_MARKET_SHOTS as u8,
            cap: 0,
            unit: 0,
            dust: 0,
        });
    }
    let cells = MAX_MARKET_SHOTS as u8 + extras;
    let cap = (extras as u64)
        .checked_mul(extra_unit)
        .ok_or(SpecError::Overflow)?;
    let unit = cap / cells as u64;
    Ok(MiningTerms {
        extras,
        cells,
        cap,
        unit,
        dust: cap - unit * cells as u64,
    })
}

/// ORE one-time setup the authority must fund before its first deploy, read
/// from current chain state: miner rent when the miner does not exist, the
/// checkpoint fee when the miner holds none, and the authority's own rent
/// floor when it is empty (returned in full at final settlement). The floor
/// keeps the system-owned authority rent-exempt while ORE's checkpoint pays
/// SOL into it.
/// Highest first-time mining setup ceiling product has approved (lamports).
/// Rules above it are invalid; the actual setup is read from cluster rent at
/// join and only the required amount is reserved.
pub const MAX_APPROVED_SETUP_LAMPORTS: u64 = 8_000_000;

pub fn setup_cost(
    miner_exists: bool,
    miner_checkpoint_fee: u64,
    authority_lamports: u64,
    miner_rent: u64,
    checkpoint_fee: u64,
    authority_floor: u64,
) -> u64 {
    let mut s = 0;
    if !miner_exists {
        s += miner_rent + checkpoint_fee;
    } else if miner_checkpoint_fee == 0 {
        s += checkpoint_fee;
    }
    if authority_lamports == 0 {
        s += authority_floor;
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    const UNIT: u64 = 10_000_000;

    /// PRD §4.1 table and A06 exact caps.
    #[test]
    fn table() {
        let t = |k| mining_terms(k, UNIT).unwrap();
        assert_eq!(
            t(0),
            MiningTerms {
                extras: 0,
                cells: 2,
                cap: 0,
                unit: 0,
                dust: 0
            }
        );
        assert_eq!(
            t(1),
            MiningTerms {
                extras: 1,
                cells: 3,
                cap: 10_000_000,
                unit: 3_333_333,
                dust: 1
            }
        );
        assert_eq!(
            t(2),
            MiningTerms {
                extras: 2,
                cells: 4,
                cap: 20_000_000,
                unit: 5_000_000,
                dust: 0
            }
        );
        assert_eq!(
            t(3),
            MiningTerms {
                extras: 3,
                cells: 5,
                cap: 30_000_000,
                unit: 6_000_000,
                dust: 0
            }
        );
        assert!(mining_terms(4, UNIT).is_err());
    }

    /// PRD §4.1 worked receipt: two of four cells deploy at 0.005 each.
    #[test]
    fn worked_receipt() {
        let t = mining_terms(2, UNIT).unwrap();
        let deployed = 2 * t.unit;
        assert_eq!(t.cap - deployed, 10_000_000);
        // Both tiles lose at the observed 89.1% rate (regression example only).
        let returned = deployed * 891 / 1000;
        assert_eq!(returned, 8_910_000);
        assert_eq!(t.cap - deployed + returned, 18_910_000);
    }

    #[test]
    fn setup() {
        assert_eq!(
            setup_cost(false, 0, 0, 2_266_000, 10_000, 890_880),
            2_276_000 + 890_880
        );
        assert_eq!(
            setup_cost(true, 10_000, 890_880, 2_266_000, 10_000, 890_880),
            0
        );
        assert_eq!(
            setup_cost(true, 0, 890_880, 2_266_000, 10_000, 890_880),
            10_000
        );
    }
}

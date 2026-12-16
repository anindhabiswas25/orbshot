//! ORB-ENG-004 shared specification (`no_std`).
//!
//! Every rule that decides money, eligibility or randomness lives here once
//! and is used by the production program (`programs/orbshot-core`), its
//! tests, and the parity fixtures consumed by the TypeScript SDK and the
//! independent Python reference models. Nothing here touches accounts.
//!
//! | Module | PRD |
//! |---|---|
//! | [`math`] | §3 coordinate, cell centres, score, ties, entitlements |
//! | [`selection`] | §3/§4.1 market and mining-only selection groups |
//! | [`pair`] | §3 VRF caller seed and pair sampling (v1 encoding retained) |
//! | [`map`] | §4.3 25-of-81 ORE tile mapping and deployment masks |
//! | [`package`] | §4.1 package terms: cap, unit, dust |
//! | [`ledger`] | §4.2 identities, §4.4 seat clearance and completion |
//! | [`admission`] | §2.1 admission budget in slots |
//! | [`rules`] | §1.1 rules v2 fixed encoding, hash and launch profile |
//! | [`grant`] | §2.2 wallet-bound admission grant message |

#![no_std]

#[cfg(test)]
extern crate std;

pub mod admission;
pub mod grant;
pub mod ledger;
pub mod map;
pub mod math;
pub mod package;
pub mod pair;
pub mod rules;
pub mod selection;

/// SHA-256 over concatenated slices. The program passes the `sol_sha256`
/// syscall; host code passes [`HostSha`].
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

/// Spec-level failures. The program maps each onto its stable error code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpecError {
    InvalidPrice,
    InvalidStep,
    InvalidCell,
    InvalidShotCount,
    DuplicateCell,
    InvalidSelection,
    InvalidRoster,
    InvalidRules,
    Overflow,
    MapExhausted,
}

pub type Result<T> = core::result::Result<T, SpecError>;

/// Grid and seat constants (frozen for rules v2).
pub const GRID: u8 = 9;
pub const CELLS: u8 = 81;
pub const CENTER_CELL: u8 = 40;
/// Internal roster capacity (state arrays, masks). Not the beta seat limit.
pub const MAX_SEATS: u8 = 20;
/// Private-beta seat limit (rules v3 `max_players`).
pub const BETA_MAX_SEATS: u8 = 5;
/// Fewest funded wallets that may play a paid round.
pub const MIN_PLAYERS: u8 = 2;
/// Fewest valid predictors for a market result; fewer refunds every seat.
pub const MIN_VALID_PREDICTORS: u32 = 2;
pub const MAX_MARKET_SHOTS: usize = 2;
pub const MAX_EXTRAS: usize = 3;
/// Empty slot marker in fixed-width cell arrays.
pub const NO_CELL: u8 = 255;
/// Launch entry: exactly 0.1 SOL.
pub const ENTRY_LAMPORTS: u64 = 100_000_000;
/// Launch mining budget per authorized extra pick: 0.01 SOL.
pub const EXTRA_UNIT_LAMPORTS: u64 = 10_000_000;

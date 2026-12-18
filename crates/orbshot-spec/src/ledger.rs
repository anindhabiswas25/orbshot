//! Ledger identities (PRD §4.2) and the settlement barrier (PRD §4.4).
//!
//! Each component is a per-seat bit marked exactly once by a verified
//! instruction. Cleared seats are *derived* from those bits; no caller ever
//! submits a trusted Boolean.

/// Per-seat component bitmaps of one round (bit = seat).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SeatMasks {
    /// Immutable funded roster.
    pub funded: u32,
    /// Market entitlement paid, or a zero entitlement recorded.
    pub market: u32,
    /// Unused principal and setup returned (or nothing was ever reserved).
    pub release: u32,
    /// Deployment outcome known: deployed with recorded deltas, or skipped.
    pub resolved: u32,
    /// Proven that no ORE position was opened for this seat in this round.
    pub no_deploy: u32,
    /// Official checkpoint verified for the bound ORE round.
    pub checkpoint: u32,
    /// Mining SOL paid (or zero proven) to the wallet.
    pub sol: u32,
    /// Net ORE delivered (or zero proven) to the wallet's token account.
    pub ore: u32,
}

impl SeatMasks {
    /// `seat_clear` of PRD §4.4, for every seat at once.
    pub fn cleared(&self) -> u32 {
        self.funded
            & self.market
            & self.release
            & self.resolved
            & (self.no_deploy | (self.checkpoint & self.sol & self.ore))
    }
    /// Seats that hold a live ORE position (deployed, not yet fully settled).
    pub fn mining_open(&self) -> u32 {
        self.funded & self.resolved & !self.no_deploy & !(self.checkpoint & self.sol & self.ore)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Completion {
    /// Normal: market final, official outcome verified, every seat clear.
    Normal,
    /// Cancellation before any deployment: every seat refunded and clear.
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocker {
    MarketNotTerminal,
    OutcomeUnverified,
    /// The bound official round closed before its outcome was captured:
    /// no verified outcome can ever exist. RECOVERY, never a normal result.
    OutcomeMissing,
    SeatsOutstanding(u32),
    LiabilityOutstanding,
    UnknownEffects,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RoundTotals {
    pub market_terminal: bool,
    pub market_cancelled: bool,
    /// Official outcome captured on chain from the canonical, terminal ORE
    /// round: a winning square, or a verified empty result (no RNG).
    pub outcome_verified: bool,
    /// The canonical ORE round account was already closed when capture was
    /// attempted: evidence is missing (distinct from not-yet-captured).
    pub outcome_missing: bool,
    /// Any seat deployed principal into ORE in this round.
    pub any_deployed: bool,
    pub outstanding_market: u64,
    pub outstanding_mining: u64,
    pub unknown_effects: u32,
}

/// The single program-enforced completion check (PRD §4.4).
pub fn completion(m: &SeatMasks, t: &RoundTotals) -> Result<Completion, Blocker> {
    if !t.market_terminal {
        return Err(Blocker::MarketNotTerminal);
    }
    if t.unknown_effects != 0 {
        return Err(Blocker::UnknownEffects);
    }
    let missing = m.funded & !m.cleared();
    if missing != 0 {
        return Err(Blocker::SeatsOutstanding(missing));
    }
    if t.outstanding_market != 0 || t.outstanding_mining != 0 {
        return Err(Blocker::LiabilityOutstanding);
    }
    if t.market_cancelled && !t.any_deployed {
        return Ok(Completion::Cancelled);
    }
    // Missing evidence is never a verified outcome, even with zero deployments.
    if t.outcome_missing {
        return Err(Blocker::OutcomeMissing);
    }
    if !t.outcome_verified {
        return Err(Blocker::OutcomeUnverified);
    }
    Ok(Completion::Normal)
}

/// `M = prizes paid + refunds paid + outstanding market entitlements`.
pub fn market_identity(
    received: u64,
    prizes_paid: u64,
    refunds_paid: u64,
    outstanding: u64,
) -> bool {
    prizes_paid
        .checked_add(refunds_paid)
        .and_then(|v| v.checked_add(outstanding))
        == Some(received)
}

/// `B + setup_cap = unused principal and setup + actual deployment D + actual setup S`.
pub fn reserve_identity(cap: u64, setup_cap: u64, unused: u64, deployed: u64, setup: u64) -> bool {
    cap.checked_add(setup_cap)
        == unused
            .checked_add(deployed)
            .and_then(|v| v.checked_add(setup))
}

/// `net wallet SOL = market paid + mining paid − entry − B − setup_cap − fees − rent funded + rent returned`.
#[allow(clippy::too_many_arguments)]
pub fn net_wallet_sol(
    market_paid: u64,
    mining_paid: u64,
    entry: u64,
    cap: u64,
    setup_cap: u64,
    fees: u64,
    rent_funded: u64,
    rent_returned: u64,
) -> i128 {
    market_paid as i128 + mining_paid as i128 + rent_returned as i128
        - entry as i128
        - cap as i128
        - setup_cap as i128
        - fees as i128
        - rent_funded as i128
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(f: u32) -> SeatMasks {
        SeatMasks {
            funded: f,
            market: f,
            release: f,
            resolved: f,
            no_deploy: 0,
            checkpoint: f,
            sol: f,
            ore: f,
        }
    }

    /// A19: 19 of 20 paid, last token transfer pending → no results.
    #[test]
    fn a19_last_token_pending_blocks() {
        let f = (1 << 20) - 1;
        let mut m = all(f);
        m.ore &= !(1 << 13);
        let t = RoundTotals {
            market_terminal: true,
            outcome_verified: true,
            any_deployed: true,
            ..Default::default()
        };
        assert_eq!(completion(&m, &t), Err(Blocker::SeatsOutstanding(1 << 13)));
        m.ore |= 1 << 13;
        assert_eq!(completion(&m, &t), Ok(Completion::Normal));
    }

    /// A20 and zero miners: still wait for the bound official outcome.
    #[test]
    fn zero_miners_still_wait_for_outcome() {
        let f = 0b111;
        let m = SeatMasks {
            funded: f,
            market: f,
            release: f,
            resolved: f,
            no_deploy: f,
            ..Default::default()
        };
        let mut t = RoundTotals {
            market_terminal: true,
            ..Default::default()
        };
        assert_eq!(completion(&m, &t), Err(Blocker::OutcomeUnverified));
        t.outcome_verified = true;
        assert_eq!(completion(&m, &t), Ok(Completion::Normal));
    }

    /// A22: cancellation needs no outcome only if nothing deployed.
    #[test]
    fn a22_cancel_paths() {
        let f = 0b11;
        let m = SeatMasks {
            funded: f,
            market: f,
            release: f,
            resolved: f,
            no_deploy: f,
            ..Default::default()
        };
        let t = RoundTotals {
            market_terminal: true,
            market_cancelled: true,
            ..Default::default()
        };
        assert_eq!(completion(&m, &t), Ok(Completion::Cancelled));
        let t2 = RoundTotals {
            any_deployed: true,
            ..t
        };
        assert_eq!(completion(&m, &t2), Err(Blocker::OutcomeUnverified));
    }

    /// Expired board: missing evidence blocks a normal result even when every
    /// seat is clear and nothing was deployed; only an objective pre-deployment
    /// cancellation may still complete.
    #[test]
    fn missing_outcome_is_recovery_not_result() {
        let f = 0b11;
        let m = SeatMasks {
            funded: f,
            market: f,
            release: f,
            resolved: f,
            no_deploy: f,
            ..Default::default()
        };
        let t = RoundTotals {
            market_terminal: true,
            outcome_missing: true,
            ..Default::default()
        };
        assert_eq!(completion(&m, &t), Err(Blocker::OutcomeMissing));
        // A flag combination that claims both is still not a result.
        let both = RoundTotals {
            outcome_verified: true,
            ..t
        };
        assert_eq!(completion(&m, &both), Err(Blocker::OutcomeMissing));
        let deployed = RoundTotals {
            any_deployed: true,
            ..all_clear_missing()
        };
        assert_eq!(completion(&all(f), &deployed), Err(Blocker::OutcomeMissing));
        let cancelled = RoundTotals {
            market_cancelled: true,
            ..t
        };
        assert_eq!(completion(&m, &cancelled), Ok(Completion::Cancelled));
        let cancelled_deployed = RoundTotals {
            market_cancelled: true,
            any_deployed: true,
            ..t
        };
        assert_eq!(
            completion(&all(f), &cancelled_deployed),
            Err(Blocker::OutcomeMissing)
        );
    }

    fn all_clear_missing() -> RoundTotals {
        RoundTotals {
            market_terminal: true,
            outcome_missing: true,
            ..Default::default()
        }
    }

    #[test]
    fn liabilities_block() {
        let m = all(1);
        let t = RoundTotals {
            market_terminal: true,
            outcome_verified: true,
            outstanding_mining: 1,
            ..Default::default()
        };
        assert_eq!(completion(&m, &t), Err(Blocker::LiabilityOutstanding));
    }

    /// PRD §4.1 three-player example: 0.050 reserved = 0.039 released + 0.011 deployed.
    #[test]
    fn three_player_example_identity() {
        let (a_cap, b_cap) = (30_000_000u64, 20_000_000u64);
        let (a_dep, b_dep) = (6_000_000u64, 5_000_000u64);
        assert!(reserve_identity(a_cap, 0, 24_000_000, a_dep, 0));
        assert!(reserve_identity(b_cap, 0, 15_000_000, b_dep, 0));
        assert_eq!(a_cap + b_cap, 39_000_000 + 11_000_000);
        assert!(market_identity(300_000_000, 300_000_000, 0, 0));
    }
}

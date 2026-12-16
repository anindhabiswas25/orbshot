//! Admission budget in slots (PRD §2.1). Integer milliseconds throughout.
//!
//! ```text
//! post_close = max(p99_market_finalize, p99_mapping_ready) + p99_deploy_batch + retry
//! required   = ceil((offer + p99_preparation + market + post_close) / fast_slot) + guard
//! admit  iff end_slot − observed_slot >= required
//! deploy iff current_slot < end_slot − deploy_guard
//! ```

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Budget {
    pub offer_ms: u64,
    pub p99_preparation_ms: u64,
    pub market_ms: u64,
    pub p99_market_finalize_ms: u64,
    pub p99_mapping_ready_ms: u64,
    pub p99_deploy_batch_ms: u64,
    pub retry_allowance_ms: u64,
    /// Conservative (fast) observed slot duration.
    pub fast_slot_ms: u64,
    pub guard_slots: u64,
}

impl Budget {
    pub fn post_close_ms(&self) -> u64 {
        self.p99_market_finalize_ms.max(self.p99_mapping_ready_ms)
            + self.p99_deploy_batch_ms
            + self.retry_allowance_ms
    }
    pub fn required_slots(&self) -> Option<u64> {
        if self.fast_slot_ms == 0 {
            return None;
        }
        let total = self
            .offer_ms
            .checked_add(self.p99_preparation_ms)?
            .checked_add(self.market_ms)?
            .checked_add(self.post_close_ms())?;
        total
            .div_ceil(self.fast_slot_ms)
            .checked_add(self.guard_slots)
    }
}

/// `admit only if end_slot − observed_slot >= required_slots`; an unset
/// (`u64::MAX`) end slot has no reliable countdown and never admits.
pub fn admit(end_slot: u64, observed_slot: u64, required_slots: u64) -> bool {
    end_slot != u64::MAX && end_slot > observed_slot && end_slot - observed_slot >= required_slots
}

pub fn may_deploy(current_slot: u64, end_slot: u64, guard_slots: u64) -> bool {
    end_slot != u64::MAX && current_slot.saturating_add(guard_slots) < end_slot
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PRD §2.1 worked example shape: 15 s offer, 10 s prep, 18 s market.
    #[test]
    fn worked_example() {
        let b = Budget {
            offer_ms: 15_000,
            p99_preparation_ms: 10_000,
            market_ms: 18_000,
            p99_market_finalize_ms: 6_000,
            p99_mapping_ready_ms: 4_000,
            p99_deploy_batch_ms: 8_000,
            retry_allowance_ms: 4_000,
            fast_slot_ms: 380,
            guard_slots: 10,
        };
        assert_eq!(b.post_close_ms(), 18_000);
        // 61 s / 0.38 s = 160.5 → 161 + 10.
        assert_eq!(b.required_slots(), Some(171));
        assert!(admit(1_000_171, 1_000_000, 171));
        assert!(!admit(1_000_170, 1_000_000, 171));
        assert!(!admit(u64::MAX, 1_000_000, 171));
        assert!(may_deploy(989, 1000, 10));
        assert!(!may_deploy(990, 1000, 10));
    }
}

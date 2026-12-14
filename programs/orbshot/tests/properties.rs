//! Property tests for scoring and payout invariants (PRD §9.1, §10.1).

use orbshot::math::*;
use proptest::prelude::*;

/// A seat's shot list: empty (no-shot) or 1–2 canonical cells.
fn shot() -> impl Strategy<Value = Vec<u8>> {
    prop_oneof![
        1 => Just(vec![]),
        3 => (0u8..81).prop_map(|c| vec![c]),
        3 => (0u8..81, 0u8..81)
            .prop_filter("distinct", |(a, b)| a != b)
            .prop_map(|(a, b)| vec![a.min(b), a.max(b)]),
    ]
}

fn price() -> impl Strategy<Value = i64> {
    1i64..=MAX_PRICE
}

/// (open, close) with |close - open| <= open.
fn price_pair() -> impl Strategy<Value = (i64, i64)> {
    price().prop_flat_map(|o| (Just(o), 1i64..=(2 * o).min(MAX_PRICE)))
}

fn settle(seats: &[Vec<u8>], x: i64, y: i64) -> (u32, WinnerSet, Vec<Option<u64>>) {
    let mut valid = 0u32;
    let mut set = WinnerSet::default();
    let mut scores = vec![];
    for (seat, c) in seats.iter().enumerate() {
        if c.is_empty() {
            scores.push(None);
            continue;
        }
        let s = entry_score(c, x, y).unwrap();
        valid |= 1 << seat;
        set = set.fold(seat as u8, s);
        scores.push(Some(s));
    }
    (valid, set, scores)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2_000))]

    /// Any in-bounds price pair and step gives a coordinate without overflow,
    /// and its sign follows the price move.
    #[test]
    fn coordinate_total_and_signed((open, close) in price_pair(), step in MIN_STEP_PPB..=MAX_STEP_PPB) {
        let x = coordinate(open, close, step).unwrap();
        prop_assert_eq!(x.signum() != 0 && (x > 0) != (close > open), false);
        prop_assert!(x.unsigned_abs() <= (R * U) as u64 / MIN_STEP_PPB);
    }

    /// Entitlements always sum to N * D and winners are a subset of valid seats.
    #[test]
    fn entitlements_conserve_deposits(
        seats in prop::collection::vec(shot(), 3..=20),
        x in -300_000_000_000i64..=300_000_000_000,
        y in -300_000_000_000i64..=300_000_000_000,
        entry in 1u64..=10_000_000_000,
    ) {
        let n = seats.len() as u8;
        let (valid, set, _) = settle(&seats, x, y);
        prop_assume!(valid.count_ones() >= 3);
        prop_assert_eq!(set.winner_bitmap & !valid, 0);
        let mut total = 0u64;
        let mut max_win = 0u64;
        let mut min_win = u64::MAX;
        for seat in 0..n {
            let e = finalized_entitlement(seat, n, entry, valid, set.winner_bitmap).unwrap();
            total += e;
            if set.winner_bitmap & (1 << seat) != 0 {
                max_win = max_win.max(e);
                min_win = min_win.min(e);
            }
        }
        prop_assert_eq!(total, n as u64 * entry);
        prop_assert!(max_win - min_win <= 1, "dust differs by at most 1 lamport");
    }

    /// Folding scores in any order yields the same winner set.
    #[test]
    fn winner_fold_is_order_independent(
        scores in prop::collection::vec(0u64..5, 1..=20),
        seed in any::<u64>(),
    ) {
        let forward = scores.iter().enumerate()
            .fold(WinnerSet::default(), |s, (i, &v)| s.fold(i as u8, v));
        let mut order: Vec<usize> = (0..scores.len()).collect();
        let mut st = seed;
        for k in (1..order.len()).rev() { // Fisher–Yates with an LCG
            st = st.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            order.swap(k, (st >> 33) as usize % (k + 1));
        }
        let shuffled = order.iter().fold(WinnerSet::default(), |s, &i| s.fold(i as u8, scores[i]));
        prop_assert_eq!(forward, shuffled);
    }

    /// Permuting seats permutes scores and winners with them: a wallet's
    /// outcome doesn't depend on its seat (payout dust aside).
    #[test]
    fn seat_permutation_invariance(
        seats in prop::collection::vec(shot(), 3..=20),
        x in -10_000_000i64..=10_000_000,
        y in -10_000_000i64..=10_000_000,
    ) {
        let (_, set_a, scores_a) = settle(&seats, x, y);
        let rev: Vec<Vec<u8>> = seats.iter().rev().cloned().collect();
        let (_, set_b, scores_b) = settle(&rev, x, y);
        let n = seats.len();
        prop_assert_eq!(set_a.best_score, set_b.best_score);
        for s in 0..n {
            prop_assert_eq!(scores_a[s], scores_b[n - 1 - s]);
            prop_assert_eq!(
                set_a.winner_bitmap >> s & 1,
                set_b.winner_bitmap >> (n - 1 - s) & 1
            );
        }
    }
}

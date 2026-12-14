# Volatility calibration

`python3 -I scripts/calibrate.py` replays 7 days of 1-second prices, samples aligned non-overlapping 18 s windows, and derives `cell_step_ppb` per asset (PRD §2.4). It reuses `fixtures/reference_model.py`'s `coordinate()`, so the grid math is the program's math. Downloads are cached in `.cache/calibration/` (gitignored).

## Draft v1 (2026-12-06 → 2026-12-12)

**Status: DRAFT.** The source is Binance USDT spot 1 s klines, used only as a stand-in for volatility. Before publishing a rules version, re-run on Pyth Pro data for the exact feeds (`fixed_rate@200ms`) and record the result in `manifest-v1.json`. Full numbers: [`manifest-v1-draft.json`](manifest-v1-draft.json).

| Asset | Samples | p95 \|18 s return\| | `cell_step_ppb` |
|---|---:|---:|---:|
| BTC | 33,599 | 0.119% | 297,000 |
| ETH | 33,599 | 0.114% | 285,000 |
| SOL | 33,599 | 0.116% | 290,000 |
| DOGE | 33,599 | 0.111% | 277,000 |
| XRP | 33,599 | 0.113% | 282,000 |
| BNB | 33,599 | 0.097% | 243,000 |

Across the 15 pairs:

| Metric | Range | PRD target |
|---|---|---|
| Overflow (orb ends outside the grid) | 4.8–5.4% | 5–15% ✅ (low edge) |
| Center-cell occupancy | 5.6–18.4% | < 40% ✅ |
| Return correlation | 0.76–0.89 | evaluate |
| Cell under the orb at the 12 s lock = final cell | 28–35% | (PM concern) |
| Median orb move after lock | 0.95–1.21 cells | — |

## Findings

1. **This was a high-volatility week** (BTC +7.8% in one day). PRD's example steps (BTC 200,000, SOL 500,000) are not what the data says: all six assets land at 243,000–297,000 ppb. Calibrate on a longer or more representative window before certifying; a 7-day window is sensitive to the regime.
2. **Assets move together** (correlation 0.76–0.89), so the orb mostly travels along the diagonal. Pair choice matters less than hoped for variety; BTC/ETH and ETH/BNB (≈0.89) are the most diagonal.
3. **Watching until the lock is a strong strategy.** In about a third of rounds, the cell under the orb at 12 s is the final cell, and the orb moves only about one cell in the last 6 s. If most players follow this, many will pick the same cell and tie often. This confirms the PM concern in the build plan. Options for the product decision: lock earlier (for example at 9 s), hide the live orb in the last seconds before lock, or accept frequent split pots.

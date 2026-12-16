# Superseded live probe runs (kept for traceability)

The verdicts in `../beta-v3/mb-matrix.md` come only from
`../mb-privacy-2026-12-16T15-53-23-132Z.json`, a single uninterrupted run. The runs here
are earlier attempts. They are not evidence for any row, and each failed or was cut short for a recorded reason:

| Run | Why superseded |
|---|---|
| T15-04-12, T15-08-37 | Probe bugs: expected wrong error names; base session transactions had no fee payer; checks overran the 12 s window. |
| T15-13-29 | MB13 fallback probe paid its own fee, giving a −5000 delta. Every snapshot failed with `WrongFeed` (an SDK `proofTarget` bug, since fixed), so rounds refunded. |
| T15-20-21 | 19/1 under a weak settlement criterion that counted refunds as settled. Invalid for MB14/17/18 because of `WrongFeed`. The criterion was made strict. |
| T15-38-50 | `mark_ready` landed after t0 (`WrongPhase`). Schedule → delegate → ready took three confirmations inside the 8 s lead. Fixed by sending delegate and ready in one transaction (SDK keeper and probe). |
| T15-43-26 | 16/2/1/1. MB17 passed (round 11). The 5-wallet and outage rounds aborted with `Custom(1)`: insufficient test SOL after round 11 paid its winner. Fixed with a pre-round rebalance of test wallets. |

Bugs found live and fixed in production code: the PER permission prefund was too small
(`InsufficientFundsForRent`, fixed to `rent(256)`); SDK `proofTarget` looked up boundary feeds
by position (`WrongFeed`); the keeper needed three confirmations to get ready (now one).

# Official ORE: compatibility and feasibility report

Evidence classes: **read-only mainnet** (RPC reads after confirming mainnet
genesis `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`, 2026-12-16), **fork**
(LiteSVM running the byte-exact mainnet program dump), **local** (LiteSVM with
the source build). No mainnet transaction was sent. ORE is never deployed to
devnet (directive §4/§5).

## 1. Programs

| Program | Address | Live SHA-256 | Size | Upgrade authority | Last deployed slot | Fixture equal? |
|---|---|---|---|---|---|---|
| ORE | `oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv` | `d8e7977e…` | 418,528 B | `J5K5tWj3nKfxuSkAJ25WTMf4u5EsxJRfUoRKKxgrfFGV` | **477,546,227** | yes (`prototypes/fixtures/ore/mainnet-programs/`) |
| Entropy | `3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X` | `5fda18ee…` | 121,536 B | same as ORE | 428,925,245 | yes |
| Mint | `mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx` | `63bba275…` | 176,168 B | none (immutable) | 385,580,504 | yes |

ProgramData for ORE: `GXa6JV9AwsccP3hxvKFcZGp4w3MMtf7PJ6HYuTSyokfJ`.

**GitHub vs deployed.** `regolith-labs/ore` HEAD is `0dcb5c73` (2026-12-07,
"chore: add agent docs"); `git fetch` shows 0 newer commits. Building it gives
`bf4e47d9…` (303,392 B), which is **not** byte-identical to the deployed
program (418,528 B). The deployed binary therefore cannot be reproduced from
the public source with our toolchain (different revision, toolchain or build
profile). Mitigation: compatibility is proven against the **deployed bytes**
themselves (§3), and the program pins the ORE ProgramData upgrade slot, so any
future ORE upgrade stops new mining admissions (`ProviderChanged`) until it is
reviewed and re-pinned by governance.

## 2. Accounts and layouts (read-only mainnet vs `consts.rs` and fixtures)

| Account | Address | Owner | Length | Discriminator | Matches |
|---|---|---|---|---|---|
| Board | `BrcSxdp1…` | ORE | 40 | 105 | `BOARD_LEN` 40, `ORE_DISC_BOARD` 105; `round_id` @8, `end_slot` @24 |
| Config | `9c9X7aDR…` | ORE | 232 | 101 | fixture |
| Treasury | `45db2FSR…` | ORE | 48 | 104 | fixture; = ORE `TREASURY_ADDRESS` |
| Round (live id 510,140) | PDA `round` | ORE | 952 | 109 | `ROUND_LEN` 952; id @8, entropy @616, `closes_at` @648 = `end_slot` + 288,000 (`ONE_DAY_SLOTS`) |
| Mint | `oreoU2P8…` | SPL Token | 82 | — | 11 decimals, freeze authority none, mint authority `BiN8KJqt…`; = ORE `MINT_ADDRESS` |
| Var (entropy) | `BWCaDY96…` | Entropy | 240 | — | fixture |

Every length and discriminator the program checks equals the live account.

## 3. Behavioural compatibility (fork)

`ORBSHOT_ORE_BINARY=mainnet` makes the LiteSVM harness load the deployed dump
instead of the source build (`programs/orbshot-core/tests/common/mod.rs`).
With it, the full orbshot-core suite (adversarial 11, e2e 4, setup cap 4,
VRF wire, parity, unit tests) and the 100-game rehearsal pass, with **0
unexplained lamport rows and 0 unexplained token rows** over 375 ledger rows,
including real `deploy`, `checkpoint`, `claim_sol`, `claim_ore` CPIs, the
expired-round recovery path and the capacity-20 game. Per-instruction CU on the
deployed binary is in `artifacts/<sha>/cu-*-ore-mainnet.json`.
`scripts/beta-evidence.sh` runs both binaries every time.

## 4. Feasibility on mainnet

| Topic | Finding |
|---|---|
| Package table | k1 = 3 cells / 10,000,000 / unit 3,333,333; k2 = 4 / 20,000,000 / 5,000,000; k3 = 5 / 30,000,000 / 6,000,000 (`orbshot-spec package::table`); setup ceiling 8,000,000 lamports |
| Window | admission needs ≥ 150 slots before `end_slot`; deploy guard 8 slots (rules) |
| Outcome capture | permissionless `record_ore_outcome` before `closes_at` (≈ 1 day of slots); if the account is already closed the round records `OUTCOME_EXPIRED` and still settles (RECOVERY) |
| ORE upgrade risk | ORE is upgradeable by `J5K5tWj3…`; pin drift halts new mining admissions automatically; bound rounds settle against their original official round |
| Live mining evidence | **NOT RUN on any live cluster.** Mainnet writes are not authorized and devnet has no official ORE. MB16 (independent post-close mining draw) is BLOCKED for this reason |

**Verdict: official ORE compatibility = PASS (read-only and fork), live
mainnet mining = NOT RUN.** The deployed binary not being reproducible from
public source is recorded as a residual risk.

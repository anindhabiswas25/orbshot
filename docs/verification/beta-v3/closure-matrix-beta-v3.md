# Closure matrix — private mainnet beta (rules v3)

Statuses: **PASS**, **FAIL**, **BLOCKED**, **NOT RUN**. Evidence classes:
**L** local (LiteSVM with the real orbshot-core ELF and real ORE/entropy/VRF/DLP/Pyth
binaries; PER emulated), **F** fork (same, but ORE = byte-exact mainnet dump),
**D** live devnet (privacy harness, real MagicBlock/Pyth/Solana devnet), **M**
mainnet (read-only reads only; **every mainnet write is NOT RUN**).
`closure-matrix.md` stays the ORB-ENG-002 record; `closure-matrix-eng004.md`
is the ENG-004 snapshot.

Candidate `b228bce0544d` (clean tree for code); ELF 133,824 B, sha256 `709c75e27f3dd850…`; local evidence `artifacts/b228bce0544d/`.

## §2 Beta rules

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| R01 | 1 paid arena + free standby queue; 6th wallet queues free; one reserved waiting seat | PASS | L | worker `allocator` tests (one reserved seat, sixth waits, capacity 20, ties); DB test "beta signing: five seats, allowlist…" |
| R02 | On-chain allowlist | PASS | L, D | `adversarial::beta_allowlist_is_enforced_on_chain`; live: unlisted wallet with a valid grant → `NotAllowlisted` (MB17 evidence); API 403 tests |
| R03 | 2–5 funded wallets; internal capacity 20 | PASS | L, D | `a02_seat_limits_and_late_signatures` (seats 5/19 → LobbyFull; capacity profile rejects 20); rehearsal `beta_rejects_seat_six`, capacity-20 game; live 2- and 5-wallet rounds |
| R04 | ≥ 2 valid predictors, else refund all with no mining | PASS | L | `one_valid_predictor_refunds_every_seat_with_no_mining_exposure`; `finalize_round` cancels `InsufficientValid` |
| R05 | Fewer than 2 funded → refund | PASS | L, D | `two_funded_wallets_are_enough_one_is_not`; live outage round refunds (MB13) |
| R06 | Entry 0.1 SOL, zero fee, 9×9, ordered distinct pair of six, 1–2 predictions, 0–3 extras (≤ 5 cells) | PASS | L | spec `selection::*`, `package::table`; rules v3 |
| R07 | Timing 15 s consent, prep, 12 s edits, 6 s lock | PASS | L, D | rules; live MB10 (edits rejected before t0 and at t_lock, owner and session) |
| R08 | Replay only after ORE outcome and all obligations | PASS | L | `publish_result` barrier; `a20_nobody_mines_waits_for_public_result`; planner waits "awaiting official ORE reset" |
| R09 | Grant binding, duplicate tab, stale grant, replay protection | PASS | L | e2e grant by non-admission key / other wallet rejected; `queue_tickets_active_wallet`; nonce reuse rejected |
| R10 | No-shot seats refunded and excluded; missing evidence unresolved; no win + refund for one wallet | PASS | L | rehearsal (14 no-shot seats, exact ledger); `orbshot-spec ledger`; A05 entitlements |
| R11 | Config snapshotted per round; no admin winner/withdraw/reroll | PASS | L | rules hash bound at `create_round`; instruction set has no such path (43 tags reviewed) |

## §3 Game

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| G01 | Pyth feeds for the six assets | PASS | D, M(read) | [`pyth-feeds.md`](pyth-feeds.md); live boundary proofs in MB17/MB18 |
| G02 | Dedicated VRF pair draw, 30 ordered pairs equally likely, golden vectors, callback binding | PASS | L, D | spec `pair` tests (rejection limit, all 30 pairs); live MB01/MB02 (callback identity, pair recomputed from callback randomness) |
| G03 | Separate VRF request for mining | PASS (L) / BLOCKED (live) | L | `request_mapping` after close; live needs official ORE (MB16) |
| G04 | Edits on [t0, t0+12); ties split with residuals ascending | PASS | L, D | MB10; `a05` and rehearsal ties (6 tie games, 250M/250M fixture) |

## §4 MagicBlock (summary; rows in [`mb-matrix.md`](mb-matrix.md))

| ID | Requirement | Status | Class |
|---|---|---|---|
| P01 | MB01–MB20 live evidence (one uninterrupted run) | **BLOCKED** (18 PASS, 2 BLOCKED: MB15 exact oracle re-delivery, MB16 needs official ORE) | D |
| P02 | p95 first verified coordinate ≤ 1 s | PASS (993 ms, n=7, one client location; margin 7 ms) | D |
| P03 | p95 authenticated edit ack ≤ 500 ms | **FAIL** (p50 445 ms, p95 870 ms, n=16) | D |

## §5 ORE

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| O01 | Official ORE via CPI; pinned official copies locally | PASS | L, F | harness loads source build or (`ORBSHOT_ORE_BINARY=mainnet`) the byte-exact mainnet dump |
| O02 | GitHub vs deployed comparison | PASS (finding recorded) | M(read) | [`ore-compatibility.md`](ore-compatibility.md): deployed ≠ public source build; layouts equal |
| O03 | Package table k1/k2/k3 and setup ceiling 8,000,000 | PASS | L | spec `package::table`, `setup_cap` tests |
| O04 | Live mainnet mining | NOT RUN | M | no mainnet writes authorized |

## §6 Settlement

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| S01 | Permissionless outcome capture before expiry | PASS | L, F | `record_ore_outcome` permissionless; rehearsal |
| S02 | Primary and rescue keepers; RPC-only recovery | PASS | L, D | `orbshot2 finish-round`; live MB14 (fresh keeper from chain state after a 20 s outage) |
| S03 | Per-seat proof; RECOVERY state | PASS | L | `verify-proof`; migration 0008; `recoveryReason()` tests |
| S04 | Only objective pre-deployment cancellation may skip the ORE outcome | PASS | L | `publish_result` barrier; `a10_a22_*` |

## §7 Proof

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| E01 | One-command rehearsal: 100 games (25 each at 2/3/4/5) | PASS | L, F | `scripts/beta-evidence.sh` → `artifacts/<sha>/` (both ORE binaries) |
| E02 | Capacity-20 run; beta rejects seat six | PASS | L, F | rehearsal summary |
| E03 | Fixture k=[3,2,1,0,3] → pool 500M, reserves 90M, mapped [2,1,0,0,3], deployed 35M, unused 55M, tie seats 1 & 4 at 250M | PASS | L, F | rehearsal `fixture` block |
| E04 | Wallet ledger JSONL with zero unexplained lamports and tokens | PASS | L, F | `ledger-ore-*.jsonl`: 0 unexplained rows |
| E05 | Full backend audit (external) | NOT RUN | — | deferred by the owner; residual risk |

## §8 Cost

| ID | Requirement | Status | Class | Evidence |
|---|---|---|---|---|
| C01 | Strictly under $20 incl. setup | PASS ($18.90 / $19.04 / $19.33 for 5 / 10 / 20 allowlisted wallets at $53.63/SOL, 2026-12-16T16:13:33Z; break-even ≈ $56.34/SOL at 10) | L | [`deployment-cost.json`](deployment-cost.json) |
| C02 | $17–18 target | **FAIL** (needs ≈ 7.5 KB more ELF reduction or fewer launch wallets) | L | deployment-cost.json |
| C03 | 15–20 KB saved without splitting or removing checks | PASS | L | 152,984 → 133,824 B (−19,160 B), commit `453c03a` |
| C04 | Minimum and failing payer funding re-rehearsed | PASS | L | `local/deploy-rehearsal-current.json` (binary search + failing runs) |
| C05 | A23 cases $19.99/$20.00/$20.01, missing/stale price, changed ELF, setup, extra payers, retries | PASS | L | `scripts/test/cost-gate.test.ts` |

## Totals

Recomputed from the 36 rows above; a row with any BLOCKED or FAIL part counts as that status.
**30 PASS, 2 FAIL (P03 edit-ack latency, C02 $17–18 target), 2 BLOCKED (G03 live mining
draw, P01 MB15/MB16), 2 NOT RUN (O04 mainnet mining, E05 external audit).** Every mainnet
write is NOT RUN by instruction.

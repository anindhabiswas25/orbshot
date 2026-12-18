# ORB-QA-003 integrated verification: decision

Candidate `a001da27343bae6b589125e593ef0b1406377215` (branch `m00-baseline-prototypes`, local commits, not pushed).
What ran on which commit: the finance batch, the cancellation cycles and the drills ran after 1efea82. Since then, the only changes to services, packages and programs are the API read path in a001da2 (F10). The worker and the program are unchanged. The ledger is computed from chain transactions, so it does not depend on that API change. The browser run, the Compose boots and Track C ran at the candidate.

Evidence: `artifacts/a001da27343b/integrated/` (manifest.json lists the sha256 of every file) and
`artifacts/a001da27343b/` (Track C manifest). Written 18 December 2026.

**This is not a mainnet approval.** Nothing was signed or sent on mainnet. No real SOL was used. Nothing
was deployed publicly, no authority was changed and nothing was pushed. Mainnet was read only, for slot
timing and the ORE board length.

## Verdicts

| Question | Verdict | Basis |
|---|---|---|
| Devnet gameplay (Track A, market only, no ORE) | **PASS, with open items** | Live browser run 3/3 (two wallets and an observer, rounds 113 and 115; proof recomputed equals the on-chain value; wrong-network build refused; expired offer: no debit). Live privacy MB01–MB20: 18 PASS, 2 BLOCKED (MB15, MB16), unchanged. The edit-acknowledgement p95 FAIL (870 ms against a 500 ms target, beta-v3 P03) was not re-measured live. |
| Local combined finance (Track B) | **PASS at the reduced counts the user approved**. The specified counts were NOT RUN. | 20 combined games (5 each at 2, 3, 4 and 5 seats), 25 cancellation and restart cycles, 7 runtime drills and 4 browser rounds. Every completed round has 0 unexplained lamports, 0 duplicate payouts and 0 accounts open after completion. Rent is reconciled separately for keeper, sponsor, wallet, vault, miner floor and external accounts. The spec asks for 100 games (25 per seat count) and 100 cancellation cycles; the user cut these to 20 and 20 on 18 December. |
| Frontend acceptance | **PASS for what ran; gaps listed** | Track B browser spec 2/2 at the candidate (five seats, a sixth player, Play Again, replay, privacy, lock, payments, two faults). Four defects that players would see were found and fixed during this task (F1–F3 in the client, F10 in the API; below). NOT RUN: a genuine wallet extension, refresh-and-read-back in a local 2-seat round, L1–L5 on the finished app, and most group-6 faults. |
| Readiness for task 04 | **NOT READY (NO-GO)** | Blocking: the combined game does not fit an ORE board under the measured devnet timing (678 slots needed, board is 300); MB15 and MB16 are not proven live; edit-ack p95 FAIL; no external audit; no genuine-wallet consent run; the specified 100/100 counts were not run. |

## Environments

| Code | Environment | What it is | Controlled inputs |
|---|---|---|---|
| A | Live devnet | Browser app, V2 API, scheduler and worker, V2 gateway, real MagicBlock PER and pair VRF, signed Pyth Pro boundaries, the lab program (market only). | Test-only wallet adapter (local or test origins, devnet genesis only). |
| B | Local combined | The same browser and services (production profile) on an isolated surfpool chain with 300 ms slots (genesis `BSsbb6DC…6i4f`), the production orbshot-core ELF and official ORE program copies. Valueless SOL. | The PER is emulated (permission ACL enforced by the adapter; Clock lags wall time by up to 2.0 s). VRF randomness is `sha256(round, purpose, slot)`, delivered as the VRF identity. Pyth boundaries are real Pyth Pro prices re-signed by a local test signer. Local stage budgets are used (`BUDGET_*` 1/15/10/4/2/2 s), not the devnet-measured ones. |
| C | Deterministic | Rust (LiteSVM with the real compiled ELF and the real ORE, entropy, VRF, DLP and Pyth verifier binaries), TypeScript and SDK suites. | The PER is a no-op stub at the Magic address. |
| H | Host Compose | The production V2 Compose stack (`infra/compose/v2.yml`, host network, loopback only) pointed at the Track B chain. | As B. |

## New rows (ORB-QA-003)

Status vocabulary: **PASS**, **FAIL**, **BLOCKED** (cannot run here) and **NOT RUN** (could run, did not).
Each row gives one status per environment; "–" means the row does not apply there.

| ID | Scenario | A | B | C | H | Evidence (under `integrated/`) |
|---|---|---|---|---|---|---|
| QA01 | Compose stack boots clean twice; worker, API, gateway, migration job and web share program, genesis and schema; v2 health checked through the web origin | – | – | – | **PASS** | `runtime/compose-v2/boot{1,2}.log`, `boot{1,2}-checks.txt`, service logs (0 error or fatal lines). Boot 2 = `down` and then `v2.sh launch` on the kept volume (migration "up to date"). Postgres, API, gateway and nginx listen on 127.0.0.1 only. |
| QA02 | Cold start | – | **PASS** | – | – | `runtime/drills/drills.json`: ready 1,101 ms after start; round 46 FINALIZED |
| QA03 | SIGTERM releases the lease | – | **PASS** | – | – | round 47 FINALIZED |
| QA04 | Lease handover after leader crash (SIGKILL) | – | **PASS** | – | – | takeover after 60,713 ms. Finding F5: this exceeds the 15 s preparation window, so round 48 was cancelled (reason 13) and fully refunded. |
| QA05 | Stale leader rejected (fencing epoch) | – | **PASS** | – | – | takeover after 60,176 ms; after the old leader resumed: 15 fenced or not-leader ticks, 0 leader ticks |
| QA06 | API restart | – | **PASS** | – | – | ready after 8 ms; round 50 FINALIZED |
| QA07 | Database restore | – | **PASS** | – | – | row counts identical; restore took 997 ms; round 51 FINALIZED |
| QA08 | RPC unavailable | – | **PASS** | – | – | 20 s outage through the fault proxy: readiness `chain_unreachable` throughout, 361 refused; round 52 FINALIZED |
| QA09 | V1 and V2 data boundaries | – | **PASS** | – | **PASS** | `ORB_API_V1=off`; the H stack runs its own `orbshot_v2` database (Track B rounds are 404 there); Track B uses `orbshot_local` |
| QA10 | Runbook launch and rollback commands | – | – | – | launch **PASS**, rollback **NOT RUN** | `infra/ops/v2.sh launch` ran twice (`var/releases/v2.jsonl`). A rollback needs images from an earlier tag on the host, and only the candidate was built. Runbook: `docs/mainnet-runbook-eng004.md` §4a, §7a–c. |
| QA11 | Cancellation cycles covering each preparation phase, plus restart right after publication | – | **PASS at 25** (spec: 100, NOT RUN) | – | – | `track-b-finance/cancel20`: 5 offer-expired (12), 5 pair-stall (13 PrepExpired), 5 PER-unavailable and 5 Pyth-unavailable (both 32 SettlementExpired; finding F6), 5 worker KILL after publication (all FINALIZED). Ledger: 25/25 completed, 0 unexplained, 0 duplicates. |
| QA12 | Rent reconciled separately for keeper, sponsor, wallet, vault, miner floor and external | – | **PASS** | – | – | Table below; nothing is unexplained; 0 accounts open after completion |
| QA13 | A full game fits a real observed ORE board under measured timing | **FAIL** | – | – | – | `timing/timing-budget.json`: 142.573 s = 678 slots against a 300-slot mainnet board, `fits=false`. The threshold was not changed. |
| QA14 | Group 1: landing, first player waits without debit, full offer, quote, reject once then retry, sixth player, replay rotation | PASS (offer expiry: 0 debited) | **PASS** | – | – | B: player15 rejected the first entry prompt, then signed fresh terms; player19 (sixth) was never debited while waiting, then played round 80 through Play Again. Duplicate-transaction double debit is covered by C (`join` idempotency) only. |
| QA15 | Group 2: same ordered pair on every client; observer gets the first point without interacting; t0-to-paint measured | **PASS** | **PASS** | – | – | B: all 6 pages showed the same pair at sequence 65; observer 0 marks. A: first-paint telemetry per round. L1–L5 on the finished app: **NOT RUN**. |
| QA16 | Group 3: owner-only visibility; denial for other player, anonymous, operator and revoked session | MB05–MB09, MB11, MB19 **PASS** (harness, not browser) | **PASS (emulated PER)** | – | – | B: the API withholds cells before reveal; A's PER token reading B's record: denied; B's own: ok. The emulated ACL is a controlled input. |
| QA17 | Group 4: t12 rejection, close verified, distance recomputed, same result for all; disconnect and restore | **PASS** (incl. refresh read-back) | **PASS** except refresh read-back **NOT RUN** | – | – | B: lock tap inert; proof recomputed equals the on-chain value (rounds 79, 80); program-level t12: lock probe `PicksLocked` at exactly t_lock (2/2, after fix F3). In B's 2-seat round the picking window ended before the read-back. |
| QA18 | Group 5: mapping, deployed vs returned, receipts; Play Again only after the last obligation; consecutive games with no second market signature while editing | market-only | **PASS** | – | – | Round 79: market 500,000,000 paid; deployed 11,000,000; released 62,563,520; official SOL paid 11,582,760; winning square 11. Results appear only once no seat is outstanding (fix F1). One wallet prompt per entry. |
| QA19 | Group 6 faults | – | PER outage (4 s) while picking **PASS**, no edit lost; VRF stall → cancel and refund **PASS** (round 82); Pyth unavailable **PASS** (harness); keeper outage **PASS** (drills); others **NOT RUN** | – | – | NOT RUN: stale or mismatched opening price, duplicate event, dropped WebSocket, one invalid predictor, all misses, full opt-out, partial landing, blocked token destination, old board expiry, checkpoint delay, replay during unresolved settlement. |
| QA20 | Combined financial batch at 2–5 seats | – | **PASS at 20** (spec: 100, NOT RUN) | 100-game rehearsal ×2 **PASS** | – | B: `track-b-finance/batch20`. C: source ORE and mainnet ORE binary, 375 ledger rows each, 0 unexplained lamports or tokens. These are one scenario run twice, not two independent coverages. |
| QA21 | Deterministic references (§4 table), five-seat games, 20-seat capacity | – | – | **PASS** | – | `artifacts/a001da27343b/` cargo logs and `cu-capacity-20-*.json`. Where each case is tested: tie split 133,333,334/133,333,333 and 3 × 3,333,333 + 1 dust in `crates/orbshot-spec/src/math.rs`; extras 3/2/1/0/3 → 35,000,000 deployed in `programs/orbshot-core/tests/rehearsal.rs`; one valid → `InsufficientValid` refund and "last transfer pending" → `OutstandingLiability` / no new funded round in `tests/adversarial.rs` and `tests/e2e.rs`; five-seat games are 25 of the 100 in the rehearsal. |
| QA22 | Browser-to-keeper traces at 2 and 5 seats, with replay | 2 seats **PASS** | **PASS** | – | – | B: one Playwright trace covering round 79 (5 seats), round 80 (2 seats), rounds 81 and 82 (faults) and both replay pages. It is 561 MB, so it is kept outside the repository, scrubbed; sha256 in `track-b-browser/index.json`. |
| QA23 | Genuine supported-wallet consent and rejection | **NOT RUN** | **NOT RUN** | – | – | Needs a person with a wallet extension. Consent and rejection were exercised only through the test adapter. |
| QA24 | CI on the remote | **BLOCKED** | – | local equivalent **PASS** | – | Remote CI needs a push, which this task does not allow. Run 49844824473 was diagnosed and fixed earlier (dc60940, 4b742ec). |

### Rent by payer (lamports: paid / refunded / permanent)

| Payer | 20-game batch | 25 cancellation cycles | Drills and browser rounds 46–70 | Fix checks and final browser rounds 71–82 |
|---|---|---|---|---|
| keeper | 704,990,240 / 704,629,600 / 360,640 | 493,102,880 / 492,999,840 / 103,040 | 689,176,592 / 688,872,624 / 303,968 | 335,138,192 / 334,999,088 / 139,104 |
| sponsor | 0 | 0 | 0 | 0 |
| wallet | 234,412,800 / 226,060,800 / 8,352,000 | 145,324,800 / 145,324,800 / 0 | 219,936,000 / 209,913,600 / 10,022,400 | 100,112,640 / 100,112,640 / 0 |
| vault | 27,840,000 / 27,840,000 / 0 | 34,800,000 / 34,800,000 / 0 | 34,800,000 / 34,800,000 / 0 | 16,704,000 / 16,704,000 / 0 |
| miner floor | 62,361,600 / 62,361,600 / 0 | 35,635,200 / 35,635,200 / 0 | 40,980,480 / 40,980,480 / 0 | 18,708,480 / 18,708,480 / 0 |
| external | 40,870,400 / 0 / 40,870,400 | 0 | 38,848,080 / 0 / 38,848,080 | 0 |

- Keeper permanent = 5,152 lamports of PER permission rent per shot. This is a recurring keeper cost: 20 shots × 5,152 = 103,040 in the cancellation run.
- Wallet permanent = first-time ORE miner setup, 1,670,400 per new wallet; it is shown to the player as "Setup retained".
- External = third-party ORE accounts created during deployment. They cannot be recovered by Orbshot and are reported, not hidden.
- Cancelled wallets net −10,000 lamports (fees only).
- Ledger status for each group (all completed rounds): batch 20/20, cancellation 25/25, rounds 46–70 25/25, rounds 71–82 12/12. Every group has 0 unexplained lamports, 0 duplicate payouts and 0 accounts open after completion.

### Metrics (Track B, `integrated/metrics/`)

| Metric (ms) | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| join confirm | 70 | 219 | 361 | 389 | 427 |
| quote | 70 | 61 | 98 | 114 | 114 |
| edit ack (emulated PER, local) | 756 | 40 | 66 | 72 | 82 |
| owner read-back | 210 | 3 | 9 | 12 | 23 |
| next offer after a result | 15 | 57,478 | 61,680 | 67,722 | 69,233 |

The local edit-ack figures do not replace the live P03 measurement (FAIL). In the batch, every player lost its last edit to finding F3. The run is kept as it ran. The lock and edit behaviour after the fix is shown by `track-b-finance/edit-fix/` (rounds 71–74): 0 rejected edits and an edit-ack p95 of 72 ms. In rounds 71 and 72 the old probe (F8) did not wait for the PER clock. It sent its edit at t0+11.97 s and t0+11.99 s wall time, before t_lock, and the edit was accepted. The program accepts an edit only while its own Clock is before t_lock (`programs/orbshot-core/src/ix/shots.rs:295`). With the fixed probe (rounds 73 and 74) the edit was rejected with `PicksLocked` at exactly t_lock. In the batch, the rejected edits are 1 `WrongPhase` per player (sent before the PER clock reached t0) and 1 `Timeout` per player (F3). The lock probes there all timed out (F3), so they prove nothing about the lock.

## Findings from this task

| ID | Finding | Status |
|---|---|---|
| F1 | Combined round: once a finalized result arrived with seats still outstanding, the page treated the round as loaded. Seated players' pages flashed "results" and then stayed on "settling" after the round had completed. | Fixed in 676c7a5, with a unit test |
| F2 | A failed PER edit was retried as the identical transaction (same blockhash, revision and key), so the PER reported the old failure until the lock (43 resends seen). | Fixed in d28daa2, with a unit test; this also applies to live MagicBlock |
| F3 | The PER blockhash was cached for 20 s, but it is valid for about 9 s (about 20 blocks/s), so late-window edits were silently dropped as Timeout. This affected the browser client and the lab sender; every local lock probe also timed out. | Fixed in c4c7814 (2 s cache, dropped after a timeout), with a unit test; 88/88 edits accepted afterwards. Live devnet behaviour was not re-measured. |
| F4 | The local PER emulator's CORS did not allow the `solana-client` header, so every browser edit failed. | Fixed in 676c7a5 (lab adapter only) |
| F5 | Lease takeover (60 s) is longer than the preparation window (15 s locally), so a leader crash during preparation cancels the round. It is refunded and nothing is lost. | Open: availability, not funds |
| F6 | PER and Pyth faults injected after pair selection cancel at settlement (reason 32), not during preparation. Preparation-phase coverage is offer (12) and pair (13) only. | Open: coverage gap |
| F7 | The cleanup queue only drains while the arena is idle; under back-to-back games it built up 19 pending items with 0 attempts, then drained when demand stopped. | Open: rent is returned late but returned |
| F8 | On the local emulator, `getBlockTime` does not follow the Clock sysvar (it was 292 s ahead). | Lab only; the probe now reads the sysvar |
| F9 | A completed round's receipt showed "Official SOL return: pending" for a seat with nothing mapped. | Open: display only, not investigated |
| F10 | Replay of a round the rent sweep was closing showed no prices, evidence or entries. The API read the still-open round account after the sweep had closed the entry and evidence accounts. | Fixed in a001da2: a COMPLETED round is served from its finalized archive once one exists; API test added |

## Superseded and failed evidence (kept)

- `track-b-browser-superseded/run1`–`run8`: browser runs that failed or ran before the final candidate.
  - run1: CORS (F4). Round 53 cancelled, reason 56.
  - run2: a stale ticket from run 1 jumped the queue. Rounds 54 and 55 cancelled, reason 12.
  - run3: page stuck on settling (F1).
  - run4: invalid board cell in the spec.
  - run5: queue-helper race.
  - run6: sign-in after reload.
  - run7: identical retry (F2).
  - run8: PASS at d28daa2, before F3.
  - run9: PASS at c4c7814, but the round-75 proof page showed no prices (F10). Kept as the record of F10; superseded by the run at the candidate.
- A 57-game run of the 100-game batch was stopped when the earlier chain was lost. No ledger is possible for it, so it is superseded by the user-approved 20-game batch (`var/local/runs/batch100-20261217T212152Z`, local only).
- A chain with 200 ms slots could not admit any game (343 slots needed against a 300-slot board). It was archived; the budget was not lowered.

## Preserved matrices (unchanged by this task)

| Matrix | File | sha256 (first 16) |
|---|---|---|
| ORB-ENG-002 | `docs/verification/closure-matrix.md` | `eee7a00e8412018c` |
| A01–A24 (ENG-004 snapshot) | `docs/verification/closure-matrix-eng004.md` | `650419ea322b1897` |
| A01–A24 and rules-v3 rows (beta v3) | `docs/verification/beta-v3/closure-matrix-beta-v3.md` | `4bbe0a4906a91aa9` |
| MB01–MB20 (live devnet) | `docs/verification/beta-v3/mb-matrix.md` | `94aa5648acc44f73` |

## Before task 04

1. Make the combined game fit an ORE board under measured timing. Start mapping before FINALIZED, or reduce the critical path. Do not lower the budget.
2. Prove MB15 (duplicate VRF delivery) and MB16 (official mining draw) where official ORE exists, or keep them as stated risks.
3. Re-measure edit-ack p95 live after F2 and F3.
4. Run the specified 100 combined games and 100 cancellation cycles, adding preparation-phase PER and Pyth faults.
5. Run the genuine-wallet consent and rejection flow, and the remaining group-6 faults.
6. Get an external audit, and run a rollback drill between two real tags.

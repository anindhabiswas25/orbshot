# ORB-ENG-004 closure matrix (A01–A24)

> **Superseded for the private mainnet beta (rules v3)** by
> [`beta-v3/closure-matrix-beta-v3.md`](beta-v3/closure-matrix-beta-v3.md), which carries the
> current ELF (133,824 B), the $20 ceiling, the live devnet MB01–MB20 evidence and the
> official-ORE binary runs. The figures below (152,984 B ELF, $15 ceiling) are the ENG-004
> snapshot and are kept unchanged as history. `closure-matrix.md` remains ORB-ENG-002 only.

Status vocabulary follows PRD §11.3: **PASS**, **FAIL** or **BLOCKED**; a skipped
test is BLOCKED. "Local" means the real compiled `orbshot_core.so` executed in
LiteSVM together with the real ORE (source build `0dcb5c7`), entropy, MagicBlock
VRF, delegation (DLP) and Pyth Lazer verifier binaries from `fixtures/programs/`,
plus real PostgreSQL 16 for services. **PER (TEE execution, ACL, commit/undelegate)
is emulated** in LiteSVM by a no-op program at the Magic address; no row that
depends on live PER, live devnet timing or a price quote is marked PASS.

| Field | Value |
|---|---|
| Candidate | local checkpoint commit on `m00-baseline-prototypes` (not a release SHA; nothing deployed) |
| Binary | `target/deploy/orbshot_core_program.so` (cdylib-only deploy crate `programs/orbshot-core-program`, fat LTO), 152,984 bytes, sha256 `0cb7740b1ef729877ce66700bcbebd2b167eb687642370f9d8938b1ac15574f4` |
| Toolchain | `cargo build-sbf --arch v3`, Solana 4.4.2, Pinocchio 0.11.2, Node 24, PostgreSQL 16 (Docker `orbshot-postgres-1`) |
| Rules | `launch_profile_example()` (`crates/orbshot-spec/src/rules.rs`) |
| Owner (all rows) | backend/program engineering, pending named sign-off (§11.5) |
| Environment | local (LiteSVM, a throwaway `solana-test-validator`, Docker Postgres); **no devnet or mainnet run**. Devnet procedure: [`devnet-plan-eng004.md`](devnet-plan-eng004.md) |

Commands (from repo root):

```sh
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core/tests/fixtures/magic-stub/Cargo.toml
cargo test -p orbshot-spec -p orbshot-core                      # 40 Rust tests (+10k proptest cases)
PARITY_CHECK=1 cargo test -p orbshot-core --test parity_fixture  # SDK fixture unchanged
cargo clippy -p orbshot-spec -p orbshot-core --tests              # 0 warnings
pnpm -r typecheck
for p in packages/sdk packages/cli packages/contracts services/worker services/api services/market-gateway; do (cd $p && pnpm test); done
infra/ops/migration-repro.sh                                      # local/migration-repro.json
pnpm --filter @orbshot/scripts core-deploy-rehearsal -- --rent current   # local/deploy-rehearsal-current.json
python3 -I scripts/binary_size.py                                 # local/binary-size.json
```

**Totals: 7 PASS (A04, A05, A06, A07, A20, A22, A24), 0 FAIL, 17 BLOCKED.** A12
and A19 pass their local program checks but are recorded as BLOCKED (live parts
outstanding) and are not counted as PASS. A23 is BLOCKED pending approval but
**fails** at the dated price below; it is not counted as PASS. An earlier report
said "8 PASS" for this list; the list has 7 items.

| ID | Status | Evidence (test → assertion) | What is missing for PASS |
|---|---|---|---|
| A01 | BLOCKED | `services/worker/test/v2.arena.test.ts`: allocator reserves exactly 5 seats for the oldest fresh wallets and rotates the longest streaks out; `queue_tickets_active_wallet` makes duplicate tabs idempotent; `openSigning` caps at 20 seats; a quote never debits. | No 50-wallet concurrent load run against API + worker + chain. |
| A02 | BLOCKED | Program: `adversarial::a02_seat_limits_and_late_signatures` (LobbyFull for the 21st, OfferExpired after the window); `e2e` AlreadyJoined, no joins after sealing; `cancellation_refunds_everything` (under-minimum refunds, exact lamports). DB: lease takeover bumps the fencing epoch and the stale leader is rejected (`Fenced`); offers expire and return the wallet to the queue. Scheduler requires ≥3 waiting wallets before any paid round. | 10-minute no-demand soak and late-signature timing on a live cluster. |
| A03 | BLOCKED | `e2e`: picks before t0 rejected (WrongPhase), PicksLocked at t_lock, RevisionConflict, extras beyond package (InvalidSelection), DuplicateCell, stranger / other wallet's session (SessionInvalid); `adversarial::a03_not_ready_by_t0_cancels`. | Live PER/TEE: private state invisible to observers, exact boundary acceptance on the PER clock. PER is emulated locally. |
| A04 | PASS | `crates/orbshot-spec/tests/parity.rs::scoring_vectors` and `round_vectors_any_order` against `fixtures/scoring_vectors.json` (independent Python reference) incl. all permutations; v1 TS SDK scoring tests on the same vectors; on-chain scoring uses the same `orbshot-spec` code. | — |
| A05 | PASS | `orbshot-spec math::a05_five_paid_one_noshot_three_winners`; TS `test/v2.parity.test.ts` "A05 entitlements": 133,333,334 / 133,333,333 / 133,333,333, 100,000,000 refund, total 500,000,000. | — |
| A06 | PASS | `orbshot-spec package::{table,worked_receipt,setup}`, `selection::*`; `e2e` asserts `cap = k×0.01 SOL`, `unit = floor(B/(2+k))`, reserve held apart from escrow; mining extras never enter scoring. Setup pricing (`tests/setup_cap.rs`, 4 tests): required setup = the cluster's rent for the ORE miner + checkpoint fee + authority floor, computed from the Rent sysvar at both observed rates (2,575 and 6,960 lamports/byte); the reserve equals the actual setup, the wallet is debited exactly the signed maximum, and on cancellation the authority is emptied (unused setup returned); a requirement above the approved 8,000,000 ceiling → `SetupCapExceeded` with no funds moved while market-only joins still work; a rent rise after quoting → `MaxDebitExceeded` (the signed debit is never raised). `e2e`: a wallet's existing ORE miner is reused in the next round with no first-time setup charged again. | — |
| A07 | PASS | Rust `mapping_golden_vectors_match_python_reference` + 10,000-case proptest; TS `test/v2.planner.test.ts` golden vectors (24 cases) and 10,000 generated maps (25 distinct targets, 56 misses); SDK↔program `parity.json` map/mask; `e2e` lamport conservation per wallet exact to the fee. | — |
| A08 | BLOCKED | `e2e` runs the real ORE program: deploy, reset, checkpoint, `claim_sol`/`claim_ore` CPI with net-of-refining delivery; two wallets deploy in the same official round. | Shared-tile split vs solo and outsider attribution not each asserted against ORE's reward formula; needs the dedicated multi-wallet ORE scenario. |
| A09 | BLOCKED | CU and tx-size per path recorded (`target/orbshot-core/cu-e2e.json`; deploy_ore 51,504 CU / 765 B). | All-20-miner deployment under live VRF and chain load; first/last landing slot. Live devnet required. |
| A10 | BLOCKED | `adversarial::a10_a22_window_closed_skip_and_external_checkpoint` (deploy inside guard window → NotDeployable/skip with full release; an external checkpoint followed by keeper settlement; no duplicate SOL claim). | Delayed reset and auto-return/late expiry on live ORE timing. |
| A11 | BLOCKED | `packages/cli/test/v2.archive.test.ts`: `verify-archive` verifies archived Pyth bytes independently (object hash, Ed25519 signature, trusted signer in Pyth storage, equality with on-chain Evidence), reports tampering, untrusted signers and chain disagreement, and marks closed Evidence as unanchored; `--archive` resubmits archived proofs only for the exact boundary; `--tee` seals via the TEE. `packages/cli/test/v2.recover.test.ts`: `orbshot2` claim/finish-round/close-eligible/verify-proof run from RPC reads only (no API, DB or worker) to a fixed point, paying only recorded wallets. Transcript parity proves the SDK builders reproduce every instruction of the real e2e round. | A 3-wallet live round finished by `orbshot2` with services stopped (needs devnet + PER access for records still delegated). |
| A12 | PASS (local) → BLOCKED for live | Worker oracle route (`services/worker/test/v2.routes.test.ts`): signed update fetched for the exact boundary, checked against the Pyth storage signers, archived and recorded in `proof_refs` before submission; untrusted payload → no transaction, failure in `recovery_status`. SDK Pyth precompile bytes equal the Rust library's (transcript). `adversarial::a12_untrusted_oracle_and_settlement_timeout` (untrusted signer, deterministic cancel and refund at the deadline), `a12_out_of_bound_move_cancels`; `e2e` WrongTimestamp, WrongFeed, first valid proof final. | Stalled stream / stale ER feed with the live Pyth Lazer service. Recorded as **BLOCKED**. |
| A13 | BLOCKED | Outbox: monotonic per-topic sequence, resume after a cursor, private topics owner-only (`services/api/test/v2.test.ts`, `v2.arena.test.ts`); results published only from finalized state. Every `/v2` response in the API tests is validated against `packages/contracts/openapi-v2.json`; real event rows validate against `ws-v2.schema.json` (`packages/contracts/test`). Migrations reproduce from empty and from a populated v1 database (`local/migration-repro.json`). | Fork/restore drill and finalized-balance reconciliation against a live chain. |
| A14 | BLOCKED | EXPLAIN ANALYZE at 10k event rows uses the new indexes (`docs/verification/explain-0004.txt`, ≤0.2 ms). | 30-window latency run with 20-wallet bursts and 100 spectators behind the TLS proxy. |
| A15 | BLOCKED | `e2e` closes shot/entry/evidence/vault/round after the result with exact per-wallet conservation; `cancellation_refunds_everything`; planner offers close-eligible only after COMPLETED. | Donation and "previous round still open" cases; zero-leftover-rent audit on a live cluster. |
| A16 | BLOCKED | Worker v2 exports `/metrics` (lease, epoch, arena phase, stuck actions, unresolved liabilities, unreplicated proofs, alerts; `test/v2.metrics.test.ts`); runbook [`../mainnet-runbook-eng004.md`](../mainnet-runbook-eng004.md). `e2e::governance_and_pauses`: pause by stranger rejected, admissions pause, ORE ProgramData slot drift → ProviderChanged, two-step admin handover. Scheduler stops admission and alerts on pin drift. | Upgrade/rollback rehearsal and two-RPC disagreement handling on devnet. |
| A17 | BLOCKED | ELF 152,984 B; CU/tx bytes per instruction in `cu-e2e.json` (max claim_ore 74,033 CU, max tx 961 B for join). Local deployment rehearsal with the production loader and CLI at 2,575 and 6,960 lamports/byte (`local/deploy-rehearsal-*.json`); size attribution `local/binary-size.json`. Wallet prompts: 1 per round (join); picks by session key. | Deployment on devnet (Track D1); active cluster limits. |
| A18 | BLOCKED | `e2e` covers k=0,1,2,3 in one round with one consent (join) per wallet and session-signed picks; replay requires a new round and grant. | Three consecutive headless CLI rounds (no mining, two extras, three extras) on a live cluster. |
| A19 | PASS (program) → BLOCKED end-to-end | `publish_result` is the only instruction that frees the arena and requires every seat's masks cleared, zero outstanding market and mining liability and the verified ORE outcome; `e2e` shows `create_round` rejected after the outcome but before SOL/ORE settlement. `orbshot-spec ledger::a19_last_token_pending_blocks`; `e2e` "result waits for the official outcome and payments", "no replay before the result"; replay API returns SETTLEMENT_PENDING until finalized results. | Restart drill with a pending token transfer on devnet. Recorded as **BLOCKED**. |
| A20 | PASS | `adversarial::a20_nobody_mines_waits_for_public_result`: zero spend, no mapping without miners, every valid game waits for its bound public result (OutcomeUnverified). | — |
| A21 | BLOCKED | Lease/fencing prevents two leaders and overlapping grants; `offers_active_seat` uniqueness; planner never advances on clock alone after deployment. | Delayed reset across several windows on live ORE; stale RPC. |
| A22 | PASS | `adversarial::a10_a22_*` (finalized market cannot be cancelled once deployed; settle against the original official ID); `orbshot-spec ledger::a22_cancel_paths`; `cancellation_refunds_everything`. | — |
| A23 | BLOCKED (fails at today's price) | Local rehearsal at mainnet's 2,575 lamports/byte: final spend = peak = 398,269,575 lamports (0.39827 SOL) = **$21.96 at $55.13/SOL** (2026-12-16 09:32 UTC). Break-even SOL price $37.66; largest ELF strictly under $15: 104,078 B. [`local/cost-report-eng004.md`](local/cost-report-eng004.md). | A product decision (smaller first program, revised ceiling, or deploy at SOL ≤ $37.66) and a devnet deployment. |
| A24 | PASS | `adversarial::a24_wallet_mining_obligation_blocks_overlap`; `e2e`: only one active round, grant by a non-admission key / bound to another wallet rejected, result published once, an ORE round never bound twice; DB: stale leader fenced, fresh nonce per offer (`offers_nonce`). | — |

## Deployment ceiling (A17/A23 inputs)

Superseded by [`local/cost-report-eng004.md`](local/cost-report-eng004.md). The
earlier figure here (0.9828 SOL peak) added the deploy buffer to ProgramData. The
upgradeable loader drains the buffer to the payer in the same instruction that
funds ProgramData, and the rehearsal confirms that peak drawdown equals final
spend. Splitting the program would not lower the cost, because rent is paid per
deployed byte.

# Backend and blockchain handoff — ORB-ENG-004 (orbshot-core)

Status: **engineering candidate, local evidence only.** Nothing here is deployed.
The legacy Anchor program `programs/orbshot` and its devnet stack (v1 API, worker,
gateway) are unchanged and remain operational. Per the PRD release status there is
no approval to deploy to mainnet, spend real SOL, move authorities or accept funds.

## Private mainnet beta (rules v3) — read this first

The beta candidate adds rules v3 (2–5 seats, on-chain allowlist, ordered pair,
two valid predictors, RECOVERY), a 19,160-byte smaller ELF, the A23 cost gate,
the 100-game rehearsal and live devnet privacy evidence. Start here:

| Deliverable | Path |
|---|---|
| Decision report (verdicts, blockers) | [`verification/beta-v3/decision-report.md`](verification/beta-v3/decision-report.md) |
| Closure matrix (beta v3) | [`verification/beta-v3/closure-matrix-beta-v3.md`](verification/beta-v3/closure-matrix-beta-v3.md) |
| Rules change log | [`verification/beta-v3/rules-changelog-v3.md`](verification/beta-v3/rules-changelog-v3.md) |
| MagicBlock MB01–MB20 (live devnet) | [`verification/beta-v3/mb-matrix.md`](verification/beta-v3/mb-matrix.md) |
| Official ORE compatibility + feasibility | [`verification/beta-v3/ore-compatibility.md`](verification/beta-v3/ore-compatibility.md) |
| Pyth feeds | [`verification/beta-v3/pyth-feeds.md`](verification/beta-v3/pyth-feeds.md) |
| Performance baseline | [`verification/beta-v3/performance-baseline.md`](verification/beta-v3/performance-baseline.md) |
| Rehearsal summary + ledger JSONL | [`verification/beta-v3/rehearsal-summary.md`](verification/beta-v3/rehearsal-summary.md), `artifacts/<sha>/ledger-*.jsonl` |
| Deployment cost (A23) | [`verification/beta-v3/deployment-cost.json`](verification/beta-v3/deployment-cost.json) |
| Mainnet dry-run plan (human approval step) | [`verification/beta-v3/mainnet-deploy-dry-run-plan.md`](verification/beta-v3/mainnet-deploy-dry-run-plan.md) |
| Runbook / emergency checklist | [`mainnet-runbook-eng004.md`](mainnet-runbook-eng004.md), [`verification/beta-v3/emergency-recovery-checklist.md`](verification/beta-v3/emergency-recovery-checklist.md) |

Reproduce (repo root):

```sh
scripts/beta-evidence.sh            # build, fmt, clippy, all suites, 100-game rehearsal on ORE source AND mainnet binary -> artifacts/<sha>/
scripts/build-harness.sh            # devnet-only privacy harness ELF (separate program id)
pnpm --filter @orbshot/scripts exec tsx --env-file=../.env src/devnet-privacy-v2.ts   # live MB01–MB20 (devnet, isolated keys)
pnpm --filter @orbshot/scripts cost-gate -- --rehearsal ../docs/verification/local/deploy-rehearsal-current.json --elf ../target/deploy/orbshot_core_program.so --price <usd> --price-source <src> --price-at <iso>
```

Acceptance status per A01–A24 (ENG-004 snapshot): [`verification/closure-matrix-eng004.md`](verification/closure-matrix-eng004.md).
The existing [`verification/closure-matrix.md`](verification/closure-matrix.md) is the
ORB-ENG-002 (v1 devnet) record and is left as is.

## What was built

| Area | Path | Notes |
|---|---|---|
| Shared spec (`no_std`) | `crates/orbshot-spec` | Scoring, selection groups, pair, 25-of-81 ORE map, mining package terms, per-seat ledger and completion barrier, rules v2 (288 B), admission grant (219 B). Used by the program, mirrored by the SDK. |
| Program (Pinocchio 0.11) | `programs/orbshot-core` | 43 instructions (tags 0–42), 9 account layouts (align-1, pinned sizes), 55 error codes 6000–6054, durable `orb2` events. CPI adapters for ORE, SPL Token/ATA, Pyth Lazer, MagicBlock VRF, DLP and Ed25519. |
| Program tests | `programs/orbshot-core/tests` | LiteSVM with real ORE/entropy/VRF/DLP/Pyth binaries: full market + mining round, cancellation, admission windows, governance, 7 adversarial scenarios, parity fixture, instruction transcript. |
| SDK v2 | `packages/sdk/src/v2` (`@orbshot/sdk/v2`) | Codecs, PDAs, account decoders, all instruction builders, error catalogue → API errors, event decoder, canonical quote and hash, pure round planner, RPC reader and plan executor, test kit. v1 SDK untouched. |
| Migrations | `migrations/0004…0007` | Indexes; arena state/queue/offers/quotes; ORE bindings, mining positions, settlement components, results; idempotency, throttles, fenced jobs, outbox, proof refs, audit, recovery status. Forward-only, `u64` domain = numeric(20,0) bounded to 2^64−1. |
| Worker v2 | `services/worker/src/v2` | Queue allocator policy (§2.2) and admission budget (§2.1); fenced arena leader (lease + epoch); offers, expiry, chain-wins reconciliation, result barrier and replay; settlement keeper over the durable `Sender` keyed by action; outbox; grant signing; scheduler loop (`src/v2/main.ts`); production oracle route (Pyth Pro fetch → trusted-signer check → archive + `proof_refs` → `submit_snapshot`) and PER route (authenticated TEE `Sender` for `seal_and_return_shot`); Prometheus `/metrics` (`src/v2/metrics.ts`). |
| API v2 | `services/api/src/v2.ts` | `/v2` routes of §7.1 on the existing Fastify app (opt-in via `ORBSHOT_V2_PROGRAM_ID` + `GRANT_ISSUER_KEYPAIR`). DB-backed idempotency and per-wallet throttles; stable error codes with `recovery`; durable events (`/v2/events`, `/v2/stream`). |
| Contracts v2 | `packages/contracts` | `openapi-v2.json`, `schemas/v2.schema.json`, `schemas/ws-v2.schema.json`, generated by `scripts/build-openapi-v2.ts`. |
| Ops | `docs/mainnet-runbook-eng004.md`, `infra/ops/migration-repro.sh`, `scripts/src/core-deploy-rehearsal.ts`, `scripts/binary_size.py` | Candidate runbook (gates, deploy, monitoring, recovery); reproducibility and cost evidence generators. |
| CLI v2 | `packages/cli/src/v2.ts` (`orbshot2`) | RPC-only: `discover`, `inspect`, `finish-round`, `cancel-timeout`, `register-reveal`, `score`, `finalize`, `claim`, `release`, `checkpoint`, `settle-sol`, `claim-ore`, `verify-proof`, `close-eligible`; `verify-archive`; `--wallet`, `--dry-run`, `--json`, `--archive <dir>` (resubmit archived proofs), `--tee <url>` (seal via the TEE). |

## How the pieces agree

1. **Program ↔ spec**: the program calls `orbshot-spec` for every rule; spec tests run
   the independent Python vectors (`fixtures/scoring_vectors.json`,
   `prototypes/reference/mapping_vectors.json`) plus 10,000-case property tests.
2. **Program ↔ SDK bytes**: `tests/parity_fixture.rs` writes
   `fixtures/orbshot-core/parity.json` from the program's own types (rules, grant,
   PDAs, map, seeds, layout offsets via `offset_of!`, errors, tags, join and
   replace_selection bytes); `packages/sdk/test/v2.parity.test.ts` compares.
   `PARITY_CHECK=1` fails if the checked-in fixture is stale.
3. **Program ↔ SDK builders, end to end**: the SBF e2e round records every
   successful core instruction (`target/orbshot-core/transcript-e2e.json`);
   `packages/sdk/test/v2.transcript.test.ts` rebuilds all of them (data, account
   order, signer/writable flags) with the SDK. Run `cargo test -p orbshot-core
   --test e2e` first; the test is skipped (reported) without the transcript.
4. **Planner ↔ program**: `planRound` mirrors handler preconditions (including the
   mining `decide()` order); the keeper, the API recovery templates and `orbshot2`
   all use it, so recovery needs only RPC.

## Running it

```sh
# program (deploy artifact: cdylib-only crate, fat LTO) + the test-only Magic stub
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core/tests/fixtures/magic-stub/Cargo.toml
cargo test -p orbshot-spec -p orbshot-core
# services (DATABASE_URL in .env; Postgres in Docker)
pnpm --filter @orbshot/worker migrate
for p in packages/sdk packages/cli services/worker services/api; do (cd $p && pnpm test); done
# worker v2
ORBSHOT_V2_PROGRAM_ID=… SOLANA_RPC_URL=… KEEPER_KEYPAIR=… ADMISSION_KEYPAIR=… \
  (cd services/worker && npx tsx --env-file=../../.env src/v2/main.ts)
# API v2: same API process with ORBSHOT_V2_PROGRAM_ID and GRANT_ISSUER_KEYPAIR set
# recovery
packages/cli/bin/orbshot2 inspect 42 --program … --rpc …
packages/cli/bin/orbshot2 finish-round 42 --keypair payer.json --dry-run
```

Results at this state: Rust 40 tests for orbshot-spec + orbshot-core (0 clippy
warnings, parity fixture current) and 52 for the unchanged v1 `programs/orbshot`;
TypeScript 148 tests, none skipped: sdk 52, cli 9, contracts 9, worker 42, api 26,
market-gateway 10; `pnpm -r typecheck` clean. Local evidence in
`verification/local/`: deploy rehearsals, cost report, binary size, migration
reproducibility. EXPLAIN plans for 0004: `verification/explain-0004.txt`.

## Deviations from the PRD (accepted for this candidate)

1. **Mining state folded into Entry and Round.** No separate position/obligation
   accounts; per-seat masks on Round (`funded … closed`) carry the §4.4 barrier.
2. **Only the Shot record is delegated** to PER. Entry, Round, Vault and mining
   stay on base, so settlement never depends on PER availability.
3. **Session signer stored at join** in Entry/Shot instead of the session-keys
   program; revocation by the owner (`revoke_session`, base or PER).
4. **Admission grant via the Ed25519 precompile** read through the instructions
   sysvar (219-byte grant, all precompile instruction indexes `u16::MAX`).
5. **ORE pin by ProgramData upgrade slot** (offset 4) rather than an ELF hash read
   on chain; drift fails closed (`ProviderChanged`) and the scheduler alerts.
6. **ORE authority floor**: the system-owned `ore-auth` PDA keeps `rent_min(0)`;
   funded as part of disclosed setup.
7. **Sparse roster**: seats need not be contiguous; masks drive iteration.
8. **Selection commitment folded at reveal**, chained in registration order (the
   order is published per step in `reveal.registered` events; `verify-proof` reads
   it from transaction history and reports "unverified" rather than "mismatch" when
   history is unavailable).
9. **Grant issuer lives in the API process** (quote time: extras and max debit are
   chosen by the player). It is a separate keypair from keeper and governance; a
   dedicated signer service would be the next hardening step.
10. **Separate CLI binary `orbshot2`** for v2 recovery; `orbshot` (v1) is unchanged.
11. **Streaming**: `/v2/stream` is its own WebSocket over the DB outbox, polled
    every 500 ms, with `/v2/events` for resume; the v1 hub is not reused for v2
    topics. Messages are specified in `packages/contracts/schemas/ws-v2.schema.json`.
12. **Interface contract generated from one TypeScript source**
    (`packages/contracts/scripts/build-openapi-v2.ts` →
    `openapi-v2.json`, `schemas/v2.schema.json`, `schemas/ws-v2.schema.json`,
    with a staleness check), not hand-written. The API tests validate every `/v2`
    response against it; route set equality is tested both ways.

## Findings that need a decision

- **Deployment ceiling (A23) fails at today's price.** At mainnet's 2,575
  lamports/byte the 152,984 B ELF costs 0.39827 SOL in total (peak = final; the
  earlier 0.98 SOL counted the buffer twice) = **$21.96 at $55.13/SOL**
  (2026-12-16). Break-even is $37.66/SOL; the largest ELF under $15 is
  104,078 B (−32%). Remaining size candidates (`verification/local/cost-report-eng004.md`)
  are unlikely to reach that. Splitting the program does not help: rent is per
  deployed byte. Options: a smaller first program, a revised ceiling, or deploy
  at SOL ≤ $37.66.
- **Official ORE is not on devnet**, and ORE ids are compile-time constants that
  every `create_round` uses. Devnet runs need a decision: a substitute ORE
  deployment behind a non-default feature, with evidence labelled as such
  (`verification/devnet-plan-eng004.md` §0). Mining rows are verified locally
  against the official mainnet binary.
- **ORE round account lifetime**: `record_ore_outcome` reads the official round
  account; if ORE closes it before a keeper runs, the outcome would have to come
  from archived evidence, which the program cannot verify today. Keepers
  prioritise it after reset; the risk window needs a live measurement.
- **A cancelled round still consumes its bound ORE round** (high-water mark); the
  next paid round waits for a newer official round.

Resolved since the last handoff: setup pricing is cluster-aware (rent read from
the Rent sysvar, approved ceiling 8,000,000, only the required amount reserved,
the rest returned, miners reused, `SetupCapExceeded` above the ceiling; tested at
both observed rates).

## Not done / blocked

- Every live check: MagicBlock VRF/PER/ACL/commit-undelegate, Pyth on a live
  stream, timing, load (A01, A09, A14), fork/restore, two-RPC disagreement,
  upgrade/rollback. PER is emulated in LiteSVM; the production PER route
  (`services/worker/src/v2/routes.ts` `perNet`) and oracle route are wired and
  tested against fake networks, not a live TEE. Procedure:
  `verification/devnet-plan-eng004.md`.
- Release gates G1–G8 in `mainnet-runbook-eng004.md` (keys, audit, external
  service contracts, backup drill against the v2 schema).

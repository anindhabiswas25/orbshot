# Step 6: backend core (worker, evidence, indexer, reconciler) and Postgres

Exit gate (build plan): a `kill -9` of the worker mid-round recovers with no duplicate effects, and an indexer replay matches the chain. **Closes T20 and T21.** Partial G5.

## Program change

`init_permission` was hardened in response to a review. An account was treated as an existing permission whenever it held lamports. Now:
- **Account owned by the permission program:** it must decode as private and cover this shot record (`require_private`). Then the call is a no-op.
- **Any other account:** the call attempts the CPI, and a decoy account makes the CPI fail.

A new test covers all three cases: a real private permission (no-op), a public one (`InvalidDelegation`) and a lamports-only decoy (error).

Deployed `2ECsgsrhfFhNkQxqNkn4SJKYhX9A6etrMTexAFkZKzA2g98pcRoPNPWHWJDXF1KqXpdQxVnNR3nyujdsAZRwwLqr`. The deployed bytes equal the build: SHA-256 `874bfd3d4459457e4472919e8992d7cfd98c14808e3ec197b727256b050d5475`. The IDL did not change. The canonical copy is now checked in at `packages/sdk/idl/orbshot.json`, and an SDK test fails if it drifts from `target/idl`.

## Layout

| Path | What |
|---|---|
| `infra/compose/docker-compose.yml` | Postgres 16 on `127.0.0.1:${ORB_PG_PORT:-54329}`. Start it with `docker compose --env-file .env -f infra/compose/docker-compose.yml up -d` |
| `migrations/0001_init.sql` | Tables: rule_versions, assets, rounds, entries, snapshots, chain_events, jobs, tx_attempts, index_cursors, auth_challenges, audit_log, system_state, alerts |
| `services/worker` | `pnpm --filter @orbshot/worker start` (migrate, preflight, then the loops). Also: `migrate`, `test`, `typecheck` |
| `scripts/src/devnet-step6.ts` | The gate |
| `packages/sdk/src/logs.ts` | `decodeProgramEvents`: event extraction that also catches events emitted under a CPI |

## Worker

Every loop is driven by chain state; Postgres is the bookkeeping, not the truth.

- **Planner** (`plan.ts`): a pure function from (round accounts, base clock, PER clock, permissions) to the set of actions that are due. There are 17 action kinds:
  - Lifecycle: create, seal, request_pair, init_shot, schedule.
  - Shot lane: delegate, mark_ready, init_permission (PER), submit_open/close, seal_and_return (PER).
  - Settlement: register_reveal, score_entry, finalize.
  - Payout and failure handling: claim_for, close_vault, cancel_timeout.

  Shot records are returned once the PER clock reaches t_end, in any phase. Unit tests cover each rule.
- **Jobs** (`jobs.ts`): one row per (round, action, seat). Each tick upserts the planned jobs and marks jobs that are no longer planned as done. Leases use `FOR UPDATE SKIP LOCKED` and expire, so a dead worker's lease is picked up again. Several workers never run the same job.
- **Sends** (`tx.ts`): the signed transaction's signature, blockhash and `last_valid_height` go into `tx_attempts`, and onto the job, **before** `sendRawTransaction`. A job that already has a signature is never re-sent blindly:
  - **Pending:** wait.
  - **Confirmed:** wait about 20 s for the chain state to show it, then re-plan.
  - **Failed, or expired** (block height past `last_valid_height` and not landed): build a new transaction from current state.

  Every instruction is also idempotent on chain, or guarded by state: a duplicate send is either rejected or a no-op. `WORKER_CRASH_AFTER_SEND=<action>` SIGKILLs the process right after that send, once (a marker in `var/`). This is the chaos hook the gate uses.
- **Evidence** (`evidence.ts`): Pyth Lazer signed payloads are fetched by deadline and archived to `PROOF_DIR/<round>/<kind>-<payload sha256>.{bin,json}` before submission. The `snapshots` table links to the archive. A Pyth auth failure raises an alert and sets the soft pause on new rounds.
- **Indexer** (`indexer.ts`):
  - **Backfill:** program signatures oldest first, with the cursor advanced after each chunk of 25. Logs come from a raw batched `getTransaction`, because devnet has v1 transactions web3.js 1.x can't decode. Events go in `ON CONFLICT DO NOTHING`, keyed by (signature, index).
  - **Finality pass:** rows at or below the finalized slot are promoted, or deleted if their transaction is gone or failed (rollback), and the affected rounds are re-projected.
  - **Projection:** `rounds` and `entries` rows come from account reads, guarded by slot so an older read never overwrites a newer one. All rounds are re-projected at startup and every 5 min.
- **Reconciler** (`reconciler.ts`):
  - Vault invariant: `vault lamports = rent_min + gross − claimed`. A shortfall is critical and pauses new rounds; a surplus is info.
  - Liability check: SDK entitlements vs outstanding.
  - Alerts: rounds past their deadline, stuck delegations, missing vaults, keeper/sponsor balance below `KEEPER_MIN_LAMPORTS`.
- **Keys:**
  - **Keeper** (`keys/keeper-keypair.json`, `D7oHkk6k…`): fee payer only, no authority.
  - **Sponsor** (`DCMtJrmU…`): pays round, vault and record rent, and gets it back on close.

  Preflight refuses mainnet URLs and refuses to start if either key is the admin/upgrade key.

Shutdown on SIGINT/SIGTERM is graceful: in-flight work finishes, sleeps are interrupted, then the process exits.

## Gate: `pnpm --filter @orbshot/scripts devnet-step6`

The gate script runs the real worker as a child process (in its own process group). It only plays the round: 3 wallets join, and each writes shots through the TEE (A: 40, B: 40, C: 0 and 80). The worker does everything else: create, seal, VRF, records, schedule, delegate, ready, permissions, both Pyth snapshots, seal and return, reveals, scoring, finalize, claims and the vault close.

It is killed three times and restarted after each:

| Kill | When | Recovery tested |
|---|---|---|
| 1 | self-SIGKILL right after sending `request_pair` | sent but not confirmed: status check, no re-send while pending |
| 2 | self-SIGKILL right after sending `register_reveal` | same, in settlement, with the other reveals still due |
| 3 | external `kill -9` of the group the moment a `claim_for` is logged as sent | payout: a claim must never be paid twice |

The gate then checks:
1. **No duplicate effects (T20):** in the round's successful transactions, each lifecycle event appears exactly once. For a 3-seat round: created 1, joined 3, sealed 1, pair requested 1, pair selected 1, scheduled 1, delegated 3, ready 1, snapshots 2, orb settled 1, reveals 3, scored 3, finalized 1, claims = number of winners, vault closed 1.
2. **Exact payouts:** each wallet's balance change since joining equals its SDK `finalizedEntitlement`.
3. **Replay (T21)** (`services/worker/src/replay.ts`):
   - First the live index catches up to head (the worker may stop a few seconds behind) and the live projection is snapshotted.
   - Then events, rounds, entries, snapshots and the cursor are wiped, and the program's whole history is re-indexed.
   - The replay must equal the live projection, and must equal a fresh read of the chain accounts.

Evidence: `devnet-step6.json`. Worker log of the last run: `var/worker-step6.log` (not committed).

### Result

**Pass on round 30** (`4Cr2d9uo…`), 2026-12-14:

- **Kills:** all three landed and were recovered from: gen 1 after `request_pair`, gen 2 after `register_reveal`, and gen 3 by external `kill -9` after a `claim_for` was sent.
- **Exactly once:** all 15 event counts equal the expectation, including `pairSelected` 1, `claimPaid` 2 and `vaultClosed` 1.
- **Payouts:** seats 0 and 1 (cell 40, tied best) received exactly 0.15 SOL each. Seat 2 was valid but lost, and received 0.
- **Transaction attempts:** one per (action, seat) for every base-layer action. The exception is `init_permission` (PER), which sent twice per seat: after the first confirmed, the permission read through the PER lagged the 20 s settle window, so a second, no-op call went out. This is harmless, because the call is idempotent, but it's a tuning item.
- **Replay:** the live index needed 4 catch-up events. The full replay took 96 s: 359 events, 32 rounds projected. It equals the live projection (`sameAsLive`) and a fresh chain read (`sameAsChain`).

Rounds 13, 14, 24, 26 and 28 were earlier attempts. Each finished its round correctly but failed a check that was later fixed: the kill accounting, the CPI event parsing, the live index lag, and an RPC timeout during the final sweep. Their player wallets were swept back to the operator.

### Findings while building the gate

- **Events emitted under a CPI were silently lost.** Anchor TS's `EventParser` ignores events our program logs when another program invoked it, and that is exactly how the VRF callback emits `PairSelected`. The indexer had never stored one. `decodeProgramEvents` (SDK) tracks the invoke stack instead; it has unit tests and is used by both the worker and the gate.
- **Killing `npx` leaves the worker running.** The first harness killed only the wrapper, and the orphaned worker kept auto-creating lobbies next to its replacement (rounds 15–23, all empty, cancelled and closed). Signals now go to the process group. Production should run the node process directly (no wrapper) under a supervisor that signals the group.
- **The worker didn't exit after shutdown.** Pending sleep timers kept it alive. Sleeps are now interruptible, and the process exits after cleanup.
- **The live index trails the chain by up to one indexer tick.** This is expected; the replay check catches up first and reports how many events that took.

## Not done here (later steps)

- The soft pause stops only *new* rounds started by the worker. The on-chain pause stays admin-only.
- `close_shot` (rent reclaim for shot records) is planned for Step 7.
- Object storage for proofs, metrics and the API layer are later work. Only the local filesystem archive exists now.

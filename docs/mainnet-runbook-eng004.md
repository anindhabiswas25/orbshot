# Mainnet runbook — orbshot-core candidate (ORB-ENG-004)

**Status: candidate procedure, not approved.** There is no approval to deploy
to mainnet, spend real SOL, move authorities or accept customer funds. Nothing
below may be executed on mainnet until every gate in §1 is green and the
product owner has approved in writing. The earlier `mainnet-runbook.md`
(ORB-ENG-003, M00 draft) is kept as history; this file supersedes it for the
orbshot-core candidate only. The v1 Anchor program and its devnet stack are not
covered here and stay operational.

> **Beta rules v3 (2026-12-16).** The private mainnet beta adds the gates in §1a
> and the beta steps in §3a. The human approval step and exact commands are in
> [`verification/beta-v3/mainnet-deploy-dry-run-plan.md`](verification/beta-v3/mainnet-deploy-dry-run-plan.md).
> Emergencies: [`verification/beta-v3/emergency-recovery-checklist.md`](verification/beta-v3/emergency-recovery-checklist.md).
> Current verdicts: [`verification/beta-v3/decision-report.md`](verification/beta-v3/decision-report.md).

## 1a. Beta gates (rules v3)

| Gate | Evidence required | Status (2026-12-16) |
|---|---|---|
| B1 Local financial correctness | `scripts/beta-evidence.sh` green on the release SHA; ledger 0 unexplained on ORE source and mainnet ORE | see decision report |
| B2 Live privacy | `beta-v3/mb-matrix.md` from one uninterrupted devnet run | 18 PASS, 2 BLOCKED (MB15 exact re-delivery, MB16 needs ORE) |
| B3 Latency | p95 first verified coordinate ≤ 1 s; p95 edit ack ≤ 500 ms | 993 ms PASS (n=7); **870 ms FAIL** |
| B4 Cost (A23) | `scripts/src/cost-gate.ts` PASS with a quote ≤ 5 min (300 s) old, final ELF, real allowlist size | see `beta-v3/deployment-cost.json` |
| B5 ORE pin | ORE ProgramData upgrade slot unchanged since `ore-compatibility.md` (477,546,227) | re-read at H0 |
| B6 Owner review | written approval of the dry-run plan (H0) | NOT RUN |
| B7 Audit | external audit | deferred by owner — residual risk |

## 1. Release gates

| Gate | Evidence required | Status today |
|---|---|---|
| G1 Closure matrix | every A01–A24 row PASS in `verification/closure-matrix-eng004.md`, devnet rows backed by files in `verification/devnet/` | 7 PASS, 17 BLOCKED |
| G2 Deployment ceiling | final locked capital and peak funding under the approved ceiling at a dated SOL/USD quote (`verification/local/cost-report-eng004.md`) | **FAIL** at $55.13/SOL (see cost report) |
| G3 Release SHA | clean commit; `target/deploy/orbshot_core_program.so` rebuilt byte-identical from it; SHA-256 recorded | local checkpoint only |
| G4 Devnet procedure | `verification/devnet-plan-eng004.md` Tracks D and L complete | not started (ORE-on-devnet decision open) |
| G5 Keys | upgrade authority on hardware/multisig; keeper, admission grant issuer and governance are four distinct keys; none on the API host except the grant issuer | not provisioned |
| G6 External services | Pyth Pro contract and key, MagicBlock TEE access for the mainnet validator, RPC provider(s) with `getProgramAccounts` | not provisioned |
| G7 Backups | Postgres backup + restore drill and proof-archive replication run against the candidate schema | v1 drill only (`verification/restore-drill.json`) |
| G8 Audit | external review of `programs/orbshot-core` and `crates/orbshot-spec` | not started |

## 2. Artifacts (SHA-scoped)

For the release SHA, store under `docs/verification/mainnet/<sha>/`:
`binary.json` (ELF bytes, SHA-256, toolchain), `rules.json` (encoded rules and
`rulesHash`), `deploy.json` (same shape as `local/deploy-rehearsal-current.json`
with real signatures), `config.json` (config/arena/rules accounts after init),
`ore-pin.json` (ORE ProgramData upgrade slot at approval). Generate the binary
and size facts with `python3 -I scripts/binary_size.py`.

## 3. Deploy (only after §1)

1. Build: `cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml`.
   Confirm the SHA-256 matches G3.
2. Fund the deploy payer with the **minimum starting balance** from the cost
   report for the current rent rate plus a fee margin. The stock CLI funds the
   buffer at its own rent quote; the buffer is drained back to the payer by the
   loader at deploy, so the payer's peak is the buffer, not buffer + ProgramData.
3. `solana program write-buffer target/deploy/orbshot_core_program.so --use-rpc`,
   then `solana program deploy --buffer <BUFFER> --program-id <PROGRAM_KEYPAIR> --upgrade-authority <AUTH> --use-rpc`.
   If the write is interrupted, resume with the same buffer; if abandoned,
   `solana program close <BUFFER>` returns its lamports.
4. Wait one slot (a program deployed in slot N is invocable from N+1).
5. `initialize_config` and `publish_rules` with the SDK v2 admin builders
   (`CoreIx.initializeConfig`, `CoreIx.publishRules`), exactly as
   `scripts/src/core-deploy-rehearsal.ts` does; then `set_ore_pin` with the ORE
   ProgramData slot recorded in `ore-pin.json`, and `set_admission_signer` to the
   grant issuer.
6. Move the upgrade authority to the multisig (`solana program set-upgrade-authority`)
   and the program admin with `propose_admin` / `accept_admin`.
7. Start the worker v2 and the API with `/v2` enabled (env in §4). Keep
   admissions paused (`set_pause`) until §5's checks are green.

## 3a. Beta-specific steps (after §3 step 5)

1. `set_allowed` (SDK `CoreIx.setAllowed(admin, wallet, true)`) for each approved beta wallet; each entry locks 535,600
   lamports of rent (refunded on removal). Count entries in the cost gate.
2. Confirm `set_ore_pin` equals the ORE ProgramData slot read at H0; a
   mismatch pauses mining joins (`OreUpgraded`) without touching market play.
3. PER permission prefund: `init_shot` funds `rent(256)` on the TEE (live ACL
   allocates 101 bytes; the reserve absorbs SDK/ACL size drift). Check the
   keeper balance covers `seats × (shot rent + magic prefund)` per round.
4. The keeper delegates each record and verifies it with `mark_ready` in one
   transaction (8 s start lead). Alert if any round cancels `NotReady`.

## 4. Services

Worker v2 (`services/worker/src/v2/main.ts`): `ORBSHOT_V2_PROGRAM_ID`,
`SOLANA_RPC_URL`, `KEEPER_KEYPAIR`, `ADMISSION_KEYPAIR`, `PYTH_API_KEY`,
`PYTH_SIGNED_PRICE_URL`, `PYTH_SIGNER_REGISTRY`, `PROOF_DIR`,
`MAGIC_TEE_RPC_URL`, `MAGIC_PERMISSION_PROGRAM_ID`, `WORKER_ID`,
`WORKER_METRICS_PORT` (default 9466), `DATABASE_URL`. It refuses to start
without the Pyth or TEE settings. Run two replicas: the DB lease and fencing
epoch elect one leader; a stale leader's writes are rejected.

API (`services/api`): `ORBSHOT_V2_PROGRAM_ID`, `GRANT_ISSUER_KEYPAIR` enable
`/v2`; contract in `packages/contracts/openapi-v2.json`, stream messages in
`packages/contracts/schemas/ws-v2.schema.json`.

### 4a. Launch (V2 compose stack, ORB-QA-003)

The stack is `infra/compose/v2.yml`: its own Postgres (`orbshot_v2`, never
shared with the V1 tables), a one-shot migration job, market gateway, worker
(scale `worker-v2` to 2 for a hot standby), V2-only API (`ORB_API_V1=off`)
and the player web app on the same origin. The env file holds network, RPC,
PER, Pyth key reference, secrets directory and the web build profile.

```bash
export ORB_V2_ENV=/etc/orbshot/v2.env           # never committed
infra/ops/v2.sh launch                           # clean tree only; images tagged <sha12>; pre-launch backup when a DB exists
infra/ops/v2.sh verify                           # ready=true through the web origin; profile, program, genesis; service states
docker compose --env-file "$ORB_V2_ENV" -f infra/compose/v2.yml up -d --scale worker-v2=2 --no-recreate   # hot standby
infra/ops/v2.sh releases                         # launch/rollback history on this host
```

Every service checks the RPC genesis against `ORB_NETWORK`, the program and
the profile at start; the web build refuses an API whose genesis, program or
profile differs from its pin.

Migrations: `pnpm --filter @orbshot/worker migrate` (forward-only; verified from
empty and from a populated v1 database by `infra/ops/migration-repro.sh`).

## 5. Monitoring

Scrape `:9466/metrics` (worker v2) next to the v1 worker (9464) and API (9465).

| Signal | Metric / query | Page when |
|---|---|---|
| Leader alive | `orbshot_v2_leader_lease_remaining_seconds` | < 0 for 30 s |
| Takeovers | `orbshot_v2_leader_epoch` | increases more than twice an hour |
| Arena stuck | `orbshot_v2_arena_phase` | same non-`waiting` phase > 10 min, or `paused` unplanned |
| Stuck keeper action | `orbshot_v2_recovery_max_attempts{step}` | ≥ 10 for any step |
| Player liabilities | `orbshot_v2_unresolved_settlement_components{component}` | non-zero 30 min after the bound ORE round ended |
| Proof replication | `orbshot_v2_proof_refs_unreplicated` | > 0 for 15 min |
| ORE pin drift | `orbshot_v2_open_alerts{kind="ore_pin_drift"}` | any (critical; admissions stop automatically) |
| Stream liveness | `orbshot_v2_last_event_age_seconds` | > 120 s while the arena is not `waiting` |
| Worker errors | `rate(orbshot_v2_scheduler_ticks_total{outcome="error"}[5m])` | > 0.2/s |

Detail queries: `select * from recovery_status where outstanding order by attempts desc`;
`select * from arena_state`; `select * from alerts where resolved_at is null`.

## 6. Recovery procedures

All recovery runs from RPC with `orbshot2` (no API, DB or worker needed).
Add `--dry-run` first; `--json` for logs.

| Situation | Action |
|---|---|
| Worker down mid-round | `orbshot2 finish-round <id> --keypair <payer> --archive <PROOF_DIR copy> --tee <MAGIC_TEE_RPC_URL>`; then `close-eligible <id>`. The planner only takes actions the program accepts in the current state. |
| Player unpaid after result | `orbshot2 claim <id> [--wallet <w>]` pays only the wallet recorded in the entry. |
| Lobby never sealed / not ready by t0 | `orbshot2 cancel-timeout <id>`; refunds follow from `claim`. |
| ORE settlement pending | `orbshot2 checkpoint`, `settle-sol`, `claim-ore <id>` in that order; `release <id>` for unused mining principal. |
| Disputed result | `orbshot2 verify-proof <id>` (commitment, winners, entitlements, map) and `orbshot2 verify-archive <dir>` (Pyth bytes vs on-chain Evidence). |
| ORE upgraded (pin drift) | Admissions stop (`ProviderChanged`). Review the new ORE binary, then governance `set_ore_pin`; rounds already bound settle against the original official round. |
| Leader split-brain suspicion | Nothing to do on chain: fencing rejects the stale leader. Stop the older replica; check `orbshot_v2_leader_epoch`. |
| DB loss | Restore from backup; the chain is authoritative (chain-wins reconciliation). Rounds in flight finish with `orbshot2`. |
| Emergency stop | Governance `set_pause` (admissions; in-flight rounds still settle and refund). |

## 7. Rollback

### 7a. Services (no program change)

```bash
export ORB_V2_ENV=/etc/orbshot/v2.env
infra/ops/v2.sh releases                         # pick the previous tag
infra/ops/v2.sh rollback <previous sha12>        # backup first, then the old images (no rebuild), then verify
```

Migrations are additive, so an older tag runs on the newer schema. If a
release ever carries a destructive migration, roll back by restoring the
pre-launch backup with the services stopped:

```bash
docker compose --env-file "$ORB_V2_ENV" -f infra/compose/v2.yml stop worker-v2 api-v2 market-gateway-v2 web-v2
ORB_COMPOSE_FILE=infra/compose/v2.yml ORB_COMPOSE_ENV="$ORB_V2_ENV" ORB_PG_SERVICE=postgres-v2 \
  infra/ops/restore.sh var/backups/v2-pre-<sha>-<stamp> orbshot_v2
ORB_V2_TAG=<previous sha12> docker compose --env-file "$ORB_V2_ENV" -f infra/compose/v2.yml up -d --no-build --wait
```

The database is a read model: the worker reconciles from chain (chain wins),
and any round in flight finishes with `orbshot2` (§6).

### 7b. Admissions (governance)

Pause admissions before any program rollback or when a release misbehaves;
in-flight rounds still settle and refund. The admin is the multisig: print
the exact instruction and submit it as a multisig proposal.

```bash
infra/ops/v2.sh pause-ix --admin <multisig vault>     # set_pause flags=1: program, accounts, data (hex/base64), current flags
(cd scripts && ./node_modules/.bin/tsx src/v2-governance.ts unpause --admin <multisig vault> --rpc "$SOLANA_RPC_URL")
```

`--send --keypair` exists for local and devnet rehearsals only; the tool
refuses to sign when the RPC's genesis is mainnet-beta.

### 7c. Program

The program is upgradeable by the multisig. A rollback redeploys the previous
SHA's ELF through the same buffer flow, only while the arena is `waiting` (no
active round) and admissions are paused (§7b). Account layouts are pinned
sizes; a rollback across a layout change is not allowed.

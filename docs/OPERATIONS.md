# Operations runbook (devnet)

This covers deploying, operating and recovering the Orbshot services on Solana devnet (ORB-ENG-002 §11). Devnet SOL is test currency with no monetary value.

**What the backend is.** It is a coordinator and read-model provider. It is not a custodian or an adjudicator. Every fund movement is a program instruction that anyone can send. If the services stop, rounds can be delayed or cancelled under the program's rules, but a result is never manufactured.

## 1. Deploy

```bash
cp .env.example .env            # fill SOLANA_RPC_URL, PYTH_API_KEY, ORB_PG_PASSWORD
openssl rand -hex 32 > keys/api-auth.secret && chmod 600 keys/api-auth.secret
docker compose --env-file .env -f infra/compose/docker-compose.yml --profile app up -d --build
```

- **Images.** One image per service is built from `infra/docker/Dockerfile`. Each pins Node 24.21.0 and pnpm 11.17.0, installs from the frozen lockfile, typechecks during the build and runs as the non-root `node` user. The root filesystem is read-only, all capabilities are dropped and `no-new-privileges` is set.
- **Order.** `postgres` starts first and must be healthy. The `migrate` job then applies pending migrations and exits. `worker`, `api` and `market-gateway` start after it.
- **Secrets.** Files in `keys/` (gitignored) are mounted read-only at `/run/secrets`: `keeper_keypair`, `sponsor_keypair` and `api_auth_secret`. They are never baked into an image or passed as environment variables. `PYTH_API_KEY` is an environment variable on the worker and gateway only; it never reaches a browser, a tick or a log.
- **Startup guard.** Every service checks the devnet genesis hash and refuses to start on any other cluster (T23).
- **Keys.** The keeper (fee payer), sponsor (rent) and admin/upgrade keys are separate. The worker refuses to start if the keeper or sponsor is the admin. Neither the keeper nor the sponsor can move principal.
- **Network exposure.** The API listens on `127.0.0.1:8080`. Put TLS termination and the `API_ORIGIN_ALLOWLIST` origins in front of it. The `/metrics` ports stay inside the compose network.

Health:

| Endpoint | Meaning |
|---|---|
| `GET /health/live` | API process is up |
| `GET /health/ready` | Database and chain are reachable and startup checks passed; separate from admission |
| `worker:9464/metrics`, `market-gateway:9466/metrics`, `api:9465/metrics` | Prometheus; compose health checks use them |

## 2. Operator controls

Operators can only stop **new** rounds. They can never deny claims, select winners or change the rules of a funded round.

```bash
pnpm --filter @orbshot/worker ops-pause pause "reason"   # soft pause: no new rounds
pnpm --filter @orbshot/worker ops-pause resume
pnpm --filter @orbshot/worker ops-pause status
```

- **On-chain pause.** The admin key calls `set_pause`, which blocks `create_round` and `join_round` only. `claim_for`, `cancel_timeout`, reveals and settlement still work.
- **Program upgrades.** `pnpm --filter @orbshot/scripts upgrade-check` refuses unless nothing is live: no active round, non-terminal round, open vault or delegated record. Deploy, then run `upgrade-check -- --after`, which requires the deployed bytes to equal the local build.

## 3. Incidents

| Incident | Detect | Do |
|---|---|---|
| Market or Pyth stream outage | `MarketNotLive`, `SourceAgeHigh`, `StreamStale`; quality `INDICATIVE` or `STALE` | Nothing is faked. The stream falls back to the ER feed, labeled `INDICATIVE`, or freezes as `STALE`. If signed evidence is failing too, see the next row. |
| Signed evidence failing | `EvidenceFailureSpike`, `pyth_auth` alert (the worker soft-pauses itself on 401/403), `BaselineLate` | Fix the key or entitlement, then resume. A round that misses its evidence cancels at its deadline, and everyone gets their full entry back through `cancel_timeout` and `claim_for`. |
| PER/TEE outage | PER clock skew metric is null, `stuck_*` alerts | Pause new rounds. Escrow stays on base. Records come back when the TEE does (`seal_and_return_shot`). Otherwise the settlement deadline refunds everyone. |
| API or database outage | `ServiceDown`, `/health/ready` 503 | Players recover directly through the CLI and base RPC: `orbshot cancel-timeout` and `orbshot claim`. Restart the service. Restore the database if needed (§4), let the indexer rebuild from chain, and reconcile before resuming. |
| Indexer lag | `IndexLag` | Responses carry `stale` and `as_of_slot`. Payouts are never inferred. `tsx services/worker/src/replay.ts <round>` re-indexes and compares the result with chain. |
| Fee payer low | `KeeperBalanceLow` | Fund the keeper or sponsor from devnet test SOL. New rounds pause below `KEEPER_MIN_LAMPORTS`. Player claims stay possible because any wallet can pay the fee. |
| Vault mismatch | `AccountingDiscrepancy` (the reconciler pauses new rounds itself) | Audit the entries and transfer deltas on chain. Never sweep the vault or reassign funds. Accounting alerts are not auto-resolved. |
| Suspected privacy leak | — | Pause new rounds, isolate the affected logs or service, and preserve evidence. Rounds settle or refund by the fixed rules. |
| Upgrade needed | — | Pause, let funded or delegated rounds finish, pass `upgrade-check`, deploy, pass `upgrade-check -- --after`, record the manifest, resume. |

## 4. Backup, restore, archive

```bash
infra/ops/backup.sh                       # var/backups/<stamp>: pg_dump + proofs.tar.gz + SHA256SUMS
infra/ops/restore.sh <dir> [db]           # default target: scratch db orbshot_restore_test
infra/ops/restore-drill.sh                # backup -> restore -> row-hash compare -> archive verify
pnpm --filter @orbshot/worker verify-archive -- --out report.json
```

- **Database.** Postgres is a read model and can be rebuilt from chain. A fresh database re-indexes program history on worker start. Back it up daily (`backup.sh` from cron) and run the drill after changes. The last drill result is in `docs/verification/restore-drill.json`.
- **Proof archive.** The archive (`PROOF_DIR`, the `proofs` volume) is content-addressed: `objects/sha256/<aa>/<sha256>.bin` plus `rounds/<round>/manifest.json`. `verify-archive` needs only the directory and a base RPC. It checks each object's own hash, the Ed25519 signature, that the signer is in the official Pyth storage, and that the payload hash equals the on-chain `Evidence` account. The API re-hashes every object before serving it, and reports `PROOF_INCOMPLETE` instead of serving missing or corrupt bytes.
- **Retention.** Keep objects for at least 90 days. Nothing deletes them automatically.
- **Devnet resets.** A devnet reset erases chain history. If that happens, pause admissions and present the old rounds as historical evidence only.

## 5. Release checks

```bash
pnpm --filter @orbshot/scripts baseline         # docs/verification/current-baseline.json
pnpm --filter @orbshot/scripts certify-assets   # docs/verification/assets.json
cargo test -p orbshot && pnpm -r test && python3 fixtures/reference_model.py --check
```

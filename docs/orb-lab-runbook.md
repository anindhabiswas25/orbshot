# Orb lab runbook (ORB-LAB-001)

The orb lab is a devnet-only stack for the V2 live market path: the V2 market
gateway, the V2 API (with the read-only `/lab/orb` page), the V2 worker
(arena scheduler and keeper), a separate `orbshot_lab` database and proof
directory. It runs against the isolated privacy-harness deployment of
orbshot-core. It never touches mainnet, real funds or a production key.

| Item | Value |
|---|---|
| Cluster | devnet, genesis `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |
| Program | `5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig` (harness, not the production id) |
| Pinned ELF | sha256 `4bf966a842eeb3d28991c8337e65567d738c63f9440f7f2224a9e40139d1c32f`, 130,616 bytes |
| Upgrade authority / config admin / keeper | `D7oHkk6kSxrPXzCyTBkyjj4fs3jEJQKWytYSmnBaiXvQ` (`keys/keeper-keypair.json`, devnet only) |
| Admission (grant) signer | `FLPLRteZFDdo7wBXGuxwFd32M6JDTJApziWJK4425vWE` (`keys/harness/admission.json`) |
| Test wallets | `keys/harness/player0..5.json`, `observer.json` (gitignored) |
| Pin source | `packages/sdk/src/v2/lab/index.ts` (`LAB_DEPLOYMENTS`) |

Every service resolves the lab profile at start: `ORB_PROFILE=lab`,
`ORB_NETWORK=devnet`, devnet genesis, an allowlisted program id and an on-chain
ELF hash equal to the pin. Any mismatch stops the service before it signs.
Production images are built without the lab modules
(`infra/docker/prune-production.sh`), so `ORB_PROFILE=lab` alone cannot enable
the lab there.

## Prerequisites

* `.env` with `SOLANA_RPC_URL` (devnet), `PYTH_API_KEY`, `DATABASE_URL`,
  `ORB_PG_PASSWORD`. Never commit or print it.
* Postgres running (`docker compose --env-file .env -f infra/compose/docker-compose.yml up -d`).
* `keys/keeper-keypair.json`, `keys/harness/*.json`, `keys/api-auth.secret`.
* Devnet SOL on the keeper (each round costs fees plus temporary rent) and on
  the test wallets (entry 0.1 SOL each, returned through refunds and payouts).

## Start

```sh
# Local processes (logs and pids under var/lab/, API on 127.0.0.1:8090):
scripts/lab/lab-local.sh start
scripts/lab/lab-local.sh status      # gateway /health/ready and API /v2/health/ready

# Or the Compose profile (lab-built images, own database and volumes):
docker compose --env-file .env -f infra/compose/lab.yml up -d --build
```

Paid offers are made only while the gateway's readiness row is fresh and
ready (`REQUIRE_MARKET_READY=true`, maximum age 5 s).

## Observe

```sh
# Read-only browser page (no wallet, no token):
open http://127.0.0.1:8090/lab/orb

# Command-line observer:
pnpm --filter @orbshot/cli exec tsx src/v2.ts watch-market --api http://127.0.0.1:8090 --seconds 120
```

## Set up and fund test wallets (devnet only)

```sh
cd scripts
./node_modules/.bin/tsx --env-file=../.env src/lab/setup.ts                       # sixth wallet + allowlist
./node_modules/.bin/tsx --env-file=../.env src/lab/setup.ts --fund-from <devnet keypair> --max-sol 2
```

`setup.ts` refuses anything but the pinned lab deployment, prints public keys
only and never moves more than `--max-sol`.

## Live acceptance run

```sh
cd scripts
RUN=../var/lab/runs/main-$(date -u +%Y%m%dT%H%M%SZ)
./node_modules/.bin/tsx src/lab/browser.ts --out $RUN/browser --minutes 150 &
./node_modules/.bin/tsx --env-file=../.env src/lab/run.ts --out $RUN \
  --plan two,two,tie,five6,noshot2,noshot3,drop,apirestart,expire,two,...
./node_modules/.bin/tsx src/lab/analyze.ts --run $RUN --out ../docs/verification/orb-lab/<sha>
```

Scenarios (`run.ts`): `two`, `tie`, `five6` (five players plus a sixth
allowlisted wallet that must wait for free), `noshot2`, `noshot3`, `drop`
(client stream loss), `apirestart`, `expire` (an offered wallet never
consents), `gating` (the gateway is stopped while the roster queues: no offer
may appear until it is ready again), `sourceloss` (the gateway restarts
against an unreachable Pyth stream mid-window), `feedstop` (the feed stops
inside a running gateway; needs the relay below). `--start-index N` continues
the window numbering of an interrupted run. Raw evidence stays in
`var/lab/runs/` (gitignored); `analyze.ts` writes metrics, compact traces and
the edit samples. `clock.ts` measures the devnet and PER clock offsets
against the host clock (write it to `$RUN/clock.json` before analysing).

### Feed stop inside a running gateway

```sh
cd scripts && ./node_modules/.bin/tsx src/lab/pyth-relay.ts --port 9478 &   # lab only; never logs the key
PYTH_STREAM_URLS=ws://127.0.0.1:9478/v1/stream/0,ws://127.0.0.1:9478/v1/stream/1,ws://127.0.0.1:9478/v1/stream/2 \
  ../scripts/lab/lab-local.sh restart-gateway
PYTH_STREAM_URLS=ws://127.0.0.1:9478/v1/stream/0,ws://127.0.0.1:9478/v1/stream/1,ws://127.0.0.1:9478/v1/stream/2 \
  ./node_modules/.bin/tsx --env-file=../.env src/lab/run.ts --out $RUN --plan feedstop,sourceloss,two
../scripts/lab/lab-local.sh restart-gateway                                   # back to Pyth directly
pkill -f src/lab/pyth-relay.ts
```

`GET http://127.0.0.1:9478/pause?ms=7000` drops upstream frames for 7 s while
both sockets stay open; `/health` reports forwarded and dropped frames.

### Service control during a run

`scripts/lab/lab-local.sh restart-api | restart-gateway | restart-worker |
stop-gateway | start-gateway`. Log every manual restart in `$RUN/log.jsonl`
as a `"step":"fault"` line so the analysis lists it. The worker releases
its lease on a clean stop, so a restarted worker leads at once.

## Shut down

```sh
scripts/lab/lab-local.sh stop                    # SIGTERM; each service drains
docker compose -f infra/compose/lab.yml down      # Compose profile
```

A round in progress is safe to leave: the program refunds every entry after
the settlement deadline (`cancel_timeout`, permissionless). To finish it
immediately from RPC alone:

```sh
pnpm --filter @orbshot/cli exec tsx src/v2.ts finish-round <round> --keypair keys/keeper-keypair.json \
  --program 5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig --archive var/lab/proofs --tee https://devnet-tee.magicblock.app
```

## Clean up

1. Stop the services (above) and confirm no lab process is left:
   `pgrep -fa "src/v2/main.ts|src/main.ts|src/lab/"`.
2. Confirm no lab round is active: `orbshot2 discover --program 5BZGA4YS…`
   lists the latest rounds and their status. Rent of finished rounds is
   reclaimed by the keeper's close actions.
3. Drop lab state when it is no longer needed:
   `docker exec orbshot-postgres-1 psql -U orbshot -d orbshot -c "drop database orbshot_lab"`,
   `rm -rf var/lab` (raw runs, logs, proofs), or
   `docker compose -f infra/compose/lab.yml down -v`.
4. Test SOL can stay on the test wallets; it is valueless devnet SOL.
5. The harness program stays deployed at its own id. Never upgrade a shared
   deployment, and never install the harness at a production address.

#!/usr/bin/env bash
# Track B (ORB-QA-003): the local combined stack.
#
# The production builds of the worker (v2), API (V2-only), market gateway and
# browser app, against a local chain that carries the candidate orbshot-core
# ELF and byte-exact official ORE, with lab-only adapters for VRF, Pyth
# signing and the PER (scripts/src/local/). Valueless local SOL only. Every
# controlled input is listed in var/local/deployment.json.
#
#   scripts/local/local-combined.sh up        chain + adapters + services + web
#   scripts/local/local-combined.sh down
#   scripts/local/local-combined.sh status
#   scripts/local/local-combined.sh restart-{worker,api,gateway,adapters}
#   scripts/local/local-combined.sh stop-{worker,api}  /  start-{worker,api}
#
# The admission budget is set from stage times measured on this stack
# (LOCAL_BUDGET_*), never the production defaults: the local base layer
# confirms in one 400 ms slot. The production budget is assessed separately
# against mainnet measurements (timing-budget.json).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
L="$ROOT/var/local"
mkdir -p "$L/logs" "$L/proofs" "$L/pids"
TSX="$ROOT/scripts/node_modules/.bin/tsx"

PYTH_API_KEY_FILE_VALUE=$(grep -E '^PYTH_API_KEY=' "$ROOT/.env" | head -1 | cut -d= -f2- || true)
BASE_DB=$(grep -E '^DATABASE_URL=' "$ROOT/.env" | head -1 | cut -d= -f2-)
export PYTH_API_KEY="$PYTH_API_KEY_FILE_VALUE"
export DATABASE_URL="${BASE_DB%/*}/${LOCAL_DB_NAME:-orbshot_local}"
export ORB_PROFILE=production ORB_NETWORK=localnet ORB_API_V1=off
export ORBSHOT_V2_PROGRAM_ID=EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N
export SOLANA_RPC_URL="${LOCAL_RPC_URL:-http://127.0.0.1:8899}"
export MAGIC_TEE_RPC_URL=http://127.0.0.1:7799
export PYTH_SIGNED_PRICE_URL=http://127.0.0.1:9480/v1/price
export PROOF_DIR="$L/proofs"
export KEEPER_KEYPAIR="$ROOT/keys/local/keeper.json"
export ADMISSION_KEYPAIR="$ROOT/keys/local/admission.json"
export GRANT_ISSUER_KEYPAIR="$ROOT/keys/local/admission.json"
export API_AUTH_SECRET_REF="var/local/api-auth.secret"
export API_PORT="${LOCAL_API_PORT:-8091}" API_HOST=127.0.0.1
export API_PUBLIC_URL="http://127.0.0.1:${LOCAL_WEB_PORT:-5180}"
export API_METRICS_PORT=9485 WORKER_METRICS_PORT=9486 GATEWAY_V2_PORT=9471
export ARENA_SEATS="${LOCAL_ARENA_SEATS:-5}" REQUIRE_MARKET_READY=true
export API_RATE_LIMITS="20000,600,6000"
export BUDGET_SEAL_S="${LOCAL_BUDGET_SEAL_S:-1}" BUDGET_PREP_S="${LOCAL_BUDGET_PREP_S:-15}" BUDGET_FINALIZE_S="${LOCAL_BUDGET_FINALIZE_S:-10}"
export BUDGET_MAPPING_S="${LOCAL_BUDGET_MAPPING_S:-4}" BUDGET_DEPLOY_S="${LOCAL_BUDGET_DEPLOY_S:-2}" BUDGET_RETRY_S="${LOCAL_BUDGET_RETRY_S:-2}"
export FAST_SLOT_S="${LOCAL_FAST_SLOT_S:-0.4}" GUARD_SLOTS=8
[ -f "$ROOT/var/local/api-auth.secret" ] || (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$ROOT/var/local/api-auth.secret")

PG_CONTAINER=${ORB_PG_CONTAINER:-orbshot-postgres-1}
ensure_db() {
  if ! docker exec "$PG_CONTAINER" psql -U orbshot -d orbshot -tAc "select 1 from pg_database where datname='orbshot_local'" | grep -q 1; then
    docker exec "$PG_CONTAINER" psql -U orbshot -d orbshot -c "create database orbshot_local" >/dev/null
    echo "created database orbshot_local"
  fi
  (cd "$ROOT/services/worker" && "$TSX" src/migrate.ts)
}
svc() { # name dir cmd...
  local name=$1 dir=$2; shift 2
  if [ -f "$L/pids/$name" ] && kill -0 "$(cat "$L/pids/$name")" 2>/dev/null; then echo "$name already running"; return; fi
  (cd "$ROOT/$dir" && exec "$@") >>"$L/logs/$name.log" 2>&1 &
  echo $! >"$L/pids/$name"
  echo "$name pid $!"
}
stopsvc() { # name [signal]
  local f="$L/pids/$1" sig=${2:-TERM}
  [ -f "$f" ] || return 0
  local p; p=$(cat "$f")
  # tsx runs the service in a child node process: a KILL must reach it too
  # (tsx forwards TERM/INT itself; a KILL to the wrapper alone would orphan it).
  if kill -0 "$p" 2>/dev/null; then [ "$sig" = KILL ] && pkill -KILL -P "$p" 2>/dev/null; kill -"$sig" "$p"; for _ in $(seq 1 40); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done; kill -0 "$p" 2>/dev/null && kill -KILL "$p"; fi
  rm -f "$f"; echo "$1 stopped ($sig)"
}
wait_http() { for _ in $(seq 1 ${2:-60}); do curl -sf -m 2 "$1" >/dev/null && return 0; sleep 1; done; echo "timeout waiting for $1" >&2; return 1; }

case "${1:-}" in
  chain) (cd "$ROOT/scripts" && "$TSX" src/local/chain.ts start) ;;
  up)
    [ "${LOCAL_KEEP_CHAIN:-0}" = 1 ] || (cd "$ROOT/scripts" && "$TSX" src/local/chain.ts start)
    ADAPTERS_QUIET=1 svc adapters scripts "$TSX" src/local/adapters.ts
    wait_http http://127.0.0.1:7790/status
    ensure_db
    svc market-gateway services/market-gateway "$TSX" src/v2/main.ts
    svc api services/api "$TSX" src/main.ts
    svc worker services/worker "$TSX" src/v2/main.ts
    VITE_ORB_DEPLOYMENT=local-combined ORB_WEB_API="http://127.0.0.1:$API_PORT" svc web apps/web ./node_modules/.bin/vite --port "${LOCAL_WEB_PORT:-5180}" --strictPort --bypass-lock --host 127.0.0.1
    wait_http "http://127.0.0.1:$API_PORT/v2/health/ready" 90 || true
    ;;
  down)
    for n in web worker api market-gateway adapters; do stopsvc $n; done
    (cd "$ROOT/scripts" && "$TSX" src/local/chain.ts stop)
    ;;
  restart-worker) stopsvc worker; svc worker services/worker "$TSX" src/v2/main.ts ;;
  restart-api) stopsvc api; svc api services/api "$TSX" src/main.ts ;;
  restart-gateway) stopsvc market-gateway; svc market-gateway services/market-gateway "$TSX" src/v2/main.ts ;;
  restart-web) stopsvc web; VITE_ORB_DEPLOYMENT=local-combined ORB_WEB_API="http://127.0.0.1:$API_PORT" svc web apps/web ./node_modules/.bin/vite --port "${LOCAL_WEB_PORT:-5180}" --strictPort --bypass-lock --host 127.0.0.1 ;;
  restart-adapters) stopsvc adapters; ADAPTERS_QUIET=1 svc adapters scripts "$TSX" src/local/adapters.ts ;;
  stop-worker) stopsvc worker "${2:-TERM}" ;;
  # Hot standby (lease drills): same database, its own identity, no metrics port.
  start-standby) WORKER_ID=standby WORKER_METRICS_PORT=0 svc worker2 services/worker "$TSX" src/v2/main.ts ;;
  stop-standby) stopsvc worker2 "${2:-TERM}" ;;
  start-worker) svc worker services/worker "$TSX" src/v2/main.ts ;;
  stop-api) stopsvc api ;;
  stop-gateway) stopsvc market-gateway ;;
  start-gateway) svc market-gateway services/market-gateway "$TSX" src/v2/main.ts ;;
  start-api) svc api services/api "$TSX" src/main.ts ;;
  env) env | grep -E '^(ORB_|ORBSHOT_|SOLANA_RPC_URL|MAGIC_|PYTH_SIGNED|API_PORT|BUDGET_|FAST_SLOT|ARENA_SEATS)' | sort ;;
  status)
    for n in adapters market-gateway api worker web; do
      f="$L/pids/$n"; if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$n up ($(cat "$f"))"; else echo "$n down"; fi
    done
    curl -s -m 3 "http://127.0.0.1:$GATEWAY_V2_PORT/health/ready" || true; echo
    curl -s -m 3 "http://127.0.0.1:$API_PORT/v2/health/ready" || true; echo
    ;;
  *) echo "usage: $0 up|down|status|chain|env|restart-{worker,api,gateway,adapters,web}|stop-worker [SIG]|start-worker|stop-api|start-api" >&2; exit 2 ;;
esac

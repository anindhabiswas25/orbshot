#!/usr/bin/env bash
# Orbshot devnet orb lab, run as local processes (ORB-LAB-001 §A.2). The Compose
# equivalent is infra/compose/lab.yml. DEVNET ONLY.
#
#   scripts/lab/lab-local.sh start     # migrate orbshot_lab, start gateway, API, worker
#   scripts/lab/lab-local.sh status    # pids and readiness
#   scripts/lab/lab-local.sh stop      # SIGTERM all three (they drain)
#   scripts/lab/lab-local.sh restart-api
#
# Reads SOLANA_RPC_URL, PYTH_API_KEY and DATABASE_URL from .env (never printed).
# The lab uses its own database (orbshot_lab on the same Postgres), proof
# directory and logs under var/lab/, the harness program id and isolated keys.
# Every service re-verifies the pin (genesis, program id, on-chain ELF sha256)
# and refuses to start on any mismatch.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LAB="$ROOT/var/lab"
mkdir -p "$LAB/logs" "$LAB/proofs" "$LAB/pids"
TSX="$ROOT/scripts/node_modules/.bin/tsx"

set -a
# shellcheck disable=SC1091
. "$ROOT/.env"
set +a
case "${SOLANA_RPC_URL:-}" in *mainnet*) echo "refusing a mainnet RPC" >&2; exit 1 ;; esac
LAB_DB_URL="${DATABASE_URL%/*}/orbshot_lab"
export ORB_PROFILE=lab ORB_NETWORK=devnet
export ORBSHOT_V2_PROGRAM_ID=5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig
export DATABASE_URL="$LAB_DB_URL"
export PROOF_DIR="$LAB/proofs"
export MAGIC_TEE_RPC_URL="${MAGIC_TEE_RPC_URL:-https://devnet-tee.magicblock.app/}"
export KEEPER_KEYPAIR="$ROOT/keys/keeper-keypair.json"
export ADMISSION_KEYPAIR="$ROOT/keys/harness/admission.json"
export GRANT_ISSUER_KEYPAIR="$ROOT/keys/harness/admission.json"
export API_AUTH_SECRET_REF="$ROOT/keys/api-auth.secret"
export API_PORT="${ORB_LAB_API_PORT:-8090}" API_HOST=127.0.0.1
export API_PUBLIC_URL="http://127.0.0.1:$API_PORT"
export API_METRICS_PORT=9475 WORKER_METRICS_PORT=9476 GATEWAY_V2_PORT=9470
export ARENA_SEATS=5 REQUIRE_MARKET_READY=true
# Every lab client (6 players, observer, browser) shares one loopback IP; the
# per-IP production defaults (600,20,30 per minute) would throttle them.
export API_RATE_LIMITS="${ORB_LAB_RATE_LIMITS:-20000,600,6000}"

svc() { # name dir entry
  local name=$1 dir=$2 entry=$3
  if [ -f "$LAB/pids/$name" ] && kill -0 "$(cat "$LAB/pids/$name")" 2>/dev/null; then echo "$name already running"; return; fi
  (cd "$ROOT/$dir" && exec "$TSX" "$entry") >>"$LAB/logs/$name.log" 2>&1 &
  echo $! >"$LAB/pids/$name"
  echo "$name pid $!"
}
stopsvc() {
  local f="$LAB/pids/$1"
  [ -f "$f" ] || return 0
  local p; p=$(cat "$f")
  if kill -0 "$p" 2>/dev/null; then kill -TERM "$p"; for _ in $(seq 1 40); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done; kill -0 "$p" 2>/dev/null && kill -KILL "$p"; fi
  rm -f "$f"; echo "$1 stopped"
}
PG_CONTAINER=${ORB_PG_CONTAINER:-orbshot-postgres-1}
ensure_db() {
  if ! docker exec "$PG_CONTAINER" psql -U orbshot -d orbshot -tAc "select 1 from pg_database where datname='orbshot_lab'" | grep -q 1; then
    docker exec "$PG_CONTAINER" psql -U orbshot -d orbshot -c "create database orbshot_lab" >/dev/null
    echo "created database orbshot_lab"
  fi
  (cd "$ROOT/services/worker" && "$TSX" src/migrate.ts)
}

case "${1:-}" in
  start)
    ensure_db
    svc market-gateway services/market-gateway src/v2/main.ts
    svc api services/api src/main.ts
    svc worker services/worker src/v2/main.ts
    ;;
  stop) stopsvc worker; stopsvc api; stopsvc market-gateway ;;
  restart-api) stopsvc api; svc api services/api src/main.ts ;;
  restart-gateway) stopsvc market-gateway; svc market-gateway services/market-gateway src/v2/main.ts ;;
  restart-worker) stopsvc worker; svc worker services/worker src/v2/main.ts ;;
  stop-gateway) stopsvc market-gateway ;;
  start-gateway) svc market-gateway services/market-gateway src/v2/main.ts ;;
  status)
    for n in market-gateway api worker; do
      f="$LAB/pids/$n"; if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$n up ($(cat "$f"))"; else echo "$n down"; fi
    done
    curl -s -m 3 "http://127.0.0.1:$GATEWAY_V2_PORT/health/ready" || true; echo
    curl -s -m 3 "http://127.0.0.1:$API_PORT/v2/health/ready" || true; echo
    ;;
  *) echo "usage: $0 start|stop|status|restart-api|restart-gateway|restart-worker|stop-gateway|start-gateway" >&2; exit 2 ;;
esac

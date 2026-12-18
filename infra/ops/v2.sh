#!/usr/bin/env bash
# V2 (orbshot-core) service operations: launch, verify, back up, roll back.
# The commands the runbook (docs/mainnet-runbook-eng004.md §4, §7) uses.
#
#   ORB_V2_ENV=<env file> infra/ops/v2.sh launch            build + start images tagged with HEAD's sha
#   ORB_V2_ENV=<env file> infra/ops/v2.sh verify            health through the web origin, service states
#   ORB_V2_ENV=<env file> infra/ops/v2.sh backup [dir]      database dump + proof archive + checksums
#   ORB_V2_ENV=<env file> infra/ops/v2.sh rollback <tag>    back up, then run the images of an earlier tag
#   ORB_V2_ENV=<env file> infra/ops/v2.sh pause-ix [--admin <multisig>]   print the set_pause instruction
#   ORB_V2_ENV=<env file> infra/ops/v2.sh releases          tags launched on this host
#
# Launch refuses a dirty tree. Images are tagged with the 12-char commit sha,
# so a rollback is `rollback <older sha>` with no rebuild. Migrations are
# forward-only and additive: an older tag runs against the newer schema; a
# rollback across a destructive migration is not allowed (restore the
# pre-launch backup instead, with the services stopped).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENV_FILE="${ORB_V2_ENV:-$ROOT/infra/compose/v2.env}"
[ -f "$ENV_FILE" ] || { echo "env file $ENV_FILE not found (set ORB_V2_ENV)" >&2; exit 2; }
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$ROOT/infra/compose/v2.yml")
envval() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2-; }
WEB="http://127.0.0.1:$(envval ORB_V2_WEB_LISTEN || true)"
[ "$WEB" = "http://127.0.0.1:" ] && WEB="http://127.0.0.1:$(envval ORB_V2_WEB_PORT || echo 8280)"
[ "$WEB" = "http://127.0.0.1:" ] && WEB="http://127.0.0.1:8280"
REL="$ROOT/var/releases"
mkdir -p "$REL"

verify() {
  local body
  for _ in $(seq 1 90); do
    body=$(curl -fsS -m 3 "$WEB/v2/health/ready" 2>/dev/null) && break || sleep 2
  done
  [ -n "${body:-}" ] || { echo "not ready through $WEB" >&2; "${COMPOSE[@]}" ps >&2; return 1; }
  echo "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const d=j.data??j;console.log(JSON.stringify({ready:d.ready,reasons:d.reasons,profile:d.profile,program_id:d.program_id,genesis:d.genesis_hash,deployment:d.deployment}));process.exit(d.ready?0:1)})'
  "${COMPOSE[@]}" ps --format '{{.Service}} {{.State}} {{.Health}} {{.Image}}'
}

backup() {
  local out="${1:-$ROOT/var/backups/v2-$(date -u +%Y%m%dT%H%M%SZ)}" tmp
  tmp=$(mktemp -d)
  "${COMPOSE[@]}" cp worker-v2:/app/var/proofs "$tmp/proofs" >/dev/null 2>&1 || mkdir -p "$tmp/proofs"
  ORB_COMPOSE_FILE=infra/compose/v2.yml ORB_COMPOSE_ENV="$ENV_FILE" ORB_PG_SERVICE=postgres-v2 ORB_DB=orbshot_v2 PROOF_DIR="$tmp/proofs" "$ROOT/infra/ops/backup.sh" "$out"
  rm -rf "$tmp"
}

case "${1:-}" in
  launch)
    [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || { echo "dirty tree: commit first" >&2; exit 1; }
    TAG=$(git -C "$ROOT" rev-parse --short=12 HEAD)
    if "${COMPOSE[@]}" ps -q postgres-v2 2>/dev/null | grep -q .; then backup "$ROOT/var/backups/v2-pre-$TAG-$(date -u +%Y%m%dT%H%M%SZ)"; fi
    ORB_V2_TAG=$TAG "${COMPOSE[@]}" build
    ORB_V2_TAG=$TAG "${COMPOSE[@]}" up -d --wait
    verify
    echo "{\"at\":\"$(date -u +%FT%TZ)\",\"tag\":\"$TAG\",\"action\":\"launch\"}" >> "$REL/v2.jsonl"
    echo "launched $TAG"
    ;;
  verify) verify ;;
  backup) backup "${2:-}" ;;
  rollback)
    TAG="${2:?usage: rollback <tag>}"
    for s in worker market-gateway api; do docker image inspect "orbshot-$s:$TAG" >/dev/null || { echo "image orbshot-$s:$TAG not on this host" >&2; exit 1; }; done
    backup "$ROOT/var/backups/v2-pre-rollback-$TAG-$(date -u +%Y%m%dT%H%M%SZ)"
    ORB_V2_TAG=$TAG "${COMPOSE[@]}" up -d --no-build --wait
    verify
    echo "{\"at\":\"$(date -u +%FT%TZ)\",\"tag\":\"$TAG\",\"action\":\"rollback\"}" >> "$REL/v2.jsonl"
    echo "rolled back to $TAG"
    ;;
  pause-ix) shift; (cd "$ROOT/scripts" && ./node_modules/.bin/tsx src/v2-governance.ts pause --rpc "$(envval SOLANA_RPC_URL)" "$@") ;;
  releases) cat "$REL/v2.jsonl" 2>/dev/null || true ;;
  *) sed -n '2,18p' "$0" >&2; exit 2 ;;
esac

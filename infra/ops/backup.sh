#!/usr/bin/env bash
# Daily backup (ORB-ENG-002 §11): Postgres dump + proof archive + checksums.
# The database is a read model (rebuildable from chain); the archive holds
# signed evidence bytes. Neither is financial authority.
#
#   infra/ops/backup.sh [out_dir]        default var/backups/<UTC stamp>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${1:-$ROOT/var/backups/$STAMP}"
# V1 by default; the V2 stack: ORB_COMPOSE_FILE=infra/compose/v2.yml ORB_COMPOSE_ENV=<v2 env>
# ORB_PG_SERVICE=postgres-v2 ORB_DB=orbshot_v2 (infra/ops/v2.sh sets these).
COMPOSE=(docker compose --env-file "${ORB_COMPOSE_ENV:-$ROOT/.env}" -f "$ROOT/${ORB_COMPOSE_FILE:-infra/compose/docker-compose.yml}")
PG_SVC="${ORB_PG_SERVICE:-postgres}"
SRC_DB="${ORB_DB:-orbshot}"
mkdir -p "$OUT"
umask 077
# Consistent logical dump from inside the Postgres container (no password on argv).
"${COMPOSE[@]}" exec -T "$PG_SVC" pg_dump -U orbshot -d "$SRC_DB" --format=custom --no-owner > "$OUT/orbshot.pgdump"
PROOFS="${PROOF_DIR:-$ROOT/var/proofs}"
tar -C "$(dirname "$PROOFS")" -czf "$OUT/proofs.tar.gz" "$(basename "$PROOFS")"
( cd "$OUT" && sha256sum orbshot.pgdump proofs.tar.gz > SHA256SUMS )
echo "{\"at\":\"$STAMP\",\"git\":\"$(git -C "$ROOT" rev-parse HEAD)\",\"dir\":\"$OUT\"}" > "$OUT/backup.json"
echo "backup written to $OUT"

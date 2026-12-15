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
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/infra/compose/docker-compose.yml")
mkdir -p "$OUT"
umask 077
# Consistent logical dump from inside the Postgres container (no password on argv).
"${COMPOSE[@]}" exec -T postgres pg_dump -U orbshot -d orbshot --format=custom --no-owner > "$OUT/orbshot.pgdump"
PROOFS="${PROOF_DIR:-$ROOT/var/proofs}"
tar -C "$(dirname "$PROOFS")" -czf "$OUT/proofs.tar.gz" "$(basename "$PROOFS")"
( cd "$OUT" && sha256sum orbshot.pgdump proofs.tar.gz > SHA256SUMS )
echo "{\"at\":\"$STAMP\",\"git\":\"$(git -C "$ROOT" rev-parse HEAD)\",\"dir\":\"$OUT\"}" > "$OUT/backup.json"
echo "backup written to $OUT"

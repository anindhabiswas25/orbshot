#!/usr/bin/env bash
# Restore a backup made by backup.sh into a database (default: a scratch
# database, so a drill never touches the live read model).
#
#   infra/ops/restore.sh <backup_dir> [target_db]   default orbshot_restore_test
# To restore over the live database, pass `orbshot` explicitly with the
# worker, API and gateway stopped; afterwards let the worker re-index and
# reconcile (it rebuilds from chain) before re-enabling admissions.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="${1:?usage: restore.sh <backup_dir> [target_db]}"
DB="${2:-orbshot_restore_test}"
[[ "$DB" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "bad database name"; exit 2; }
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/infra/compose/docker-compose.yml")
( cd "$DIR" && sha256sum -c SHA256SUMS )
"${COMPOSE[@]}" exec -T postgres psql -U orbshot -d postgres -v ON_ERROR_STOP=1 -c "drop database if exists \"$DB\"" -c "create database \"$DB\""
"${COMPOSE[@]}" exec -T postgres pg_restore -U orbshot -d "$DB" --no-owner --exit-on-error < "$DIR/orbshot.pgdump"
echo "restored $DIR into $DB"

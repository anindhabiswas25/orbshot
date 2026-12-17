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
# V1 by default; the V2 stack: ORB_COMPOSE_FILE=infra/compose/v2.yml ORB_COMPOSE_ENV=<v2 env>
# ORB_PG_SERVICE=postgres-v2 ORB_DB=orbshot_v2 (infra/ops/v2.sh sets these).
COMPOSE=(docker compose --env-file "${ORB_COMPOSE_ENV:-$ROOT/.env}" -f "$ROOT/${ORB_COMPOSE_FILE:-infra/compose/docker-compose.yml}")
PG_SVC="${ORB_PG_SERVICE:-postgres}"
SRC_DB="${ORB_DB:-orbshot}"
( cd "$DIR" && sha256sum -c SHA256SUMS )
"${COMPOSE[@]}" exec -T "$PG_SVC" psql -U orbshot -d postgres -v ON_ERROR_STOP=1 -c "drop database if exists \"$DB\"" -c "create database \"$DB\""
"${COMPOSE[@]}" exec -T "$PG_SVC" pg_restore -U orbshot -d "$DB" --no-owner --exit-on-error < "$DIR/orbshot.pgdump"
echo "restored $DIR into $DB"

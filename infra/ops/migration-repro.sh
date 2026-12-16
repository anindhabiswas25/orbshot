#!/usr/bin/env bash
# Migration reproducibility (ORB-ENG-004): every migration must apply, with the
# production runner and no manual step, to
#   (a) an empty database, and
#   (b) an existing v1 database at 0003 carrying the dev database's real v1 rows,
# and both must end with the same schema as each other and as the live dev
# database (which was upgraded in place). v1 rows must survive the upgrade
# unchanged, and a second run must be a no-op. Writes a JSON report.
#
#   infra/ops/migration-repro.sh [report.json]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
REPORT="${1:-$ROOT/docs/verification/local/migration-repro.json}"
TMP="$(mktemp -d)"
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/infra/compose/docker-compose.yml")
EMPTY=orbshot_mig_empty
UPGRADE=orbshot_mig_upgrade
psql_() { local db="$1"; shift; "${COMPOSE[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U orbshot -d "$db" -At "$@"; }
cleanup() {
  for d in $EMPTY $UPGRADE; do psql_ postgres -c "drop database if exists \"$d\"" >/dev/null 2>&1 || true; done
  rm -rf "$TMP"
}
trap cleanup EXIT

LIVE_URL="$(grep '^DATABASE_URL=' "$ROOT/.env" | cut -d= -f2-)"
url_for() { echo "${LIVE_URL%/*}/$1"; }
# The production runner (services/worker/src/migrate.ts); exported DATABASE_URL wins over --env-file.
runner() { (cd "$ROOT/services/worker" && DATABASE_URL="$(url_for "$1")" node_modules/.bin/tsx --env-file=../../.env src/migrate.ts); }
schema() {
  "${COMPOSE[@]}" exec -T postgres pg_dump -U orbshot -d "$1" --schema-only --no-owner --no-privileges \
    | grep -v '^--' | grep -v '^\\\(un\)\?restrict ' | grep -v '^SET \|^SELECT pg_catalog' | sed '/^$/d'
}

for d in $EMPTY $UPGRADE; do
  psql_ postgres -c "drop database if exists \"$d\"" >/dev/null
  psql_ postgres -c "create database \"$d\"" >/dev/null
done

# (a) empty -> head
empty_applied="$(runner $EMPTY)"

# (b) v1 at 0003, exactly as the runner records it, then the dev database's v1 rows.
psql_ $UPGRADE -c "create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())" >/dev/null
for f in 0001_init.sql 0002_api.sql 0003_rebroadcast.sql; do
  { echo "begin;"; cat "$ROOT/migrations/$f"; echo "insert into schema_migrations (version) values ('$f'); commit;"; } | psql_ $UPGRADE >/dev/null
done
V1_TABLES="$(psql_ $UPGRADE -c "select string_agg(table_name, ' ' order by table_name) from information_schema.tables where table_schema='public' and table_name <> 'schema_migrations'")"
declare -A COLS BEFORE
copied=0
for t in $V1_TABLES; do
  COLS[$t]="$(psql_ $UPGRADE -c "select string_agg(quote_ident(column_name), ',' order by ordinal_position) from information_schema.columns where table_schema='public' and table_name='$t'")"
  psql_ orbshot -c "\\copy (select ${COLS[$t]} from $t) to stdout" > "$TMP/$t.copy"
  psql_ $UPGRADE -c "set session_replication_role = replica" -c "\\copy $t (${COLS[$t]}) from stdin" < "$TMP/$t.copy" >/dev/null
  copied=$((copied + $(wc -l < "$TMP/$t.copy")))
  BEFORE[$t]="$(psql_ $UPGRADE -c "select md5(coalesce(string_agg(md5(row(${COLS[$t]})::text), '' order by md5(row(${COLS[$t]})::text)), '')) || ':' || count(*) from $t")"
done
upgrade_applied="$(runner $UPGRADE)"

# Data preserved on every v1 column.
preserved=true
rows_json=""
for t in $V1_TABLES; do
  after="$(psql_ $UPGRADE -c "select md5(coalesce(string_agg(md5(row(${COLS[$t]})::text), '' order by md5(row(${COLS[$t]})::text)), '')) || ':' || count(*) from $t")"
  [[ "$after" == "${BEFORE[$t]}" ]] || preserved=false
  rows_json+="\"$t\":{\"before\":\"${BEFORE[$t]}\",\"after\":\"$after\"},"
done

# Same schema three ways.
schema $EMPTY > "$TMP/empty.sql"
schema $UPGRADE > "$TMP/upgrade.sql"
schema orbshot > "$TMP/live.sql"
same_eu=true; diff -q "$TMP/empty.sql" "$TMP/upgrade.sql" >/dev/null || same_eu=false
same_el=true; diff -q "$TMP/empty.sql" "$TMP/live.sql" >/dev/null || same_el=false
$same_eu || diff "$TMP/empty.sql" "$TMP/upgrade.sql" | head -40 >&2
$same_el || diff "$TMP/empty.sql" "$TMP/live.sql" | head -40 >&2

# Idempotent: a second run applies nothing.
rerun_empty="$(runner $EMPTY)"
rerun_upgrade="$(runner $UPGRADE)"
versions="$(psql_ $EMPTY -c "select string_agg(version, ',' order by version) from schema_migrations")"

ok=true
for c in $same_eu $same_el $preserved; do [[ $c == true ]] || ok=false; done
[[ "$rerun_empty" == "up to date" && "$rerun_upgrade" == "up to date" ]] || ok=false

mkdir -p "$(dirname "$REPORT")"
python3 -I - "$REPORT" <<EOF
import json, sys
r = {
  "evidence_class": "LOCAL — PostgreSQL in Docker (orbshot-postgres-1), not devnet or mainnet",
  "at": "$(date -u +%FT%TZ)",
  "git": "$(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet && echo '' || echo '+dirty')",
  "postgres": "$(psql_ postgres -c 'show server_version')",
  "runner": "services/worker/src/migrate.ts (each file in its own transaction)",
  "versions": "$versions".split(","),
  "empty_to_head": {"applied": "$empty_applied"},
  "v1_0003_to_head": {"applied": "$upgrade_applied", "v1_rows_copied_from_dev_db": $copied, "v1_rows_preserved": $( $preserved && echo True || echo False ), "tables": {${rows_json%,}}},
  "schema_sha256": {
    "empty": "$(sha256sum "$TMP/empty.sql" | cut -c1-64)",
    "upgraded": "$(sha256sum "$TMP/upgrade.sql" | cut -c1-64)",
    "live_dev_db": "$(sha256sum "$TMP/live.sql" | cut -c1-64)",
  },
  "schema_identical": {"empty_vs_upgraded": $( $same_eu && echo True || echo False ), "empty_vs_live_dev_db": $( $same_el && echo True || echo False )},
  "second_run": {"empty": "$rerun_empty", "upgraded": "$rerun_upgrade"},
  "ok": $( $ok && echo True || echo False ),
}
json.dump(r, open(sys.argv[1], "w"), indent=2); open(sys.argv[1], "a").write("\n")
EOF
echo "migration repro ok=$ok -> $REPORT"
$ok

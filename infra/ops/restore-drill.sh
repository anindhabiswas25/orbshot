#!/usr/bin/env bash
# Restore drill (Q13): back up, restore into a scratch database, compare the
# key tables row for row with the live read model, unpack the archive copy and
# verify every object against chain with verify-archive. Writes a JSON report.
#
#   infra/ops/restore-drill.sh [report.json]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
REPORT="${1:-$ROOT/docs/verification/restore-drill.json}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/infra/compose/docker-compose.yml")
"$ROOT/infra/ops/backup.sh" "$TMP/backup" >/dev/null
"$ROOT/infra/ops/restore.sh" "$TMP/backup" orbshot_restore_test >/dev/null
q() { "${COMPOSE[@]}" exec -T postgres psql -U orbshot -d "$1" -At -c "$2"; }
TABLES="rounds entries snapshots chain_events jobs tx_attempts alerts"
json="{"
ok=true
for t in $TABLES; do
  live="$(q orbshot "select md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) || ':' || count(*) from $t x")"
  rest="$(q orbshot_restore_test "select md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) || ':' || count(*) from $t x")"
  [[ "$live" == "$rest" ]] || ok=false
  json+="\"$t\":{\"live\":\"$live\",\"restored\":\"$rest\",\"match\":$([[ "$live" == "$rest" ]] && echo true || echo false)},"
done
mkdir -p "$TMP/proofs-restored"
tar -C "$TMP/proofs-restored" -xzf "$TMP/backup/proofs.tar.gz"
ARCHIVE_DIR="$(find "$TMP/proofs-restored" -mindepth 1 -maxdepth 1 -type d | head -1)"
archive="$(cd "$ROOT/services/worker" && PROOF_DIR="$ARCHIVE_DIR" node_modules/.bin/tsx --env-file=../../.env src/verify-archive.ts | tail -1)" || ok=false
"${COMPOSE[@]}" exec -T postgres psql -U orbshot -d postgres -c 'drop database if exists "orbshot_restore_test"' >/dev/null
json+="\"archive_from_backup\":$archive,\"at\":\"$(date -u +%FT%TZ)\",\"git\":\"$(git -C "$ROOT" rev-parse --short HEAD)\",\"ok\":$ok}"
mkdir -p "$(dirname "$REPORT")"
echo "$json" | python3 -m json.tool > "$REPORT"
echo "restore drill ok=$ok -> $REPORT"
$ok

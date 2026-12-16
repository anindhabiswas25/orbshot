#!/usr/bin/env bash
# DEVNET-ONLY live privacy harness (program id 5BZGA4YS…): same handlers as
# production minus official-ORE binding (market-only). Output goes to
# target/deploy-harness/ so it can never be mistaken for the deploy artifact.
set -euo pipefail
cd "$(dirname "$0")/.."
log=$(mktemp); trap 'rm -f "$log"' EXIT
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml \
  --features privacy-harness --sbf-out-dir target/deploy-harness 2>&1 | tee "$log"
if grep -qiE "overflows the maximum allowed frame|Stack offset of .* exceeded" "$log"; then
  echo "build-harness: stack frame overflow detected" >&2; exit 1
fi
so=target/deploy-harness/orbshot_core_program.so
echo "build-harness: $(stat -c %s "$so") bytes, sha256 $(sha256sum "$so" | cut -d' ' -f1)"

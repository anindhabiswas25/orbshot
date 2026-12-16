#!/usr/bin/env bash
# Build the deployable orbshot-core ELF (SBPF v3) and fail closed on any
# stack-frame overflow diagnostic: cargo-build-sbf reports those as
# "Error: Function ... overflows the maximum allowed frame space" but still
# exits 0, and such a frame is undefined behaviour at runtime.
set -euo pipefail
cd "$(dirname "$0")/.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for a in "$@"; do
  case "$a" in *privacy-harness*) echo "build-core: the privacy harness is devnet-only; use scripts/build-harness.sh" >&2; exit 1;; esac
done
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml "$@" 2>&1 | tee "$log"
if grep -qiE "overflows the maximum allowed frame|Stack offset of .* exceeded" "$log"; then
  echo "build-core: stack frame overflow detected; refusing this ELF" >&2
  exit 1
fi
so=target/deploy/orbshot_core_program.so
echo "build-core: $(stat -c %s "$so") bytes, sha256 $(sha256sum "$so" | cut -d' ' -f1)"

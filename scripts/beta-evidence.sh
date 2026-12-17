#!/usr/bin/env bash
# One command for the private-beta local proof (rules v3, directive §7 and §9).
# Builds the deploy artifact, runs formatter, clippy and every Rust and
# TypeScript suite, runs the 100-game rehearsal twice (pinned ORE source build
# and the byte-exact mainnet ORE dump), and collects the evidence under
# artifacts/<candidate-sha>/. Local only: no network writes, no keys.
#
#   scripts/beta-evidence.sh
set -euo pipefail
cd "$(dirname "$0")/.."
SHA=$(git rev-parse --short=12 HEAD)
git diff --quiet HEAD -- programs crates packages services scripts || SHA="${SHA}-dirty"
OUT="artifacts/$SHA"
mkdir -p "$OUT"
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$OUT/run.log"; }
: >"$OUT/run.log"

log "build deploy artifact"
scripts/build-core.sh >"$OUT/build-core.log" 2>&1
tail -1 "$OUT/build-core.log" | tee -a "$OUT/run.log"
cargo build-sbf --arch v3 --manifest-path programs/orbshot-core/tests/fixtures/magic-stub/Cargo.toml >/dev/null 2>&1

log "format and lint (changed crates; Anchor v1 is left as is)"
cargo fmt -p orbshot-core -p orbshot-spec -p orbshot-core-program -- --check
cargo clippy -q -p orbshot-spec -p orbshot-core --tests -- -D warnings
cargo clippy -q -p orbshot-core --features privacy-harness -- -D warnings

log "Rust suites + 100-game rehearsal (ORE source build 0dcb5c7)"
cargo test -p orbshot-spec -p orbshot-core -- --nocapture >"$OUT/cargo-test-ore-source.log" 2>&1
grep -E "^test result" "$OUT/cargo-test-ore-source.log" | tee -a "$OUT/run.log"
cp target/orbshot-core/rehearsal/ledger.jsonl "$OUT/ledger-ore-source.jsonl"
cp target/orbshot-core/rehearsal/summary.json "$OUT/rehearsal-summary-ore-source.json"
cp target/orbshot-core/rehearsal-100.json "$OUT/cu-rehearsal-100-ore-source.json"
cp target/orbshot-core/capacity-20.json "$OUT/cu-capacity-20-ore-source.json"

log "same suites against the deployed mainnet ORE binary (read-only dump, sha256 d8e7977e…)"
ORBSHOT_ORE_BINARY=mainnet cargo test -p orbshot-core -- --nocapture >"$OUT/cargo-test-ore-mainnet.log" 2>&1
grep -E "^test result" "$OUT/cargo-test-ore-mainnet.log" | tee -a "$OUT/run.log"
cp target/orbshot-core/rehearsal/ledger.jsonl "$OUT/ledger-ore-mainnet.jsonl"
cp target/orbshot-core/rehearsal/summary.json "$OUT/rehearsal-summary-ore-mainnet.json"
cp target/orbshot-core/rehearsal-100.json "$OUT/cu-rehearsal-100-ore-mainnet.json"
cp target/orbshot-core/capacity-20.json "$OUT/cu-capacity-20-ore-mainnet.json"

log "TypeScript suites"
for p in packages/sdk packages/cli packages/contracts services/worker services/api services/market-gateway scripts; do
  r=$( (cd "$p" && pnpm -s test 2>&1) | grep -E "ℹ (pass|fail) " | tr '\n' ' ')
  echo "$p: $r" | tee -a "$OUT/run.log"
  case "$r" in *"fail 0"*) ;; *) echo "FAIL in $p" >&2; exit 1 ;; esac
done
r=$( (cd apps/web && pnpm -s test 2>&1) | grep -E "Tests +[0-9]+" | tr -s ' ' | tr '\n' ' ')
echo "apps/web: $r" | tee -a "$OUT/run.log"
case "$r" in *" passed"*) case "$r" in *failed*) echo "FAIL in apps/web" >&2; exit 1 ;; esac ;; *) echo "FAIL in apps/web" >&2; exit 1 ;; esac
pnpm -r -s typecheck >/dev/null

# run.log is complete from here on: the manifest is the last write and
# hashes every file in its final state (an earlier version hashed run.log
# and then appended "done", so its checksum never matched).
log "manifest; done -> $OUT"
python3 - "$OUT" <<'EOF'
import hashlib, json, sys, glob, os, subprocess
out = sys.argv[1]
elf = open("target/deploy/orbshot_core_program.so", "rb").read()
def summ(p):
    d = json.load(open(p))
    return {k: d.get(k) for k in ("games", "ledger_rows", "unexplained_lamport_rows", "unexplained_token_rows", "max_tx_bytes") if k in d}
m = {
    "candidate": subprocess.check_output(["git", "rev-parse", "HEAD"]).decode().strip(),
    "dirty": out.endswith("-dirty"),
    "elf": {"path": "target/deploy/orbshot_core_program.so", "bytes": len(elf), "sha256": hashlib.sha256(elf).hexdigest()},
    "rehearsal_ore_source": summ(f"{out}/rehearsal-summary-ore-source.json"),
    "rehearsal_ore_mainnet": summ(f"{out}/rehearsal-summary-ore-mainnet.json"),
    "files": {os.path.basename(f): hashlib.sha256(open(f, "rb").read()).hexdigest() for f in sorted(glob.glob(f"{out}/*")) if not f.endswith("manifest.json")},
}
json.dump(m, open(f"{out}/manifest.json", "w"), indent=2)
print(json.dumps({k: m[k] for k in ("candidate", "elf", "rehearsal_ore_source", "rehearsal_ore_mainnet")}, indent=1))
EOF
# Verify every checksum after all writes (nothing may touch $OUT after this).
python3 - "$OUT" <<'EOF'
import hashlib, json, sys, os
out = sys.argv[1]
m = json.load(open(f"{out}/manifest.json"))
bad = [n for n, h in m["files"].items() if hashlib.sha256(open(os.path.join(out, n), "rb").read()).hexdigest() != h]
extra = sorted(set(os.listdir(out)) - set(m["files"]) - {"manifest.json"})
if bad or extra:
    sys.exit(f"manifest verification FAILED: changed={bad} unlisted={extra}")
print(f"manifest verified: {len(m['files'])} files")
EOF

#!/usr/bin/env bash
# ORB-ENG-003 M00: build both prototypes, run the LiteSVM harness N times
# against the pinned-source ORE build and the mainnet-deployed ORE binary,
# and aggregate compute units (random keypairs => PDA bump searches vary).
# Output: target/m00/proto-cu-aggregate.json (repo root).
set -euo pipefail
N="${N:-5}"
here="$(cd "$(dirname "$0")/.." && pwd)"
out="$here/../target/m00"
mkdir -p "$out/runs"

(cd "$here/pino-proto" && cargo build-sbf --arch v3 >/dev/null 2>&1)
(cd "$here/anchor-proto" && cargo build-sbf --arch v3 >/dev/null 2>&1)
(cd "$here" && cargo test -p ore-map --release 2>&1 | grep "test result")
python3 -I "$here/reference/mapping_reference.py" >/dev/null

for ore in source mainnet; do
  for i in $(seq 1 "$N"); do
    if [ "$ore" = mainnet ]; then export M00_ORE=mainnet; label=mainnet-deployed; else unset M00_ORE; label=source-0dcb5c7; fi
    (cd "$here/harness" && cargo test --test m00 2>&1 | grep -q "test result: ok") || { echo "harness FAILED ($ore run $i)"; exit 1; }
    cp "$out/proto-results-$label.json" "$out/runs/$label-$i.json"
  done
done

python3 -I - "$out" <<'EOF'
import json, glob, statistics, sys, os
out = sys.argv[1]
agg = {}
for f in sorted(glob.glob(os.path.join(out, "runs", "*.json"))):
    ore = os.path.basename(f).rsplit("-", 1)[0]
    d = json.load(open(f))
    for prog in ("pinocchio", "anchor"):
        for ix, v in d[prog]["instructions"].items():
            a = agg.setdefault(ore, {}).setdefault(prog, {}).setdefault(ix, {"cu": [], "tx_bytes_max": 0})
            a["cu"] += [v["cu_min"], v["cu_max"]]
            a["tx_bytes_max"] = max(a["tx_bytes_max"], v["tx_bytes_max"])
res = {}
for ore, progs in agg.items():
    for prog, ixs in progs.items():
        for ix, a in ixs.items():
            res.setdefault(ore, {}).setdefault(prog, {})[ix] = {
                "cu_min": min(a["cu"]), "cu_median": int(statistics.median(a["cu"])), "cu_max": max(a["cu"]),
                "tx_bytes_max": a["tx_bytes_max"], "samples": len(a["cu"]) // 2}
json.dump(res, open(os.path.join(out, "proto-cu-aggregate.json"), "w"), indent=1, sort_keys=True)
print("runs aggregated:", len(glob.glob(os.path.join(out, "runs", "*.json"))))
EOF

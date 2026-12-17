#!/bin/sh
# Production image prune (ORB-LAB-001 §A.4): remove every devnet-lab module,
# the lab page, tests and examples from the runtime tree, drop the SDK's
# ./v2/lab export, then fail if any lab identifier remains. Run by
# infra/docker/Dockerfile when ORB_PROFILE=production (the default) and by
# scripts/test/production-exclusion.test.ts on a copy of the sources.
#   prune-production.sh <app root>
set -eu
root=${1:-/app}
cd "$root"
rm -rf packages/sdk/src/v2/lab services/api/src/lab
rm -rf packages/*/test services/*/test packages/contracts/examples
node -e '
const fs = require("fs");
const p = "packages/sdk/package.json";
const j = JSON.parse(fs.readFileSync(p, "utf8"));
delete j.exports["./v2/lab"];
fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
'
# The services keep a dynamic import("@orbshot/sdk/v2/lab") behind
# ORB_PROFILE=lab; with the module and export gone that import fails closed.
fail=0
for d in packages/sdk/src/v2/lab services/api/src/lab; do
  if [ -e "$d" ]; then echo "prune-production: $d still present" >&2; fail=1; fi
done
if grep -q '"./v2/lab"' packages/sdk/package.json; then echo "prune-production: ./v2/lab export still present" >&2; fail=1; fi
if grep -rlE "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig|privacy-harness|marketOnlyLab: true|LAB_DEPLOYMENTS" packages services --include=*.ts --include=*.json --include=*.html --include=*.js 2>/dev/null | grep -v node_modules >&2; then
  echo "prune-production: lab code or identifiers remain in the production tree" >&2; fail=1
fi
[ "$fail" -eq 0 ] || exit 1
echo "prune-production: no lab code, flags or identifiers"

// ORB-LAB-001 §A.4: production images exclude every devnet-lab module, flag
// and identifier. Runs infra/docker/prune-production.sh (the Dockerfile's
// production step) on a copy of the sources, then checks that the lab entry
// points are gone, that the SDK no longer exports ./v2/lab, and that a planted
// lab identifier makes the prune fail.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const repo = resolve(import.meta.dirname, "../..");
const script = join(repo, "infra/docker/prune-production.sh");
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function copyTree(): string {
  const root = mkdtempSync(join(tmpdir(), "orb-prune-"));
  dirs.push(root);
  for (const top of ["packages", "services"]) {
    cpSync(join(repo, top), join(root, top), { recursive: true, filter: (src) => !src.includes("node_modules") });
  }
  return root;
}
const prune = (root: string) => spawnSync("sh", [script, root], { encoding: "utf8" });

test("the source tree carries the lab modules the prune removes", () => {
  assert.ok(existsSync(join(repo, "packages/sdk/src/v2/lab/index.ts")));
  assert.ok(existsSync(join(repo, "services/api/src/lab/page.ts")));
  assert.ok("./v2/lab" in JSON.parse(readFileSync(join(repo, "packages/sdk/package.json"), "utf8")).exports);
});

test("production prune removes lab code, flags and identifiers", () => {
  const root = copyTree();
  const r = prune(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no lab code/);
  assert.ok(!existsSync(join(root, "packages/sdk/src/v2/lab")));
  assert.ok(!existsSync(join(root, "services/api/src/lab")));
  const exp = JSON.parse(readFileSync(join(root, "packages/sdk/package.json"), "utf8")).exports;
  assert.ok(!("./v2/lab" in exp), "the ./v2/lab export must be gone, so ORB_PROFILE=lab fails at import");
  // Every service keeps only the fail-closed dynamic import behind ORB_PROFILE=lab.
  for (const f of ["services/api/src/main.ts", "services/worker/src/v2/main.ts", "services/market-gateway/src/v2/main.ts"]) {
    const s = readFileSync(join(root, f), "utf8");
    assert.ok(!s.includes("import { resolveLabProfile"), `${f} must not import the lab statically`);
  }
});

test("a lab identifier left in a production file fails the prune", () => {
  const root = copyTree();
  writeFileSync(join(root, "services/worker/src/v2/leak.ts"), 'export const id = "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig";\n');
  const r = prune(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lab code or identifiers remain/);
});

test("a lab flag left in a production file fails the prune", () => {
  const root = copyTree();
  writeFileSync(join(root, "services/api/src/leak.ts"), "export const p = { marketOnlyLab: true };\n");
  assert.equal(prune(root).status, 1);
});

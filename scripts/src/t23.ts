// T23: wrong cluster / preflight fails; no mock verifier in the release build.
//
//   pnpm --filter @orbshot/scripts t23
//
// Runtime: the worker, API, gateway and CLI are started against a local
// JSON-RPC stub that reports another cluster's genesis hash, against a
// mainnet URL, with ORB_NETWORK=mainnet, and (CLI) against an API that
// describes another cluster. Each must exit non-zero with a cluster error
// before doing anything else.
// Build: the program has no feature that swaps the verifier, the oracle path
// is pinned to the official Pyth verifier and storage, the release binary
// carries those IDs, and the deployed program bytes equal the release build.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { assert, conn, log, PROGRAM_ID, root, writeEvidence } from "./devnet.ts";

const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const TESTNET = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const PYTH_VERIFIER = "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt";
const PYTH_STORAGE = "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL";
const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

// ---------------------------------------------------------------- stub

const idlSha = createHash("sha256").update(readFileSync(new URL("packages/sdk/idl/orbshot.json", root))).digest("hex");
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url?.startsWith("/api-")) {
      // An API describing testnet, or a correct devnet one (for the CLI's RPC check).
      const genesis = req.url.startsWith("/api-testnet") ? TESTNET : DEVNET;
      return res.end(JSON.stringify({
        data: { network: "devnet", genesis_hash: genesis, program_id: PROGRAM_ID.toBase58(), idl_sha256: idlSha, rules_version: 2, rules_hash: "", paused: false },
        meta: {},
      }));
    }
    const one = (m: any) =>
      m.method === "getGenesisHash"
        ? { jsonrpc: "2.0", id: m.id, result: TESTNET }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "stub: only getGenesisHash" } };
    const msg = JSON.parse(body || "{}");
    res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

// -------------------------------------------------------------- runtime

function run(cmd: string, args: string[], cwd: URL, env: Record<string, string>, ms = 60_000) {
  return new Promise<{ code: number | null; out: string; ms: number }>((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, out, ms: Date.now() - t0 });
    });
  });
}

const service = (dir: string, env: Record<string, string>) =>
  run("npx", ["tsx", "--env-file=../../.env", "src/main.ts"], new URL(dir, root), { API_PORT: "18099", ...env });
const cli = (args: string[]) => run(new URL("packages/cli/bin/orbshot", root).pathname, [...args, "--json"], root, {});

const results: { case: string; code: number | null; matched: string; ms: number }[] = [];
async function expectRefusal(name: string, p: Promise<{ code: number | null; out: string; ms: number }>, want: RegExp) {
  const r = await p;
  const m = r.out.match(want)?.[0] ?? null;
  results.push({ case: name, code: r.code, matched: m ?? r.out.slice(-200), ms: r.ms });
  log("refused", { case: name, code: r.code, matched: m, ms: r.ms });
  assert(r.code !== 0 && r.code !== null && m !== null, `${name}: refused with ${want}`);
}

const MAINNET_URL = `${STUB}/mainnet-beta`;
const RPC = process.env.SOLANA_RPC_URL!;

for (const [name, dir] of [["worker", "services/worker/"], ["api", "services/api/"], ["gateway", "services/market-gateway/"]] as const) {
  await expectRefusal(`${name}: testnet genesis`, service(dir, { SOLANA_RPC_URL: STUB }), /wrong cluster|not devnet/i);
  await expectRefusal(`${name}: mainnet URL`, service(dir, { SOLANA_RPC_URL: MAINNET_URL }), /mainnet RPC (URL )?refused|refusing a mainnet RPC URL|mainnet RPC refused/i);
}
await expectRefusal("worker: ORB_NETWORK=mainnet", service("services/worker/", { ORB_NETWORK: "mainnet" }), /ORB_NETWORK must be devnet/);
await expectRefusal("gateway: ORB_NETWORK=mainnet", service("services/market-gateway/", { ORB_NETWORK: "mainnet" }), /ORB_NETWORK must be devnet/);
await expectRefusal(
  "worker: EXPECTED_DEVNET_GENESIS_HASH widened to testnet",
  service("services/worker/", { EXPECTED_DEVNET_GENESIS_HASH: TESTNET }),
  /EXPECTED_DEVNET_GENESIS_HASH \w+ is not devnet/,
);
await expectRefusal("cli: API describes testnet", cli(["config", "--api", `${STUB}/api-testnet`, "--rpc", RPC]), /WrongCluster/);
await expectRefusal("cli: RPC is testnet", cli(["config", "--api", `${STUB}/api-devnet`, "--rpc", STUB]), /WrongCluster.*RPC genesis \w+ is not devnet/s);
await expectRefusal("cli: mainnet URL", cli(["config", "--api", `${STUB}/api-devnet`, "--rpc", MAINNET_URL]), /WrongCluster/);
stub.close();

// ---------------------------------------------------------------- build

const cargo = readFileSync(new URL("programs/orbshot/Cargo.toml", root), "utf8");
const features = cargo.slice(cargo.indexOf("[features]"), cargo.indexOf("[dependencies]"));
const ours = [...features.matchAll(/^([\w-]+)\s*=/gm)].map((m) => m[1]!);
const ANCHOR_STANDARD = ["default", "cpi", "no-entrypoint", "no-idl", "no-log-ix-name", "idl-build", "custom-heap", "custom-panic", "anchor-debug"];
const extra = ours.filter((f) => !ANCHOR_STANDARD.includes(f));

const srcDir = new URL("programs/orbshot/src/", root);
const files = (d: URL): URL[] =>
  readdirSync(d).flatMap((f) => (statSync(new URL(f, d)).isDirectory() ? files(new URL(`${f}/`, d)) : [new URL(f, d)]));
const src = files(srcDir).map((f) => [f.pathname.split("/src/")[1]!, readFileSync(f, "utf8")] as const);
const cfgFeature = src.filter(([, t]) => /cfg\(\s*feature/.test(t)).map(([f]) => f);
const mocky = src.filter(([, t]) => /mock|fake_verif|skip_verif|test_signer/i.test(t)).map(([f]) => f);
const oracle = src.find(([f]) => f === "instructions/oracle.rs")![1];
const pinned = {
  verifier: /address = pyth_lazer_solana_contract::ID\)/.test(oracle),
  storage: /address = pyth_lazer_solana_contract::STORAGE_ID\)/.test(oracle),
  cpi: /pyth_lazer_solana_contract::cpi::verify_message/.test(oracle),
};

// STORAGE_ID is a literal byte array in the pinned crate; the compiler
// inlines it as immediates, so read it from the crate Cargo.lock pins.
const lock = readFileSync(new URL("Cargo.lock", root), "utf8");
const pythVersion = lock.match(/name = "pyth-lazer-solana-contract"\nversion = "([^"]+)"/)?.[1];
const registry = `${process.env.HOME}/.cargo/registry/src/`;
const crateSrc = readdirSync(registry)
  .map((d) => `${registry}${d}/pyth-lazer-solana-contract-${pythVersion}/src/lib.rs`)
  .find((f) => { try { return statSync(f).isFile(); } catch { return false; } });
const arr = crateSrc && readFileSync(crateSrc, "utf8").match(/STORAGE_ID: Pubkey = Pubkey::new_from_array\(\[([^\]]+)\]/)?.[1];
const crateStorage = arr ? new PublicKey(Uint8Array.from(arr.split(",").map((x) => x.trim()).filter(Boolean).map(Number))).toBase58() : null;

const so = readFileSync(new URL("target/deploy/orbshot.so", root));
const carries = (id: string) => so.includes(new PublicKey(id).toBuffer());
const pda = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER_V3)[0];
const pd = (await conn.getAccountInfo(pda, "confirmed"))!;
const deployed = pd.data.subarray(45, 45 + so.length);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const tail = pd.data.subarray(45 + so.length);
const build = {
  extra_features: extra,
  cfg_feature_in_src: cfgFeature,
  mock_like_identifiers: mocky,
  oracle_pinned: pinned,
  binary_has_verifier_id: carries(PYTH_VERIFIER),
  pyth_crate: pythVersion,
  crate_storage_id: crateStorage,
  release_sha256: sha(so),
  deployed_sha256: sha(deployed),
  deployed_tail_zero: tail.every((b) => b === 0),
  upgrade_authority: new PublicKey(pd.data.subarray(13, 45)).toBase58(),
};
log("release_build", build);
assert(extra.length === 0 && cfgFeature.length === 0 && mocky.length === 0, "no feature or code path that swaps the verifier");
assert(pinned.verifier && pinned.storage && pinned.cpi, "oracle path pinned to the official verifier");
assert(build.binary_has_verifier_id, "release binary carries the official verifier ID");
assert(pythVersion === "0.10.0" && crateStorage === PYTH_STORAGE, "pinned crate's STORAGE_ID is the official storage account");
assert(build.release_sha256 === build.deployed_sha256 && build.deployed_tail_zero, "deployed program equals the release build");

writeEvidence("step8", "t23.json");
console.log(`T23: PASS (${results.length} refusals)`);
process.exit(0);

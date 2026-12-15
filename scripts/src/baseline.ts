// E00 baseline (ORB-ENG-002 §4): a commit-pinned record of what is built and
// what is deployed, written to docs/verification/current-baseline.json.
//
// Git commit and status, toolchain versions, lockfile and IDL hashes, local
// release build vs the deployed program data, upgrade authority, devnet
// genesis, Config (admin, keys, pause, active rules) and every published
// rules version with its on-chain hash. No secrets: key files are never read,
// only public keys from chain.
//
//   pnpm --filter @orbshot/scripts baseline
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { accounts, assertDevnet, configPda, conn, LOADER_V3, PROGRAM_ID, root, rulesPda } from "./devnet.ts";

await assertDevnet();
const sh = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, { cwd: new URL(".", root), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const file = (p: string) => (existsSync(new URL(p, root)) ? sha(readFileSync(new URL(p, root))) : null);

const so = readFileSync(new URL("target/deploy/orbshot.so", root));
const [programData] = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER_V3);
const pd = await conn.getAccountInfo(programData, "confirmed");
if (!pd) throw new Error("program data account missing");
const authority = pd.data[12] === 1 ? new PublicKey(pd.data.subarray(13, 45)).toBase58() : null;
const deployedSlot = pd.data.readBigUInt64LE(4).toString();
const deployed = pd.data.subarray(45, 45 + so.length);
const tailZero = pd.data.subarray(45 + so.length).every((b) => b === 0);

const config = await accounts.config.fetch(configPda);
const rules: Record<string, unknown>[] = [];
for (let v = 1; v <= config.activeRulesVersion; v++) {
  const r = await accounts.rules.fetchNullable(rulesPda(v));
  if (!r) continue;
  const local = existsSync(new URL(`deployments/rules-v${v}.devnet.json`, root)) ? `deployments/rules-v${v}.devnet.json` : null;
  rules.push({
    version: v,
    pda: rulesPda(v).toBase58(),
    config_hash: Buffer.from(r.configHash).toString("hex"),
    assets: r.rules.assets.map((a: any) => String.fromCharCode(...a.ticker.filter((c: number) => c)) + `(${a.lazerFeedId}):${a.cellStepPpb}`),
    manifest: local,
    manifest_sha256: local ? file(local) : null,
  });
}

const status = sh("git", ["status", "--porcelain"]) ?? "";
const baseline = {
  schema: "orbshot.baseline.v1",
  at: new Date().toISOString(),
  git: {
    commit: sh("git", ["rev-parse", "HEAD"]),
    branch: sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: status.length > 0,
    changed_paths: status ? status.split("\n").map((l) => l.slice(3)) : [],
  },
  toolchain: {
    node: process.version,
    pnpm: sh("pnpm", ["--version"]),
    rustc: sh("rustc", ["--version"]),
    cargo: sh("cargo", ["--version"]),
    anchor: sh("anchor", ["--version"]),
    solana: sh("solana", ["--version"]),
    python: sh("python3", ["--version"]),
    docker: sh("docker", ["--version"]),
  },
  hashes: {
    "pnpm-lock.yaml": file("pnpm-lock.yaml"),
    "Cargo.lock": file("Cargo.lock"),
    idl: file("packages/sdk/idl/orbshot.json"),
    "target/idl/orbshot.json": file("target/idl/orbshot.json"),
    openapi: file("packages/contracts/openapi.json"),
    scoring_vectors: file("fixtures/scoring_vectors.json"),
  },
  network: { cluster: "devnet", genesis_hash: await conn.getGenesisHash() },
  program: {
    id: PROGRAM_ID.toBase58(),
    program_data: programData.toBase58(),
    upgrade_authority: authority,
    last_deployed_slot: deployedSlot,
    data_len: pd.data.length - 45,
    local_build_sha256: sha(so),
    local_build_bytes: so.length,
    deployed_sha256: sha(deployed),
    deployed_tail_zero: tailZero,
    build_equals_deployed: sha(deployed) === sha(so) && tailZero,
  },
  config: {
    pda: configPda.toBase58(),
    admin: config.admin.toBase58(),
    pending_admin: config.pendingAdmin?.toBase58?.() ?? null,
    paused: config.paused,
    active_rules_version: config.activeRulesVersion,
    active_round: config.activeRound.toBase58(),
    next_round_id: config.nextRoundId?.toString?.() ?? null,
  },
  rules,
};
mkdirSync(new URL("docs/verification/", root), { recursive: true });
writeFileSync(new URL("docs/verification/current-baseline.json", root), JSON.stringify(baseline, null, 2) + "\n");
console.log(JSON.stringify({ commit: baseline.git.commit, dirty: baseline.git.dirty, build_equals_deployed: baseline.program.build_equals_deployed, rules: rules.length }));
process.exit(0);

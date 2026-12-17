// Local combined chain (ORB-QA-003 Track B). LAB-ONLY: never part of a
// production image or a production code path.
//
// Two offline surfpool instances:
//   base  127.0.0.1:8899  the Solana base layer. The production orbshot-core
//         ELF is deployed with the real upgradeable loader and Solana CLI.
//         Official ORE (byte-exact mainnet dump), entropy, the ORE mint
//         program, MagicBlock delegation and VRF, and the Pyth Lazer verifier
//         are installed from read-only dumps, with ORE's mainnet singleton
//         accounts.
//   er    127.0.0.1:8999  stands in for the MagicBlock PER (see per.ts): the
//         same orbshot-core ELF and a no-op Magic program.
//
// Controlled inputs (labelled in every result):
//   * signature verification is OFF on the base layer, so the VRF oracle
//     adapter can deliver callbacks as the VRF identity PDA. The Ed25519
//     precompile (Pyth payloads, admission grants) still verifies.
//   * the Pyth storage account trusts one local test signer.
//   * ORE's board and entropy var are reset to a fresh round, and the ORE
//     crank reveals controlled entropy (ore.ts).
//
//   tsx src/local/chain.ts start|stop
// Writes var/local/deployment.json (no secrets: key paths only).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, LAMPORTS_PER_SOL, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { BASE_RPC, CORE_KEYPAIR, CORE_SO, ER_RPC, KEY_NAMES, ORE_PIN_SLOT, MAGIC_STUB, ROOT, VAR, installProgram, keyPath, loadKey, rpc, setAccount } from "./env.ts";
import { freshBoard } from "./ore.ts";
import { CORE_PROGRAM_ID, CoreIx, CorePdas, encodeRules, EXT, launchProfile, ore, rulesHash } from "@orbshot/sdk/v2";

function fixtureAccount(path: string) {
  const v = JSON.parse(readFileSync(path, "utf8"));
  const a = v.account ?? v;
  return { lamports: BigInt(a.lamports), data: Buffer.from(a.data[0], "base64"), owner: new PublicKey(a.owner) };
}

async function waitRpc(url: string, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return (await rpc(url, "getGenesisHash", [])) as string;
    } catch {
      if (Date.now() > end) throw new Error(`${url} did not start`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function startSurfpool(name: string, port: number, extra: string[]) {
  const dir = join(VAR, name);
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(VAR, `${name}.log`), "a");
  const p = spawn("surfpool", ["start", "--offline", "--no-tui", "--no-studio", "--no-deploy", "-y", "--port", String(port), "--ws-port", String(port + 1), ...extra], {
    cwd: dir, detached: true, stdio: ["ignore", log, log],
  });
  p.unref();
  writeFileSync(join(VAR, `${name}.pid`), String(p.pid));
  return p.pid!;
}

function stop() {
  for (const n of ["base", "er"]) {
    const f = join(VAR, `${n}.pid`);
    if (!existsSync(f)) continue;
    try {
      process.kill(-Number(readFileSync(f, "utf8")), "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  spawnSync("sh", ["-c", "pkill -f 'surfpool start --offline --no-tui --no-studio --no-deploy -y --port 8[89]99' || true"]);
}

/** Pyth storage (devnet layout) trusting exactly one local test signer. */
function pythStorage(signer: PublicKey) {
  const a = fixtureAccount(join(ROOT, "fixtures/programs/pyth_storage_devnet.json"));
  const d = Buffer.from(a.data);
  d[80] = 1; // num_trusted_signers
  d.fill(0, 81, 81 + 5 * 40);
  signer.toBuffer().copy(d, 81);
  d.writeBigInt64LE((1n << 62n), 81 + 32); // expires far in the future
  return { ...a, data: d, treasury: new PublicKey(d.subarray(8 + 32, 8 + 64)) };
}

async function start() {
  stop();
  mkdirSync(VAR, { recursive: true });
  const keys = new Map(KEY_NAMES.map((n) => [n as string, loadKey(n)]));
  const K = (n: string) => keys.get(n)!;
  startSurfpool("base", 8899, ["--skip-signature-verification", "--slot-time", process.env.LOCAL_SLOT_MS ?? "400"]);
  startSurfpool("er", 8999, ["--slot-time", "50"]);
  const genesis = await waitRpc(BASE_RPC);
  const erGenesis = await waitRpc(ER_RPC);
  const base = new Connection(BASE_RPC, "confirmed");

  // External programs (read-only dumps) and ORE singletons.
  const oreFx = (n: string) => join(ROOT, "prototypes/fixtures/ore", n);
  await installProgram(BASE_RPC, EXT.ore, oreFx(`mainnet-programs/${EXT.ore.toBase58()}.so`), ORE_PIN_SLOT);
  await installProgram(BASE_RPC, EXT.oreEntropy, oreFx(`mainnet-programs/${EXT.oreEntropy.toBase58()}.so`));
  await installProgram(BASE_RPC, new PublicKey("mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx"), oreFx("mainnet-programs/mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx.so"));
  await installProgram(BASE_RPC, EXT.dlp, join(ROOT, "fixtures/programs/magicblock_delegation.so"));
  await installProgram(BASE_RPC, EXT.vrf, join(ROOT, "fixtures/programs/magicblock_vrf.so"));
  await installProgram(BASE_RPC, EXT.pyth, join(ROOT, "fixtures/programs/pyth_lazer_verifier.so"));
  for (const k of [EXT.oreConfig, EXT.oreTreasury, EXT.oreTreasuryAta, EXT.oreMint, new PublicKey("BiN8KJqtGanTmHzgTyJA3ALwLaqygt5KzRydH7gX5rf4"), EXT.oreVar, EXT.oreBoard]) {
    await setAccount(BASE_RPC, k, fixtureAccount(oreFx(`mainnet-accounts/${k.toBase58()}.json`)));
  }
  await setAccount(BASE_RPC, EXT.vrfQueue, fixtureAccount(join(ROOT, "fixtures/programs/vrf_queue.json")));
  const storage = pythStorage(K("pyth-signer").publicKey);
  await setAccount(BASE_RPC, EXT.pythStorage, storage);
  await setAccount(BASE_RPC, storage.treasury, { lamports: LAMPORTS_PER_SOL, data: new Uint8Array(), owner: EXT.system });
  await setAccount(BASE_RPC, new PublicKey("DyB4Kv6V613gp2LWQTq1dwDYHGKuUEoDHnCouGUtxFiX"), { lamports: LAMPORTS_PER_SOL, data: new Uint8Array(), owner: EXT.system }); // ORE fee collector

  // Fund the local keys (valueless local SOL).
  const fund: [string, number][] = [["admin", 50], ["keeper", 200], ["admission", 1], ["rescue", 20], ["crank", 100], ["observer", 1]];
  for (let i = 0; i < 21; i++) fund.push([`player${i}`, 20]);
  for (const [n, sol] of fund) await setAccount(BASE_RPC, K(n).publicKey, { lamports: sol * LAMPORTS_PER_SOL, data: new Uint8Array(), owner: EXT.system });

  // Deploy the candidate with the production CLI and loader (real deploy, admin = upgrade authority).
  const programId = new PublicKey(JSON.parse(readFileSync(CORE_KEYPAIR, "utf8")).slice(32, 64));
  if (!programId.equals(CORE_PROGRAM_ID)) throw new Error(`program keypair is ${programId.toBase58()}, expected ${CORE_PROGRAM_ID.toBase58()}`);
  const dep = spawnSync("solana", ["program", "deploy", "--use-rpc", "--url", BASE_RPC, "--keypair", keyPath("admin"), "--program-id", CORE_KEYPAIR, "--upgrade-authority", keyPath("admin"), CORE_SO], { encoding: "utf8" });
  if (dep.status !== 0) throw new Error(`deploy failed: ${dep.stderr || dep.stdout}`);

  // PER stand-in: same ELF, a no-op Magic program, the Magic context account.
  await installProgram(ER_RPC, CORE_PROGRAM_ID, CORE_SO);
  await installProgram(ER_RPC, EXT.magic, MAGIC_STUB);
  await installProgram(ER_RPC, EXT.acl, MAGIC_STUB); // ACL CPI target; its account effect is applied by per.ts
  await setAccount(ER_RPC, EXT.magicContext, { lamports: LAMPORTS_PER_SOL, data: new Uint8Array(1024), owner: EXT.magic });

  // Mandatory initialization through SDK v2, as on mainnet.
  const ix = new CoreIx();
  const admin = K("admin");
  const cluster = new PublicKey(genesis).toBytes();
  await sendAndConfirmTransaction(base, new Transaction().add(ix.initializeConfig({
    authority: admin.publicKey, admin: admin.publicKey, admissionSigner: K("admission").publicKey, cluster, oreProgramData: ore.programData(), oreProgramSlot: ORE_PIN_SLOT,
  })), [admin], { commitment: "confirmed" });
  const rules = encodeRules(launchProfile());
  await sendAndConfirmTransaction(base, new Transaction().add(ix.publishRules(admin.publicKey, rules)), [admin], { commitment: "confirmed" });
  const allow = [...Array.from({ length: 21 }, (_, i) => K(`player${i}`).publicKey)];
  for (let i = 0; i < allow.length; i += 6) {
    await sendAndConfirmTransaction(base, new Transaction().add(...allow.slice(i, i + 6).map((w) => ix.setAllowed(admin.publicKey, w, true))), [admin], { commitment: "confirmed" });
  }
  // The ORE board starts fresh (ore.ts runs the official rounds from here).
  await freshBoard(K("crank").publicKey);

  const deployment = {
    profile: "local-combined", base_rpc: BASE_RPC, er_rpc: ER_RPC, genesis, er_genesis: erGenesis, program_id: CORE_PROGRAM_ID.toBase58(),
    rules_hash: Buffer.from(rulesHash(rules)).toString("hex"), elf_sha256: spawnSync("sha256sum", [CORE_SO], { encoding: "utf8" }).stdout.split(" ")[0],
    ore_binary: "mainnet dump (sha256 d8e7977e…, ProgramData slot 477546227)", keys: Object.fromEntries(KEY_NAMES.map((n) => [n, { path: keyPath(n), pubkey: K(n).publicKey.toBase58() }])),
    controlled_inputs: [
      "base-layer signature verification off (VRF callbacks delivered as the VRF identity; the Ed25519 precompile still verifies)",
      "VRF randomness: sha256 of round, purpose and request slot (vrf.ts)",
      "Pyth storage trusts a local test signer; boundary payloads are real Pyth Pro prices re-signed by it (pyth.ts)",
      "ORE board reset to a fresh round; entropy var revealed with controlled values (ore.ts)",
      "PER emulated by a second local runtime; init_permission's ACL effect and the undelegation's base effect are applied by the emulator (per.ts); no TEE, no privacy evidence",
      `slot time ${process.env.LOCAL_SLOT_MS ?? "400"} ms (mainnet observed 211-226 ms)`,
      "runtime clocks moved forward to wall time when more than 1 s behind (adapters.ts clock keeper; corrections counted in /status)",
    ],
    started_at: new Date().toISOString(),
  };
  writeFileSync(join(VAR, "deployment.json"), JSON.stringify(deployment, null, 2) + "\n");
  console.log(JSON.stringify({ started: true, genesis, program: deployment.program_id, elf_sha256: deployment.elf_sha256 }));
}

const cmd = process.argv[2];
if (import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === "start") await start();
  else if (cmd === "stop") stop();
  else {
    console.error("usage: chain.ts start|stop");
    process.exit(2);
  }
}



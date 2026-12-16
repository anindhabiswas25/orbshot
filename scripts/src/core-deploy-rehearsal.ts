// ORB-ENG-004 deployment-cost rehearsal for orbshot-core, LOCAL evidence only.
//
// Deploys target/deploy/orbshot_core_program.so with the production loader
// (BPF upgradeable loader v3) and the production CLI (`solana program
// deploy`, Agave 4.4.2) into a throwaway solana-test-validator, then runs the
// mandatory initialization (initialize_config, publish_rules) through SDK v2.
// Every lamport the payer spends is attributed to a transaction or account.
// A binary search over the payer's starting balance finds the smallest
// balance with which the unmodified CLI flow succeeds.
//
//   pnpm --filter @orbshot/scripts core-deploy-rehearsal -- [--rent current|classic] [--no-search]
//
// `current` = the cluster's present SIMD-0437 rate (2,575 lamports/byte, as
// mainnet-beta and devnet report today); `classic` deactivates the SIMD-0437
// steps (6,960 lamports/byte). Writes docs/verification/local/deploy-rehearsal-<mode>.json.
// Never touches devnet or mainnet: the RPC is always the spawned validator.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { CoreIx, CorePdas, encodeRules, launchProfile, ore, rulesHash } from "@orbshot/sdk/v2";

const ROOT = resolve(import.meta.dirname, "../..");
const SO = join(ROOT, "target/deploy/orbshot_core_program.so");
const PROGRAM_KEYPAIR = join(ROOT, "target/deploy/orbshot_core-keypair.json");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SIMD0437 = ["4a6f7o7iTcA8hRDCrPLkSatnt5Ykxiu36wo5p1Tt12wC", "61BtM7BkDEE8Yq5fskEVAQT9mYA8qCejJWoLe5apqg81", "rntCigrTppP5JdZz7K8TyN9sMzLdAcXp8SejYpVpX6D"];

const args = process.argv.slice(2);
const mode = args.includes("--rent") && args[args.indexOf("--rent") + 1] === "classic" ? "classic" : "current";
const search = !args.includes("--no-search");
const port = mode === "classic" ? 28899 : 18899;
const RPC = `http://127.0.0.1:${port}`;
const work = mkdtempSync(join(tmpdir(), "orbshot-rehearsal-"));
const conn = new Connection(RPC, "confirmed");

function cli(argv: string[], allowFail = false) {
  const r = spawnSync("solana", [...argv, "--url", RPC, "--commitment", "confirmed"], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0 && !allowFail) throw new Error(`solana ${argv.join(" ")}\n${r.stdout}\n${r.stderr}`);
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
}
const keyfile = (kp: Keypair, name: string) => {
  const f = join(work, `${name}.json`);
  writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return f;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startValidator(): Promise<ChildProcess> {
  const flags = ["--ledger", join(work, "ledger"), "--rpc-port", String(port), "--faucet-port", String(port + 1001), "--gossip-port", String(port + 101), "--dynamic-port-range", `${port + 200}-${port + 260}`, "--quiet", "--reset"];
  // SIMD-0437 lowers lamports/byte only on the epoch boundary where its gates
  // activate; gates that are active at genesis (default genesis, or
  // --clone-feature-set) leave genesis rent at 6,960. `current` therefore
  // loads the three gates as *pending* feature accounts so the bank activates
  // them at the first epoch boundary, exactly as mainnet-beta and devnet did,
  // and waits for the 2,575 rate before deploying. `classic` keeps them off.
  for (const f of SIMD0437) flags.push("--deactivate-feature", f);
  if (mode === "current") {
    flags.push("--slots-per-epoch", "64");
    for (const f of SIMD0437) {
      const file = join(work, `feature-${f}.json`);
      // Feature { activated_at: None } (bincode Option<u64> = 9 bytes), owned by the feature program.
      writeFileSync(file, JSON.stringify({ pubkey: f, account: { lamports: LAMPORTS_PER_SOL, data: [Buffer.alloc(9).toString("base64"), "base64"], owner: "Feature111111111111111111111111111111111111", executable: false, rentEpoch: 0, space: 9 } }));
      flags.push("--account", f, file);
    }
  }
  const v = spawn("solana-test-validator", flags, { stdio: "ignore" });
  const want = mode === "current" ? 2575 : 6960;
  for (let i = 0; i < 240; i++) {
    try {
      // 128-byte account header + 1,000 data bytes; rate = (rent(1000) - rent(0)) / 1000.
      // At `finalized`: the CLI's rent quotes must already see the new rate, not only the confirmed bank.
      const rate = ((await conn.getMinimumBalanceForRentExemption(1000, "finalized")) - (await conn.getMinimumBalanceForRentExemption(0, "finalized"))) / 1000;
      if ((await conn.getSlot()) > 2 && rate === want) return v;
    } catch {}
    await sleep(500);
  }
  v.kill("SIGINT");
  throw new Error(`validator did not reach ${want} lamports/byte`);
}

async function fund(to: PublicKey, lamports: number) {
  for (let attempt = 0; ; attempt++) {
    try {
      const faucet = Keypair.generate();
      const sig = await conn.requestAirdrop(faucet.publicKey, lamports + LAMPORTS_PER_SOL);
      const bh = await conn.getLatestBlockhash("confirmed");
      await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports }));
      await sendAndConfirmTransaction(conn, tx, [faucet], { commitment: "confirmed" });
      if ((await conn.getBalance(to, "confirmed")) === lamports) return;
      throw new Error("funding mismatch");
    } catch (e) {
      if (attempt >= 9) throw e;
      await sleep(3000);
    }
  }
}

/** Every transaction the payer signed, oldest first, with fee and CU. */
async function payerTransactions(payer: PublicKey) {
  const sigs = (await conn.getSignaturesForAddress(payer, { limit: 1000 }, "confirmed")).reverse();
  const out: { sig: string; fee: number; cu: number; delta: number; program: string[] }[] = [];
  for (const s of sigs) {
    const t = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!t?.meta) continue;
    const keys = t.transaction.message.getAccountKeys().staticAccountKeys;
    const i = keys.findIndex((k) => k.equals(payer));
    if (i !== 0) continue; // payer is not the fee payer (e.g. the funding transfer)
    const progs = t.transaction.message.compiledInstructions.map((c) => keys[c.programIdIndex]!.toBase58());
    out.push({ sig: s.signature, fee: t.meta.fee, cu: t.meta.computeUnitsConsumed ?? 0, delta: t.meta.postBalances[i]! - t.meta.preBalances[i]!, program: progs });
  }
  return out;
}

async function rentFor(len: number) {
  return conn.getMinimumBalanceForRentExemption(len);
}

async function rehearse() {
  const elf = readFileSync(SO);
  const programKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(PROGRAM_KEYPAIR, "utf8"))));
  const authority = Keypair.generate();
  const bufferKp = Keypair.generate();
  const START = 5 * LAMPORTS_PER_SOL;
  await fund(authority.publicKey, START);
  const authFile = keyfile(authority, "authority");
  const bal = () => conn.getBalance(authority.publicKey, "confirmed");
  const steps: { step: string; balance: number }[] = [{ step: "start", balance: await bal() }];

  // 1. Buffer: create + write (the CLI's first phase), with the production CLI.
  cli(["program", "write-buffer", SO, "--buffer", keyfile(bufferKp, "buffer"), "--keypair", authFile, "--use-rpc"]);
  const bufInfo = await conn.getAccountInfo(bufferKp.publicKey, "confirmed");
  steps.push({ step: "buffer written", balance: await bal() });

  // 2. Deploy from the buffer (DeployWithMaxDataLen): the loader drains the
  //    buffer to the payer, then funds ProgramData and the program account.
  cli(["program", "deploy", "--buffer", bufferKp.publicKey.toBase58(), "--program-id", PROGRAM_KEYPAIR, "--keypair", authFile, "--upgrade-authority", authFile, "--use-rpc"]);
  steps.push({ step: "deployed", balance: await bal() });
  const programInfo = await conn.getAccountInfo(programKp.publicKey, "confirmed");
  const pd = PublicKey.findProgramAddressSync([programKp.publicKey.toBytes()], LOADER)[0];
  const pdInfo = await conn.getAccountInfo(pd, "confirmed");
  const bufferAfter = await conn.getAccountInfo(bufferKp.publicKey, "confirmed");

  // A program deployed in slot N is invocable from slot N+1 (program cache visibility).
  const deployedAt = await conn.getSlot("confirmed");
  while ((await conn.getSlot("confirmed")) <= deployedAt + 1) await sleep(200);

  // 3. Mandatory initialization through SDK v2 (authority = upgrade authority).
  const ix = new CoreIx();
  const admission = Keypair.generate();
  const cluster = createHash("sha256").update("orbshot:cluster:local-rehearsal").digest();
  const init = ix.initializeConfig({ authority: authority.publicKey, admin: authority.publicKey, admissionSigner: admission.publicKey, cluster, oreProgramData: ore.programData(), oreProgramSlot: 0n });
  await sendAndConfirmTransaction(conn, new Transaction().add(init), [authority], { commitment: "confirmed" });
  steps.push({ step: "initialize_config", balance: await bal() });
  const rules = encodeRules(launchProfile());
  await sendAndConfirmTransaction(conn, new Transaction().add(ix.publishRules(authority.publicKey, rules)), [authority], { commitment: "confirmed" });
  steps.push({ step: "publish_rules", balance: await bal() });

  const pdas = new CorePdas();
  const lam = async (k: PublicKey) => (await conn.getAccountInfo(k, "confirmed"))?.lamports ?? 0;
  const initAccounts = { config: await lam(pdas.config()), arena: await lam(pdas.arena()), rules: await lam(pdas.rules(rulesHash(rules))) };
  const txs = await payerTransactions(authority.publicKey);
  const fees = txs.reduce((a, t) => a + t.fee, 0);

  const minBalance = Math.min(...steps.map((s) => s.balance));
  const final = steps.at(-1)!.balance;
  return {
    elf_bytes: elf.length,
    elf_sha256: createHash("sha256").update(elf).digest("hex"),
    program_id: programKp.publicKey.toBase58(),
    steps,
    accounts: {
      buffer: { data_len: bufInfo!.data.length, lamports: bufInfo!.lamports, rent_exempt_min: await rentFor(bufInfo!.data.length), after_deploy: bufferAfter ? bufferAfter.lamports : "closed (drained to payer by the loader)" },
      programdata: { address: pd.toBase58(), data_len: pdInfo!.data.length, lamports: pdInfo!.lamports, rent_exempt_min: await rentFor(pdInfo!.data.length) },
      program: { data_len: programInfo!.data.length, lamports: programInfo!.lamports, rent_exempt_min: await rentFor(programInfo!.data.length) },
      init: initAccounts,
    },
    transactions: { count: txs.length, total_fees: fees, total_cu: txs.reduce((a, t) => a + t.cu, 0), largest_single_debit: Math.min(...txs.map((t) => t.delta)) },
    capital: {
      peak_drawdown: START - minBalance,
      final_spent: START - final,
      locked_in_accounts: pdInfo!.lamports + programInfo!.lamports + initAccounts.config + initAccounts.arena + initAccounts.rules,
      fees,
      // Conservation: spent = locked + fees (nothing else left the payer).
      conserved: START - final === pdInfo!.lamports + programInfo!.lamports + initAccounts.config + initAccounts.arena + initAccounts.rules + fees,
    },
  };
}

/** Smallest starting balance with which an unmodified `solana program deploy` succeeds. */
async function minimumStartingBalance(lo: number, hi: number) {
  const runs: { lamports: number; ok: boolean }[] = [];
  while (hi - lo > 1_000_000) {
    const mid = Math.floor((lo + hi) / 2);
    const payer = Keypair.generate();
    await fund(payer.publicKey, mid);
    const r = cli(["program", "deploy", SO, "--program-id", keyfile(Keypair.generate(), `p${mid}`), "--keypair", keyfile(payer, `k${mid}`), "--use-rpc", "--max-sign-attempts", "1"], true);
    runs.push({ lamports: mid, ok: r.ok });
    if (r.ok) hi = mid;
    else lo = mid;
  }
  return { minimum: hi, resolution: 1_000_000, runs };
}

const v = await startValidator();
try {
  const rentPerByte = (await rentFor(0)) / 128;
  const body: Record<string, unknown> = {
    evidence_class: "LOCAL — solana-test-validator, not devnet or mainnet",
    generated_at: new Date().toISOString(),
    toolchain: { cli: spawnSync("solana", ["--version"], { encoding: "utf8" }).stdout.trim(), loader: "BPFLoaderUpgradeab1e11111111111111111111111 (v3)" },
    rent_mode: mode === "current" ? "current (SIMD-0437 gates activated at epoch 1, as on mainnet-beta and devnet)" : "classic (SIMD-0437 inactive)",
    lamports_per_byte: rentPerByte,
    ...(await rehearse()),
  };
  const dir0 = join(ROOT, "docs/verification/local");
  mkdirSync(dir0, { recursive: true });
  writeFileSync(join(dir0, `deploy-rehearsal-${mode}.json`), JSON.stringify(body, null, 2) + "\n");
  if (search) {
    const peak = (body.capital as { peak_drawdown: number }).peak_drawdown;
    body.cli_minimum_starting_balance = await minimumStartingBalance(Math.floor(peak * 0.9), Math.ceil(peak * 2.2));
  }
  const dir = join(ROOT, "docs/verification/local");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `deploy-rehearsal-${mode}.json`);
  writeFileSync(out, JSON.stringify(body, null, 2) + "\n");
  console.log(JSON.stringify(body, null, 2));
  console.log(`wrote ${out}`);
} finally {
  v.kill("SIGINT");
  await sleep(1000);
  rmSync(work, { recursive: true, force: true });
}
// web3.js keeps re-dialling the stopped validator's websocket; exit explicitly.
process.exit(0);

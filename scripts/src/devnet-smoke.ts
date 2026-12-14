// Step 3 exit gate on devnet (build plan Step 3):
//   A. 2 wallets join + a donation to the vault -> lobby times out (<3) ->
//      both refunded exactly their deposit; donation goes to the rent payer.
//   B. 3 wallets join -> seal -> preparation times out -> a thief's claim is
//      rejected -> everyone refunded -> vault closed.
// Bootstraps config and rules v1 if missing. Devnet only (genesis checked).
//
//   pnpm --filter @orbshot/scripts devnet-smoke
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { configHash, errorCode } from "@orbshot/sdk";
import {
  LOADER_V3, PROGRAM_ID, accounts, assert, assertDevnet, balance, claim, claimAll, closeVault, configPda, conn,
  createRound, fetchRound, join, log, m, operator, players, root, rulesArg, rulesFromWire, rulesPda, sweep, transfer,
  transition, vaultPda, waitUntil, writeEvidence,
} from "./devnet.ts";

async function bootstrap() {
  if (!(await conn.getAccountInfo(configPda))) {
    const programData = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER_V3)[0];
    const sig = await m
      .initializeConfig(operator.publicKey, operator.publicKey)
      .accountsStrict({ config: configPda, authority: operator.publicKey, program: PROGRAM_ID, programData, systemProgram: SystemProgram.programId })
      .rpc();
    log("initialize_config", { sig });
  }
  const config = await accounts.config.fetch(configPda);
  const wire = JSON.parse(readFileSync(new URL("deployments/rules-v1.devnet.json", root), "utf8"));
  const rules = rulesFromWire(wire);
  if (config.activeRulesVersion === 0) {
    const sig = await m
      .publishRules(rulesArg(rules))
      .accountsStrict({ config: configPda, rulesAccount: rulesPda(1), admin: operator.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    log("publish_rules", { sig, version: 1 });
  }
  const stored = await accounts.rules.fetch(rulesPda(1));
  const sdkHash = Buffer.from(configHash(rules)).toString("hex");
  const chainHash = Buffer.from(stored.configHash).toString("hex");
  if (sdkHash !== chainHash) throw new Error(`config hash mismatch: sdk ${sdkHash} chain ${chainHash}`);
  log("rules_hash_matches_sdk", { hash: chainHash });
}

async function scenarioA() {
  console.log("\n== A: 2 join + donation, lobby times out under minimum");
  const { round } = await createRound();
  const vault = vaultPda(round);
  const rent = BigInt(await balance(vault));
  const ks = await players(2);
  for (const k of ks) log("join_round", { wallet: k.publicKey.toBase58(), sig: await join(round, k) });
  const donation = 7_000_000n;
  log("donation_to_vault", { lamports: donation, sig: await transfer(vault, Number(donation)) });
  let r = await fetchRound(round);
  assert(BigInt(r.grossDeposits.toString()) === 2n * BigInt(r.entryLamports.toString()), "donation must not count as deposit");
  await waitUntil(Number(r.lobbyDeadline), "lobby deadline");
  log("seal_lobby", { sig: await transition(round, "sealLobby") });
  r = await fetchRound(round);
  assert("cancelled" in r.status, `expected Cancelled, got ${JSON.stringify(r.status)}`);
  assert(r.cancelReason === errorCode("InsufficientPlayers"), `cancel reason ${r.cancelReason}`);
  log("cancelled", { reason: "InsufficientPlayers" });
  await claimAll(round, ks, BigInt(r.entryLamports.toString()));
  const vaultBefore = BigInt(await balance(vault));
  assert(vaultBefore === rent + donation, `vault ${vaultBefore} != rent ${rent} + donation ${donation}`);
  log("close_vault", { returned: vaultBefore, sig: await closeVault(round) });
  for (const k of ks) await sweep(k);
}

async function scenarioB() {
  console.log("\n== B: 3 join, seal, preparation timeout, thief rejected, refunds");
  const { round } = await createRound();
  const ks = await players(3);
  for (const k of ks) log("join_round", { wallet: k.publicKey.toBase58(), sig: await join(round, k) });
  let r = await fetchRound(round);
  await waitUntil(Number(r.lobbyDeadline), "lobby deadline");
  log("seal_lobby", { sig: await transition(round, "sealLobby") });
  r = await fetchRound(round);
  assert("preparing" in r.status, `expected Preparing, got ${JSON.stringify(r.status)}`);

  const thief = Keypair.generate();
  try {
    await claim(round, ks[0]!.publicKey, thief.publicKey);
    throw new Error("thief claim succeeded");
  } catch (e) {
    const msg = String((e as Error).message);
    assert(!msg.includes("thief claim succeeded"), msg);
    log("thief_claim_rejected", { error: msg.match(/Error Code: (\w+)/)?.[1] ?? msg.slice(0, 120) });
  }

  await waitUntil(Number(r.prepDeadline), "preparation deadline");
  log("cancel_timeout", { sig: await transition(round, "cancelTimeout") });
  r = await fetchRound(round);
  assert(r.cancelReason === errorCode("PrepExpired"), `cancel reason ${r.cancelReason}`);
  await claimAll(round, ks, BigInt(r.entryLamports.toString()));
  log("close_vault", { sig: await closeVault(round) });
  for (const k of ks) await sweep(k);
}

async function main() {
  await assertDevnet();
  log("start", { program: PROGRAM_ID.toBase58(), operator: operator.publicKey.toBase58(), balance: await balance(operator.publicKey) });
  await bootstrap();
  await scenarioA();
  await scenarioB();
  log("done", { pass: true, balance: await balance(operator.publicKey) });
}

main()
  .catch((e) => {
    log("failed", { error: String(e?.message ?? e) });
    process.exitCode = 1;
  })
  .finally(() => writeEvidence("step3", "devnet-smoke.json"));

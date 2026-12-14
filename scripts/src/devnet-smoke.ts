// Step 3 exit gate on devnet (build plan Step 3):
//   A. 2 wallets join + a donation to the vault -> lobby times out (<3) ->
//      both refunded exactly their deposit; donation goes to the rent payer.
//   B. 3 wallets join -> seal -> preparation times out -> a thief's claim is
//      rejected -> everyone refunded -> vault closed.
// Bootstraps config and rules v1 if missing. Devnet only (genesis checked).
//
//   pnpm --filter @orbshot/scripts devnet-smoke
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { configHash, errorCode, type RulesConfig } from "@orbshot/sdk";
import type { Address } from "@solana/kit";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const root = new URL("../../", import.meta.url);
const idl = JSON.parse(readFileSync(new URL("target/idl/orbshot.json", root), "utf8"));
const PROGRAM_ID = new PublicKey(idl.address);

const conn = new Connection(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const operator = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.WALLET ?? `${homedir()}/.config/solana/id.json`, "utf8"))),
);
const program = new Program(idl, new AnchorProvider(conn, new Wallet(operator), { commitment: "confirmed" }));
const evidence: Record<string, unknown>[] = [];
const log = (step: string, data: Record<string, unknown> = {}) => {
  const row = { step, ...data };
  evidence.push(row);
  console.log(JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

const pda = (...seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const configPda = pda(Buffer.from("config"));
const rulesPda = (v: number) => pda(Buffer.from("rules"), u32(v));
const roundPda = (id: bigint) => pda(Buffer.from("round"), u64(id));
const vaultPda = (round: PublicKey) => pda(Buffer.from("vault"), round.toBuffer());
const entryPda = (round: PublicKey, w: PublicKey) => pda(Buffer.from("entry"), round.toBuffer(), w.toBuffer());

// Untyped IDL: method and account names are checked at runtime by Anchor.
const m = program.methods as any;
const accounts = program.account as any;
const fetchRound = (k: PublicKey) => accounts.round.fetch(k);
const balance = (k: PublicKey) => conn.getBalance(k, "confirmed");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function chainTime(): Promise<number> {
  const slot = await conn.getSlot("confirmed");
  return (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
}
async function waitUntil(unix: number, label: string) {
  for (;;) {
    const now = await chainTime();
    if (now >= unix) return;
    console.log(`  waiting ${unix - now}s for ${label}`);
    await sleep(Math.min(10, unix - now) * 1000 + 500);
  }
}

async function transfer(to: PublicKey, lamports: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: operator.publicKey, toPubkey: to, lamports }));
  return sendAndConfirmTransaction(conn, tx, [operator], { commitment: "confirmed" });
}
async function sweep(from: Keypair) {
  const bal = await balance(from.publicKey);
  if (bal <= 5000) return;
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: operator.publicKey, lamports: bal - 5000 }));
  await sendAndConfirmTransaction(conn, tx, [from], { commitment: "confirmed" });
}

function rulesFromWire(w: any): RulesConfig {
  return {
    version: w.version, programVersion: w.program_version, entryLamports: BigInt(w.entry_lamports),
    minPlayers: w.min_players, maxPlayers: w.max_players, lobbyTimeoutS: w.lobby_timeout_s,
    prepTimeoutS: w.prep_timeout_s, startLeadS: w.start_lead_s, predictionS: w.prediction_s,
    suspenseS: w.suspense_s, settlementWindowS: w.settlement_window_s, gridCols: w.grid_cols,
    gridRows: w.grid_rows, maxShots: w.max_shots, feeBps: w.fee_bps, channel: w.channel,
    maxStalenessUs: BigInt(w.max_staleness_us), maxConfBps: w.max_conf_bps,
    maxPriceMantissa: BigInt(w.max_price_mantissa), maxAbsReturnPpb: BigInt(w.max_abs_return_ppb),
    assets: w.assets.map((a: any) => ({
      assetId: a.asset_id, ticker: a.ticker, lazerFeedId: a.lazer_feed_id, exponent: a.exponent,
      cellStepPpb: BigInt(a.cell_step_ppb), erFeed: a.er_feed as Address, erFeedOwner: a.er_feed_owner as Address,
      profileVersion: a.profile_version,
    })),
  };
}
/** Anchor TS argument form of RulesConfig. */
function rulesArg(r: RulesConfig) {
  const bn = (v: bigint) => new BN(v.toString());
  return {
    version: r.version, programVersion: r.programVersion, entryLamports: bn(r.entryLamports),
    minPlayers: r.minPlayers, maxPlayers: r.maxPlayers, lobbyTimeoutS: r.lobbyTimeoutS,
    prepTimeoutS: r.prepTimeoutS, startLeadS: r.startLeadS, predictionS: r.predictionS,
    suspenseS: r.suspenseS, settlementWindowS: r.settlementWindowS, gridCols: r.gridCols,
    gridRows: r.gridRows, maxShots: r.maxShots, feeBps: r.feeBps, channel: r.channel,
    maxStalenessUs: bn(r.maxStalenessUs), maxConfBps: r.maxConfBps,
    maxPriceMantissa: bn(r.maxPriceMantissa), maxAbsReturnPpb: bn(r.maxAbsReturnPpb),
    assets: r.assets.map((a) => {
      const ticker = Array(8).fill(0);
      [...Buffer.from(a.ticker, "ascii")].forEach((b, i) => (ticker[i] = b));
      return {
        assetId: a.assetId, ticker, lazerFeedId: a.lazerFeedId, exponent: a.exponent,
        cellStepPpb: bn(a.cellStepPpb), erFeed: new PublicKey(a.erFeed), erFeedOwner: new PublicKey(a.erFeedOwner),
        profileVersion: a.profileVersion,
      };
    }),
  };
}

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

async function createRound(): Promise<{ round: PublicKey; id: bigint }> {
  const config = await accounts.config.fetch(configPda);
  if (!config.activeRound.equals(PublicKey.default)) throw new Error(`a round is still active: ${config.activeRound}`);
  const id = BigInt(config.nextRoundId.toString());
  const round = roundPda(id);
  const sig = await m
    .createRound(new BN(id.toString()))
    .accountsStrict({
      config: configPda, rules: rulesPda(config.activeRulesVersion), round, vault: vaultPda(round),
      payer: operator.publicKey, systemProgram: SystemProgram.programId,
    })
    .rpc();
  log("create_round", { id, round: round.toBase58(), sig });
  return { round, id };
}

async function join(round: PublicKey, wallet: Keypair) {
  const r = await fetchRound(round);
  return m
    .joinRound(Array.from(r.rulesHash), r.entryLamports)
    .accountsStrict({
      config: configPda, round, vault: vaultPda(round), entry: entryPda(round, wallet.publicKey),
      wallet: wallet.publicKey, payer: wallet.publicKey, systemProgram: SystemProgram.programId,
    })
    .signers([wallet])
    .rpc();
}
const transition = async (round: PublicKey, method: "sealLobby" | "cancelTimeout") => {
  const r = await fetchRound(round);
  return m[method]()
    .accountsStrict({ config: configPda, round, rules: rulesPda(r.rulesVersion) })
    .rpc();
};
const claim = (round: PublicKey, entryWallet: PublicKey, recipient = entryWallet) =>
  m
    .claimFor()
    .accountsStrict({ round, vault: vaultPda(round), entry: entryPda(round, entryWallet), wallet: recipient })
    .rpc();
const closeVault = (round: PublicKey) =>
  m.closeVault().accountsStrict({ round, vault: vaultPda(round), rentPayer: operator.publicKey }).rpc();

async function players(n: number): Promise<Keypair[]> {
  const ks = Array.from({ length: n }, () => Keypair.generate());
  for (const k of ks) await transfer(k.publicKey, 0.11 * LAMPORTS_PER_SOL);
  return ks;
}

async function claimAll(round: PublicKey, ks: Keypair[], entry: bigint) {
  for (const k of ks) {
    const before = BigInt(await balance(k.publicKey));
    const sig = await claim(round, k.publicKey);
    const got = BigInt(await balance(k.publicKey)) - before;
    if (got !== entry) throw new Error(`refund ${got} != ${entry}`);
    log("claim_for", { wallet: k.publicKey.toBase58(), lamports: got, sig });
  }
}

const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };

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
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not devnet");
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
  .finally(() => {
    const dir = new URL("docs/step3/", root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      new URL("devnet-smoke.json", dir),
      JSON.stringify({ at: new Date().toISOString(), evidence }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n",
    );
  });

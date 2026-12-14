// Shared devnet plumbing for the operator scripts: connection, operator
// wallet, Anchor program, PDAs, evidence log, clock waits and transfers.
// Refuses to run anywhere but devnet (genesis checked in assertDevnet).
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
import type { RulesConfig } from "@orbshot/sdk";
import type { Address } from "@solana/kit";

export const { AnchorProvider, BN, Program, Wallet } = anchor;
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const root = new URL("../../", import.meta.url);
export const idl = JSON.parse(readFileSync(new URL("target/idl/orbshot.json", root), "utf8"));
export const PROGRAM_ID = new PublicKey(idl.address);

export const conn = new Connection(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
export const operator = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.WALLET ?? `${homedir()}/.config/solana/id.json`, "utf8"))),
);
export const program = new Program(idl, new AnchorProvider(conn, new Wallet(operator), { commitment: "confirmed" }));
export const evidence: Record<string, unknown>[] = [];
export const log = (step: string, data: Record<string, unknown> = {}) => {
  const row = { step, ...data };
  evidence.push(row);
  console.log(JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

export const pda = (...seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
export const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
export const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
export const configPda = pda(Buffer.from("config"));
export const rulesPda = (v: number) => pda(Buffer.from("rules"), u32(v));
export const roundPda = (id: bigint) => pda(Buffer.from("round"), u64(id));
export const vaultPda = (round: PublicKey) => pda(Buffer.from("vault"), round.toBuffer());
export const entryPda = (round: PublicKey, w: PublicKey) => pda(Buffer.from("entry"), round.toBuffer(), w.toBuffer());
export const shotPda = (round: PublicKey, w: PublicKey) => pda(Buffer.from("shot"), round.toBuffer(), w.toBuffer());

// Untyped IDL: method and account names are checked at runtime by Anchor.
export const m = program.methods as any;
export const accounts = program.account as any;
export const fetchRound = (k: PublicKey) => accounts.round.fetch(k);
export const balance = (k: PublicKey) => conn.getBalance(k, "confirmed");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function chainTime(): Promise<number> {
  const slot = await conn.getSlot("confirmed");
  return (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
}
export async function waitUntil(unix: number, label: string) {
  for (;;) {
    const now = await chainTime();
    if (now >= unix) return;
    console.log(`  waiting ${unix - now}s for ${label}`);
    await sleep(Math.min(10, unix - now) * 1000 + 500);
  }
}

/** Sends a simple transfer, retrying only when the RPC lost the blockhash
 *  (nothing landed, so a resend cannot double-pay). */
async function sendSimple(tx: Transaction, signers: Keypair[]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
    } catch (e) {
      if (attempt >= 3 || !String((e as Error).message).includes("Blockhash not found")) throw e;
      await sleep(1000);
    }
  }
}
export async function transfer(to: PublicKey, lamports: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: operator.publicKey, toPubkey: to, lamports }));
  return sendSimple(tx, [operator]);
}
export async function sweep(from: Keypair) {
  const bal = await balance(from.publicKey);
  if (bal <= 5000) return;
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: operator.publicKey, lamports: bal - 5000 }));
  await sendSimple(tx, [from]);
}

export function rulesFromWire(w: any): RulesConfig {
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
export function rulesArg(r: RulesConfig) {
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

export const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };

export async function assertDevnet() {
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not devnet");
}

/** Anchor error name from a failed send, or a short message. */
export function errorName(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  const logs: string[] = (e as { logs?: string[] })?.logs ?? (e as { transactionLogs?: string[] })?.transactionLogs ?? [];
  const all = [msg, ...logs].join("\n");
  return all.match(/Error Code: (\w+)/)?.[1] ?? all.match(/custom program error: (0x[0-9a-f]+)/)?.[1] ?? msg.slice(0, 160);
}

/** Logs of transactions by signature (raw batch: devnet has v1 transactions web3.js 1.x can't decode). */
export async function txLogs(sigs: string[]): Promise<({ err: unknown; logs: string[] } | null)[]> {
  if (!sigs.length) return [];
  const res: any[] = await (conn as any)._rpcBatchRequest(
    sigs.map((s) => ({ methodName: "getTransaction", args: [s, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }] })),
  );
  return res.map((r) => (r.result ? { err: r.result.meta?.err ?? null, logs: r.result.meta?.logMessages ?? [] } : null));
}

/** Write the evidence log to docs/<dir>/<file>. */
export function writeEvidence(dir: string, file: string) {
  const url = new URL(`docs/${dir}/`, root);
  mkdirSync(url, { recursive: true });
  writeFileSync(
    new URL(file, url),
    JSON.stringify({ at: new Date().toISOString(), evidence }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n",
  );
}

// ---- round flow (any keeper may call these)

export async function createRound(): Promise<{ round: PublicKey; id: bigint }> {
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

export async function join(round: PublicKey, wallet: Keypair) {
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
export const transition = async (round: PublicKey, method: "sealLobby" | "cancelTimeout" | "scheduleRound" | "finalizeRound") => {
  const r = await fetchRound(round);
  return m[method]()
    .accountsStrict({ config: configPda, round, rules: rulesPda(r.rulesVersion) })
    .rpc();
};
export const claim = (round: PublicKey, entryWallet: PublicKey, recipient = entryWallet) =>
  m
    .claimFor()
    .accountsStrict({ round, vault: vaultPda(round), entry: entryPda(round, entryWallet), wallet: recipient })
    .rpc();
/** Rent goes back to whoever paid it (the round's `rent_payer`). */
export const closeVault = async (round: PublicKey) =>
  m.closeVault().accountsStrict({ round, vault: vaultPda(round), rentPayer: (await fetchRound(round)).rentPayer }).rpc();

/** close_shot for every record of a terminal round that is back on base
 *  (delegated ones must be returned by the worker first). */
export async function closeShots(round: PublicKey) {
  const r = await fetchRound(round);
  const sigs: string[] = [];
  for (const w of r.roster.slice(0, r.entryCount) as PublicKey[]) {
    const shot = shotPda(round, w);
    const info = await conn.getAccountInfo(shot, "confirmed");
    if (!info || !info.owner.equals(PROGRAM_ID)) continue;
    const rec = program.coder.accounts.decode("shotRecord", info.data);
    sigs.push(await m.closeShot().accountsStrict({ round, shot, rentPayer: rec.rentPayer }).rpc());
  }
  return sigs;
}

export async function players(n: number): Promise<Keypair[]> {
  const ks = Array.from({ length: n }, () => Keypair.generate());
  for (const k of ks) await transfer(k.publicKey, 0.11 * LAMPORTS_PER_SOL);
  return ks;
}

export async function claimAll(round: PublicKey, ks: Keypair[], entry: bigint) {
  for (const k of ks) {
    const before = BigInt(await balance(k.publicKey));
    const sig = await claim(round, k.publicKey);
    const got = BigInt(await balance(k.publicKey)) - before;
    if (got !== entry) throw new Error(`refund ${got} != ${entry}`);
    log("claim_for", { wallet: k.publicKey.toBase58(), lamports: got, sig });
  }
}

/** Saves a run's throwaway wallets (gitignored `*-keypair.json`, mode 0600)
 *  so an interrupted run can still be recovered by hand. */
export function saveRunKeys(roundId: bigint, ks: Record<string, Keypair>) {
  const url = new URL("keys/", root);
  mkdirSync(url, { recursive: true });
  const body = Object.fromEntries(Object.entries(ks).map(([k, v]) => [k, Array.from(v.secretKey)]));
  writeFileSync(new URL(`devnet-run-r${roundId}-keypair.json`, url), JSON.stringify(body), { mode: 0o600 });
}

/** Recovers an abandoned OPEN/PREPARING/SCHEDULED/SETTLING round left by an interrupted
 *  run: waits for its timeout, cancels, refunds every seat to its own wallet
 *  and closes the vault. */
export async function recoverStuckRound() {
  const config = await accounts.config.fetch(configPda);
  if (config.activeRound.equals(PublicKey.default)) return;
  const round: PublicKey = config.activeRound;
  let r = await fetchRound(round);
  if ("open" in r.status && r.entryCount === 0) return; // clearEmptyLobby's job
  // Step until terminal: a lobby with >= min players seals into PREPARING.
  const sigs: string[] = [];
  while (!("finalized" in r.status || "cancelled" in r.status)) {
    if ("open" in r.status) {
      // Fewer than min_players: sealing at the deadline cancels the lobby.
      await waitUntil(Number(r.lobbyDeadline), "abandoned lobby deadline");
      sigs.push(await transition(round, "sealLobby"));
    } else {
      const deadline = "preparing" in r.status ? Number(r.prepDeadline) : r.ready ? Number(r.settleDeadline) : Number(r.t0);
      await waitUntil(deadline, "abandoned round timeout");
      sigs.push(await transition(round, "cancelTimeout"));
    }
    r = await fetchRound(round);
  }
  const sig = sigs.join(",");
  r = await fetchRound(round);
  const claims = [];
  for (const w of r.roster.slice(0, r.entryCount) as PublicKey[]) claims.push(await claim(round, w));
  log("recovered_abandoned_round", { round: round.toBase58(), cancel: sig, cancelReason: r.cancelReason, claims, close: await closeVault(round), closeShots: await closeShots(round) });
}

/** Clears an abandoned, empty lobby left by an interrupted run: waits for its
 *  deadline, seals (which cancels it with 0 players) and closes the vault. */
export async function clearEmptyLobby() {
  const config = await accounts.config.fetch(configPda);
  if (config.activeRound.equals(PublicKey.default)) return;
  const round: PublicKey = config.activeRound;
  const r = await fetchRound(round);
  if (!("open" in r.status) || r.entryCount !== 0) throw new Error(`active round ${round} is not an empty lobby`);
  await waitUntil(Number(r.lobbyDeadline), "abandoned lobby deadline");
  log("clear_abandoned_lobby", { round: round.toBase58(), seal: await transition(round, "sealLobby"), close: await closeVault(round) });
}

// Pyth settlement and MagicBlock VRF helpers shared by the devnet gates.
// Needs PYTH_API_KEY in the environment; never commit it.
import {
  ComputeBudgetProgram,
  Ed25519Program,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { PROGRAM_ID, configPda, conn, errorName, fetchRound, log, m, operator, pda, sleep } from "./devnet.ts";

export const PYTH_URL = process.env.PYTH_SIGNED_PRICE_URL ?? "https://pyth-lazer.dourolabs.app/v1/price";
export const PYTH_PROGRAM = new PublicKey("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
export const PYTH_STORAGE = new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
export const VRF_PROGRAM = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
export const VRF_QUEUE = new PublicKey("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");
export const MESSAGE_OFFSET = 12; // 8-byte discriminator + 4-byte Vec length

export type Kind = "open" | "close";
export const kindArg = (k: Kind) => (k === "open" ? { open: {} } : { close: {} });
export const evidencePda = (round: PublicKey, k: Kind) =>
  pda(Buffer.from("evidence"), round.toBuffer(), Buffer.from([k === "open" ? 0 : 1]));

// ------------------------------------------------------------------ Pyth

export async function fetchSigned(timestampUs: bigint, feeds: number[]): Promise<{ message: Buffer; parsed: unknown }> {
  const key = process.env.PYTH_API_KEY;
  if (!key) throw new Error("PYTH_API_KEY is required (never commit it)");
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(PYTH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "fixed_rate@200ms",
        formats: ["solana"],
        properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
        timestamp: Number(timestampUs),
        priceFeedIds: feeds,
        ignoreInvalidFeeds: false,
        jsonBinaryEncoding: "base64",
        parsed: true,
      }),
    });
    if (res.ok) {
      const body = (await res.json()) as { solana?: { data: string }; parsed?: unknown };
      if (!body.solana) throw new Error("response has no solana payload: entitlement/format issue");
      return { message: Buffer.from(body.solana.data, "base64"), parsed: body.parsed };
    }
    // PRD §5.1: retry 404/429/503 with backoff and jitter; 401/403 is a hard stop.
    if (res.status === 401 || res.status === 403) throw new Error(`Pyth auth/entitlement failure ${res.status}`);
    await sleep(500 * 2 ** Math.min(attempt, 4) + Math.random() * 250);
  }
  throw new Error("signed price unavailable after retries");
}

/** Port of pyth_lazer_solana_contract::ed25519_program_args for one signature. */
export function ed25519Ix(message: Buffer, ixIndex: number): TransactionInstruction {
  const signatureOffset = MESSAGE_OFFSET + 4;
  const publicKeyOffset = signatureOffset + 64;
  const sizeOffset = publicKeyOffset + 32;
  const messageDataOffset = sizeOffset + 2;
  const messageDataSize = message.readUInt16LE(sizeOffset - MESSAGE_OFFSET);
  const data = Buffer.alloc(16);
  data.writeUInt8(1, 0);
  [signatureOffset, ixIndex, publicKeyOffset, ixIndex, messageDataOffset, messageDataSize, ixIndex].forEach((v, i) =>
    data.writeUInt16LE(v, 2 + i * 2),
  );
  return new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data });
}

let treasury: PublicKey | undefined;

/** Pyth's fee treasury, read from its storage account (never hardcoded). */
export async function pythTreasury(): Promise<PublicKey> {
  if (!treasury) {
    const storage = await conn.getAccountInfo(PYTH_STORAGE);
    if (!storage) throw new Error("Pyth storage missing on devnet");
    treasury = new PublicKey(storage.data.subarray(8 + 32, 8 + 64));
  }
  return treasury;
}

/** Ed25519 ix (index 0) + submit_snapshot (index 1) + compute limit. */
export async function submitSnapshot(round: PublicKey, kind: Kind, message: Buffer, opts: { signedBytes?: Buffer } = {}) {
  const r = await fetchRound(round);
  const ix = await m
    .submitSnapshot(message, kindArg(kind), 0)
    .accountsStrict({
      payer: operator.publicKey,
      config: configPda,
      round,
      rules: r.rules,
      evidence: evidencePda(round, kind),
      pythProgram: PYTH_PROGRAM,
      pythStorage: PYTH_STORAGE,
      pythTreasury: await pythTreasury(),
      systemProgram: SystemProgram.programId,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    })
    .instruction();
  const tx = new Transaction().add(
    ed25519Ix(opts.signedBytes ?? message, 1),
    ix,
    ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }),
  );
  tx.feePayer = operator.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const txBytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  const sig = await sendAndConfirmTransaction(conn, tx, [operator], { commitment: "confirmed" });
  const meta = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  return { sig, txBytes, computeUnits: meta?.meta?.computeUnitsConsumed };
}

export async function expectRejected(step: string, want: string | null, fn: () => Promise<unknown>) {
  try {
    const got = await fn();
    throw new Error(`${step}: expected rejection, got ${JSON.stringify(got)}`);
  } catch (e) {
    const name = errorName(e);
    if (String((e as Error).message).startsWith(`${step}: expected rejection`)) throw e;
    if (want && name !== want) throw new Error(`${step}: expected ${want}, got ${name}`);
    log(step, { rejected: true, error: name });
  }
}

// ------------------------------------------------------------------- VRF

export const programIdentity = PublicKey.findProgramAddressSync([Buffer.from("identity")], PROGRAM_ID)[0];

export const requestPair = (round: PublicKey) =>
  m
    .requestPair()
    .accountsStrict({
      payer: operator.publicKey,
      round,
      oracleQueue: VRF_QUEUE,
      programIdentity,
      vrfProgram: VRF_PROGRAM,
      slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

// Spike 1 — Pyth Pro exact-time signed price, verified on devnet (PRD §5.1, gate G1).
//
// Usage: PYTH_API_KEY=... pnpm spike:pyth
// Proves: fetch at an exact aligned timestamp → ed25519 ix + verify_price CPI
// succeeds; tampered bytes, wrong timestamp, missing ed25519 ix and wrong feed
// order are all rejected.
import { BN } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { BASE_RPC, assertDevnet, errorSummary, loadKeypair, pda, programFor, record } from "./common.ts";

const PYTH_URL = process.env.PYTH_SIGNED_PRICE_URL ?? "https://pyth-lazer.dourolabs.app/v1/price";
const PYTH_PROGRAM = new PublicKey("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
const PYTH_STORAGE = new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
const FEEDS: [number, number] = [1, 6]; // BTC/USD (X), SOL/USD (Y)
const MESSAGE_OFFSET = 12; // 8-byte Anchor discriminator + 4-byte Vec length

async function fetchSigned(timestampUs: bigint): Promise<{ message: Buffer; parsed: unknown }> {
  const key = process.env.PYTH_API_KEY;
  if (!key) throw new Error("PYTH_API_KEY is required (never commit it)");
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(PYTH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "fixed_rate@200ms",
        formats: ["solana"],
        properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
        timestamp: Number(timestampUs),
        priceFeedIds: FEEDS,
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
    // PRD §5.1: retry 404/429/503 with backoff; 401/403 is a hard stop.
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Pyth auth/entitlement failure ${res.status}: ${await res.text()}`);
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
  }
  throw new Error("signed price unavailable after retries");
}

/** Port of pyth_lazer_solana_contract::ed25519_program_args for one signature. */
function ed25519Ix(message: Buffer, ixIndex: number, startingOffset: number): TransactionInstruction {
  const signatureOffset = startingOffset + 4;
  const publicKeyOffset = signatureOffset + 64;
  const sizeOffset = publicKeyOffset + 32;
  const messageDataOffset = sizeOffset + 2;
  const messageDataSize = message.readUInt16LE(sizeOffset - startingOffset);
  const data = Buffer.alloc(2 + 14);
  data.writeUInt8(1, 0); // num signatures
  data.writeUInt8(0, 1); // padding
  [signatureOffset, ixIndex, publicKeyOffset, ixIndex, messageDataOffset, messageDataSize, ixIndex].forEach(
    (v, i) => data.writeUInt16LE(v, 2 + i * 2),
  );
  return new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data });
}

async function main() {
  const conn = new Connection(BASE_RPC, "confirmed");
  await assertDevnet(conn);
  const payer = loadKeypair();
  const program = programFor(conn, payer);

  // Treasury is read from storage, never hardcoded (devnet ≠ docs value).
  const storage = await conn.getAccountInfo(PYTH_STORAGE);
  if (!storage) throw new Error("Pyth storage missing on devnet");
  const treasury = new PublicKey(storage.data.subarray(8 + 32, 8 + 64));

  // Exact integer second, safely in the past so the update exists.
  const tsUs = BigInt(Math.floor(Date.now() / 1000) - 30) * 1_000_000n;
  const t0 = Date.now();
  const { message, parsed } = await fetchSigned(tsUs);
  const fetchMs = Date.now() - t0;

  const accounts = {
    payer: payer.publicKey,
    pythProgram: PYTH_PROGRAM,
    pythStorage: PYTH_STORAGE,
    pythTreasury: treasury,
    systemProgram: SystemProgram.programId,
    instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
  };
  const pricePda = pda([Buffer.from("price_probe"), payer.publicKey.toBuffer()]);

  async function attempt(
    label: string,
    msg: Buffer,
    expectedTs: bigint,
    feeds: [number, number],
    opts: { withEd25519?: boolean } = {},
  ) {
    const verifyIx = await program.methods
      .verifyPrice(msg, new BN(expectedTs.toString()), feeds[0], feeds[1])
      .accountsPartial({ ...accounts, priceProbe: pricePda })
      .instruction();
    const ixs: TransactionInstruction[] = [];
    if (opts.withEd25519 !== false) ixs.push(ed25519Ix(msg, 1, MESSAGE_OFFSET));
    ixs.push(verifyIx);
    // Compute budget goes last so the ed25519 ix stays at index 0.
    ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
    const tx = new Transaction().add(...ixs);
    // serialize() needs a fee payer and blockhash just to measure the size.
    tx.feePayer = payer.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    try {
      const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
      const meta = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      record("pyth", { case: label, ok: true, sig, txBytes: size, computeUnits: meta?.meta?.computeUnitsConsumed });
      return true;
    } catch (e) {
      record("pyth", { case: label, ok: false, error: errorSummary(e), txBytes: size });
      return false;
    }
  }

  record("pyth", { case: "fetch", timestampUs: tsUs.toString(), messageBytes: message.length, fetchMs, parsed });

  const results = {
    valid: await attempt("valid exact snapshot", message, tsUs, FEEDS),
    wrongTs: await attempt("wrong expected timestamp (+1s)", message, tsUs + 1_000_000n, FEEDS),
    tampered: await attempt(
      "tampered payload byte",
      (() => {
        const m = Buffer.from(message);
        m[m.length - 5] ^= 0xff;
        return m;
      })(),
      tsUs,
      FEEDS,
    ),
    noEd25519: await attempt("missing ed25519 instruction", message, tsUs, FEEDS, { withEd25519: false }),
    wrongOrder: await attempt("feed order reversed", message, tsUs, [FEEDS[1], FEEDS[0]]),
  };
  const pass = results.valid && !results.wrongTs && !results.tampered && !results.noEd25519 && !results.wrongOrder;
  record("pyth", { case: "summary", pass, results });
  if (!pass) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

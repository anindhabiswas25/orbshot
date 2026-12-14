// Oracle evidence (PRD §5.1): exact-time signed Pyth payloads and archive.
// The parsed JSON is informational; only the signed bytes reach the chain.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {
  ComputeBudgetProgram,
  Ed25519Program,
  type PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Chain } from "./chain.ts";
import { evidenceFetch } from "./metrics.ts";

/** 401/403: credentials broken. Alert and stop new rounds (PRD §5.1). */
export class PythAuthError extends Error {}

export const MESSAGE_OFFSET = 12; // 8-byte discriminator + 4-byte Vec length

export interface Signed {
  message: Buffer;
  parsed: unknown;
  payloadHash: string;
}

/** SHA-256 of the signed payload inside a Solana-format message (what the program stores). */
export function payloadHash(message: Buffer): string {
  // magic(4) | signature(64) | pubkey(32) | size u16 | payload
  const size = message.readUInt16LE(100);
  return createHash("sha256").update(message.subarray(102, 102 + size)).digest("hex");
}

export async function fetchSigned(chain: Chain, timestampUs: bigint, feeds: number[], deadlineMs: number): Promise<Signed> {
  const started = Date.now();
  const done = (status: string) => evidenceFetch.observe({ status }, (Date.now() - started) / 1000);
  const key = chain.cfg.pythKey;
  if (!key) {
    done("auth");
    throw new PythAuthError("PYTH_API_KEY missing");
  }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(chain.cfg.pythUrl, {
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
    }).catch((e) => ({ ok: false, status: 0, error: e }) as const);
    if (res.ok) {
      const body = (await (res as Response).json()) as { solana?: { data: string }; parsed?: unknown };
      if (!body.solana) {
        done("auth");
        throw new PythAuthError("response without solana payload (entitlement?)");
      }
      const message = Buffer.from(body.solana.data, "base64");
      done("ok");
      return { message, parsed: body.parsed, payloadHash: payloadHash(message) };
    }
    if (res.status === 401 || res.status === 403) {
      done("auth");
      throw new PythAuthError(`Pyth HTTP ${res.status}`);
    }
    // 404/429/503/network: backoff with jitter, bounded by the deadline.
    const wait = Math.min(8000, 400 * 2 ** Math.min(attempt, 5)) + Math.random() * 250;
    if (Date.now() + wait > deadlineMs) {
      done("unavailable");
      throw new Error(`signed price unavailable (last HTTP ${res.status})`);
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** Archive the raw signed bytes, named by the on-chain payload hash. */
export function archive(chain: Chain, round: PublicKey, kind: "open" | "close", s: Signed, timestampUs: bigint): string {
  const dir = new URL(`${round.toBase58()}/`, chain.cfg.proofDir);
  mkdirSync(dir, { recursive: true });
  const file = new URL(`${kind}-${s.payloadHash}.bin`, dir);
  if (!existsSync(file)) {
    writeFileSync(file, s.message);
    writeFileSync(
      new URL(`${kind}-${s.payloadHash}.json`, dir),
      JSON.stringify({ round: round.toBase58(), kind, timestamp_us: timestampUs.toString(), parsed: s.parsed }, null, 2),
    );
  }
  return file.pathname;
}

/** Port of pyth_lazer_solana_contract::ed25519_program_args (one signature). */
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

export async function snapshotIxs(chain: Chain, round: PublicKey, rules: PublicKey, kind: "open" | "close", message: Buffer) {
  if (!treasury) {
    const storage = await chain.conn.getAccountInfo(chain.cfg.pythStorage);
    if (!storage) throw new Error("Pyth storage missing");
    const { PublicKey } = await import("@solana/web3.js");
    treasury = new PublicKey(storage.data.subarray(8 + 32, 8 + 64)); // read, never hardcoded
  }
  const ix = await chain.m
    .submitSnapshot(message, kind === "open" ? { open: {} } : { close: {} }, 0)
    .accountsStrict({
      payer: chain.cfg.keeper.publicKey,
      config: chain.configPda(),
      round,
      rules,
      evidence: chain.evidencePda(round, kind),
      pythProgram: chain.cfg.pythProgram,
      pythStorage: chain.cfg.pythStorage,
      pythTreasury: treasury,
      systemProgram: SystemProgram.programId,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    })
    .instruction();
  return [ed25519Ix(message, 1), ix, ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 })];
}

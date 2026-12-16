// Oracle evidence (PRD §5.1): exact-time signed Pyth payloads and archive.
// The parsed JSON is informational; only the signed bytes reach the chain.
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
import { messagePayloadHash, ProofArchive } from "./archive.ts";

/** 401/403: credentials broken. Alert and stop new rounds (PRD §5.1). */
export class PythAuthError extends Error {}

export const MESSAGE_OFFSET = 12; // 8-byte discriminator + 4-byte Vec length

export interface Signed {
  message: Buffer;
  parsed: unknown;
  payloadHash: string;
}

/** SHA-256 of the signed payload inside a Solana-format message (what the program stores). */
export const payloadHash = (message: Buffer): string => messagePayloadHash(message);

/** Retry interval while the exact-time update is still being aggregated. */
export const FAST_RETRY_MS = 150;
/** Fast retries for this long after the boundary, then exponential backoff. */
export const FAST_WINDOW_MS = 6_000;

/** Only the Pyth endpoint and key are read (the v2 oracle route passes just these). */
export type PythSource = { cfg: { pythUrl: string; pythKey: string | undefined } };

export async function fetchSigned(chain: PythSource, timestampUs: bigint, feeds: number[], deadlineMs: number): Promise<Signed> {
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
    // 404 right after the boundary: the exact-time update is not aggregated
    // yet, so retry quickly. 429/503/network, or later: backoff with jitter.
    // Always bounded by the deadline.
    const fresh = res.status === 404 && Date.now() < Number(timestampUs / 1000n) + FAST_WINDOW_MS;
    const wait = fresh ? FAST_RETRY_MS : Math.min(8000, 400 * 2 ** Math.min(attempt, 5)) + Math.random() * 250;
    if (Date.now() + wait > deadlineMs) {
      done("unavailable");
      throw new Error(`signed price unavailable (last HTTP ${res.status})`);
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** Archive the raw signed bytes, content-addressed (see archive.ts). Returns the object path. */
export function archive(chain: Chain, round: PublicKey, kind: "open" | "close", s: Signed, timestampUs: bigint, feeds: number[]): string {
  const a = new ProofArchive(chain.cfg.proofDir);
  const e = a.put(round.toBase58(), { kind, timestamp_us: timestampUs.toString(), lazer_feed_ids: feeds, channel: "fixed_rate@200ms", parsed: s.parsed }, s.message);
  if (e.payload_hash !== s.payloadHash) throw new Error("archive: payload hash mismatch");
  return a.objectPath(e.object_sha256);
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

/**
 * Starts the exact-time fetch as soon as the boundary passes on the wall
 * clock, ahead of the base Clock (which trails it by ~1-2 s on devnet), so
 * the payload is ready when the program will accept it. One fetch per
 * (round, kind); a failure is dropped so the job's own fetch retries.
 */
export class Prefetcher {
  private inflight = new Map<string, Promise<Signed>>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** When each fetch started and finished, ms after its boundary (for logs and metrics). */
  readonly timing = new Map<string, { startedMs: number; doneMs?: number }>();

  constructor(
    private chain: Chain,
    /** Called with the round when a payload arrives, so it is submitted at once. */
    private onReady: (round: string) => void = () => {},
  ) {}

  private key(round: string, kind: "open" | "close", timestampUs: bigint) {
    return `${round}:${kind}:${timestampUs}`;
  }

  /**
   * Arms a timer for the exact boundary (wall clock), so the fetch starts on
   * time no matter how long a coordinator tick takes; starts now if due.
   */
  schedule(round: string, kind: "open" | "close", timestampUs: bigint, feeds: number[], deadlineMs: number) {
    const k = this.key(round, kind, timestampUs);
    if (this.inflight.has(k) || this.timers.has(k)) return;
    const delay = Number(timestampUs / 1000n) - Date.now();
    if (delay <= 0) return this.want(round, kind, timestampUs, feeds, deadlineMs);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        this.want(round, kind, timestampUs, feeds, deadlineMs);
      }, delay),
    );
  }

  want(round: string, kind: "open" | "close", timestampUs: bigint, feeds: number[], deadlineMs: number) {
    const k = this.key(round, kind, timestampUs);
    const boundaryMs = Number(timestampUs / 1000n);
    if (this.inflight.has(k) || Date.now() < boundaryMs) return;
    const t = { startedMs: Date.now() - boundaryMs } as { startedMs: number; doneMs?: number };
    this.timing.set(k, t);
    const p = fetchSigned(this.chain, timestampUs, feeds, deadlineMs);
    p.then(() => {
      t.doneMs = Date.now() - boundaryMs;
      this.onReady(round);
    }).catch(() => this.inflight.delete(k));
    this.inflight.set(k, p);
  }

  /** The prefetched payload, if one was started (awaits it). */
  take(round: string, kind: "open" | "close", timestampUs: bigint): Promise<Signed> | null {
    return this.inflight.get(this.key(round, kind, timestampUs)) ?? null;
  }

  timingOf(round: string, kind: "open" | "close", timestampUs: bigint) {
    return this.timing.get(this.key(round, kind, timestampUs)) ?? null;
  }

  forget(round: string) {
    for (const m of [this.inflight, this.timing] as Map<string, unknown>[]) for (const k of m.keys()) if (k.startsWith(`${round}:`)) m.delete(k);
    for (const [k, t] of this.timers) if (k.startsWith(`${round}:`)) (clearTimeout(t), this.timers.delete(k));
  }
}

// Transaction sending with durable attempts (PRD §11.1, T20).
//
//   1. sign, then persist (signature, blockhash, lastValidBlockHeight) and
//      link it to the job BEFORE the network sees the transaction;
//   2. send;
//   3. later, a job holding a signature is never resent blindly: its status
//      is read first. Only a signature that failed, or whose blockhash
//      expired (block height > lastValidBlockHeight, so it can never land),
//      allows a new attempt, and only after chain state was re-read.
//   4. while a signature is still pending inside its blockhash window, the
//      identical signed bytes are re-broadcast (`rebroadcast`). Same
//      signature, so it executes at most once; this only recovers packets
//      the network dropped, which otherwise cost a full blockhash lifetime.
import { type Connection, type Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { Db } from "./db.ts";
import { redact } from "./redact.ts";

const bs58 = anchor.utils.bytes.bs58;

export type Layer = "base" | "er";
export type SigStatus = "pending" | "confirmed" | "failed" | "expired";

/** Minimal connection surface, so tests can fake the network. */
export type Net = Pick<
  Connection,
  "getLatestBlockhash" | "sendRawTransaction" | "getSignatureStatuses" | "getBlockHeight"
>;

export class SendError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Anchor error name, custom code or short message from a failed send. */
export function errorCode(e: unknown, names?: (code: number) => string | undefined): string {
  const err = e as { message?: string; logs?: string[]; transactionLogs?: string[] };
  const text = [err?.message ?? String(e), ...(err?.logs ?? err?.transactionLogs ?? [])].join("\n");
  const anchorName = text.match(/Error Code: (\w+)/)?.[1];
  if (anchorName) return anchorName;
  const hex = text.match(/custom program error: 0x([0-9a-f]+)/)?.[1];
  if (hex) return names?.(parseInt(hex, 16)) ?? `0x${hex}`;
  const custom = text.match(/"Custom":\s*(\d+)/)?.[1];
  if (custom) return names?.(Number(custom)) ?? `Custom(${custom})`;
  return redact(text).slice(0, 160);
}

/** Test/chaos hook: SIGKILL ourselves right after sending `action` once. */
function crashHook(action: string) {
  const target = process.env.WORKER_CRASH_AFTER_SEND;
  if (!target || target !== action) return;
  const marker = new URL(`../../../var/crash-${action}.done`, import.meta.url);
  if (existsSync(marker)) return;
  mkdirSync(new URL("./", marker), { recursive: true });
  writeFileSync(marker, new Date().toISOString());
  console.error(JSON.stringify({ chaos: "SIGKILL after send", action }));
  process.kill(process.pid, "SIGKILL");
}

/** A base blockhash younger than this is reused (it stays valid ~60 s). */
const BLOCKHASH_REUSE_MS = 5_000;

export class Sender {
  private bh: { blockhash: string; lastValidBlockHeight: number; at: number } | null = null;

  constructor(
    private db: Db,
    private net: Net,
    readonly layer: Layer,
    private names?: (code: number) => string | undefined,
  ) {}

  /**
   * Recent blockhash with its real lastValidBlockHeight. Base reuses one for
   * a few seconds (saves a round trip per send; validity is still tracked per
   * attempt). ER slots are ~10 ms, so ER always fetches fresh.
   */
  private async blockhash() {
    if (this.layer === "base" && this.bh && Date.now() - this.bh.at < BLOCKHASH_REUSE_MS) return this.bh;
    const b = await this.net.getLatestBlockhash("confirmed");
    this.bh = { ...b, at: Date.now() };
    return b;
  }

  async send(opts: {
    jobId: string | null;
    round: string | null;
    action: string;
    ixs: TransactionInstruction[];
    payer: Keypair;
    signers?: Keypair[];
    /** Base preflight bank (default: the connection's, confirmed). */
    preflightCommitment?: "processed" | "confirmed";
    /** ORB-ENG-004 §6.1 idempotency key: cluster:program:round:op:seat:official. */
    actionKey?: string;
  }, retried = false): Promise<string> {
    const { blockhash, lastValidBlockHeight } = await this.blockhash();
    const tx = new Transaction({ feePayer: opts.payer.publicKey, blockhash, lastValidBlockHeight }).add(...opts.ixs);
    tx.sign(opts.payer, ...(opts.signers ?? []));
    const signature = bs58.encode(tx.signature!);
    // (1) durable record before the network sees it
    const raw = tx.serialize();
    await this.db.query(
      `insert into tx_attempts (signature, job_id, round_pubkey, action, layer, blockhash, last_valid_height, status, raw_tx, action_key)
       values ($1,$2,$3,$4,$5,$6,$7,'sent',$8,$9)`,
      [signature, opts.jobId, opts.round, opts.action, this.layer, blockhash, lastValidBlockHeight, raw, opts.actionKey ?? null],
    );
    if (opts.jobId) await this.db.query("update jobs set tx_sig = $2, updated_at = now() where id = $1", [opts.jobId, signature]);
    // (2) send; preflight on base surfaces program errors without landing
    try {
      await this.net.sendRawTransaction(raw, {
        skipPreflight: this.layer === "er",
        maxRetries: 0,
        ...(opts.preflightCommitment ? { preflightCommitment: opts.preflightCommitment } : {}),
      });
    } catch (e) {
      const code = errorCode(e, this.names);
      await this.mark(signature, "failed", code);
      // Preflight on an RPC node that has not seen our blockhash yet rejects
      // before anything is forwarded: rebuild once on a fresh blockhash now
      // rather than after a recovery backoff (devnet lab round 68 missed t0).
      if (!retried && /Blockhash not found/i.test(String((e as Error)?.message ?? e))) {
        this.bh = null;
        await new Promise((r) => setTimeout(r, 400));
        const fresh = await this.blockhash();
        if (fresh.blockhash !== blockhash) return this.send(opts, true);
        // Same blockhash: the identical signed bytes are re-sent (no new signature).
        try {
          await this.net.sendRawTransaction(raw, { skipPreflight: this.layer === "er", maxRetries: 0, ...(opts.preflightCommitment ? { preflightCommitment: opts.preflightCommitment } : {}) });
          await this.db.query("update tx_attempts set status = 'sent', error_code = null, broadcasts = broadcasts + 1, updated_at = now() where signature = $1", [signature]);
          crashHook(opts.action);
          return signature;
        } catch (e2) {
          const code2 = errorCode(e2, this.names);
          await this.mark(signature, "failed", code2);
          throw new SendError(`${opts.action} rejected: ${code2}`, code2);
        }
      }
      throw new SendError(`${opts.action} rejected: ${code}`, code);
    }
    crashHook(opts.action);
    return signature;
  }

  /** Current status of a recorded signature (persisted). */
  async status(signature: string): Promise<SigStatus> {
    const row = (await this.db.query("select status, last_valid_height from tx_attempts where signature = $1", [signature]))
      .rows[0];
    if (!row) return "expired";
    if (row.status !== "sent") return row.status === "confirmed" ? "confirmed" : (row.status as SigStatus);
    const st = (await this.net.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
    if (st) {
      if (st.err) {
        await this.mark(signature, "failed", errorCode({ message: JSON.stringify(st.err) }, this.names), st.slot);
        return "failed";
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        await this.mark(signature, "confirmed", null, st.slot);
        return "confirmed";
      }
      return "pending";
    }
    const height = await this.net.getBlockHeight("confirmed");
    if (height > Number(row.last_valid_height)) {
      this.bh = null; // never build a retry on a blockhash from before an expiry
      await this.mark(signature, "expired", null);
      return "expired";
    }
    return "pending";
  }

  /**
   * Re-sends the exact signed bytes of a still-pending attempt whose
   * blockhash has not expired. Never builds or signs anything new. Returns
   * whether it was re-broadcast.
   */
  async rebroadcast(signature: string): Promise<boolean> {
    const row = (await this.db.query("select raw_tx, last_valid_height, status from tx_attempts where signature = $1", [signature])).rows[0];
    if (!row?.raw_tx || row.status !== "sent") return false;
    if ((await this.net.getBlockHeight("confirmed")) > Number(row.last_valid_height)) return false;
    try {
      await this.net.sendRawTransaction(row.raw_tx, { skipPreflight: true, maxRetries: 0 });
    } catch {
      return false; // e.g. already processed: status decides on the next check
    }
    await this.db.query("update tx_attempts set broadcasts = broadcasts + 1, updated_at = now() where signature = $1", [signature]);
    return true;
  }

  /** Waits for a signature to resolve (used for one-shot sends outside jobs). */
  async confirm(signature: string, timeoutMs = 60_000): Promise<SigStatus> {
    const start = Date.now();
    for (;;) {
      const s = await this.status(signature);
      if (s !== "pending" || Date.now() - start > timeoutMs) return s;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  private async mark(signature: string, status: SigStatus, code: string | null, slot?: number) {
    await this.db.query(
      "update tx_attempts set status = $2, error_code = coalesce($3, error_code), slot = coalesce($4, slot), updated_at = now() where signature = $1",
      [signature, status, code, slot ?? null],
    );
  }
}

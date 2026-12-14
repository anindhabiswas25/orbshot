// CLI plumbing: API client, environment checks, keys, base-layer send.
// Keys stay local: the API sees only public keys, a SIWS signature over its
// challenge text, and signed transactions on their way to the chain.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Connection, Keypair, PublicKey, type Transaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { errorName } from "@orbshot/sdk";
import { getRoundPda, PROGRAM_ID } from "@orbshot/sdk/client";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ API

export class Api {
  constructor(readonly base: string) {}

  async call<T = any>(method: "GET" | "POST", path: string, body?: unknown, token?: string): Promise<{ data: T; meta: any; page?: any }> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e: any) {
      throw new CliError("Unavailable", `API ${this.base} unreachable: ${e?.cause?.code ?? e?.message}`);
    }
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) {
      const err = json?.error ?? { code: `HTTP${res.status}`, message: res.statusText };
      throw new CliError(err.code, `${method} ${path}: ${err.code}: ${err.message}`);
    }
    return json;
  }

  /** SIWS: sign the issued challenge bytes locally, get a 15-minute token. */
  async login(k: Keypair): Promise<string> {
    const ch = await this.call("POST", "/v1/auth/challenge", { wallet: k.publicKey.toBase58() });
    const msg: string = ch.data.message;
    if (!msg.includes("This does not authorize any transaction or transfer.")) throw new CliError("BadChallenge", "unexpected challenge text");
    const sig = nacl.sign.detached(new TextEncoder().encode(msg), k.secretKey);
    const t = await this.call("POST", "/v1/auth/verify", {
      wallet: k.publicKey.toBase58(),
      message: msg,
      signature_base64: Buffer.from(sig).toString("base64"),
    });
    return t.data.access_token;
  }

  async logout(token: string) {
    await this.call("POST", "/v1/auth/logout", undefined, token).catch(() => {});
  }
}

// ------------------------------------------------------- environment

export interface Env {
  api: Api;
  cfg: any;
  base: Connection;
}

const require = createRequire(import.meta.url);
const IDL_SHA256 = createHash("sha256").update(readFileSync(require.resolve("@orbshot/sdk/idl/orbshot.json"))).digest("hex");

/**
 * Before signing anything: the API must describe devnet, the program and IDL
 * this CLI was built with, and the base RPC must be devnet too.
 */
export async function environment(apiUrl: string, rpcUrl: string): Promise<Env> {
  if (/mainnet/i.test(rpcUrl)) throw new CliError("WrongCluster", "refusing a mainnet RPC URL");
  const api = new Api(apiUrl.replace(/\/$/, ""));
  const cfg = (await api.call("GET", "/v1/config")).data;
  if (cfg.network !== "devnet" || cfg.genesis_hash !== DEVNET_GENESIS) throw new CliError("WrongCluster", `API reports ${cfg.network} ${cfg.genesis_hash}`);
  if (cfg.program_id !== PROGRAM_ID.toBase58()) throw new CliError("WrongProgram", `API program ${cfg.program_id}, CLI built for ${PROGRAM_ID.toBase58()}`);
  if (cfg.idl_sha256 !== IDL_SHA256) throw new CliError("WrongIdl", "API IDL differs from the CLI's IDL");
  const base = new Connection(rpcUrl, "confirmed");
  const g = await base.getGenesisHash();
  if (g !== DEVNET_GENESIS) throw new CliError("WrongCluster", `RPC genesis ${g} is not devnet`);
  return { api, cfg, base };
}

// --------------------------------------------------------------- keys

export function loadKeypair(path: string): Keypair {
  try {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  } catch {
    throw new CliError("BadKeypair", `cannot read a Solana keypair from ${path}`);
  }
}

/** A round reference: base58 round address, numeric round id, or "current". */
export async function resolveRound(api: Api, ref: string | undefined): Promise<string> {
  if (!ref || ref === "current") return (await api.call("GET", "/v1/rounds/current")).data.round;
  if (/^\d{1,20}$/.test(ref)) return getRoundPda(BigInt(ref)).toBase58();
  try {
    return new PublicKey(ref).toBase58();
  } catch {
    throw new CliError("BadRound", `not a round id or address: ${ref}`);
  }
}

// -------------------------------------------------------------- chain

/** Program error name from a transaction error, if it is an Orbshot error. */
export function programError(err: unknown): string | null {
  const text = typeof err === "string" ? err : JSON.stringify(err ?? null);
  const m = text.match(/\\?"Custom\\?":\s*(\d+)/);
  return m ? (errorName(Number(m[1])) ?? `Custom(${m[1]})`) : null;
}

export async function sendBase(base: Connection, tx: Transaction, lastValidBlockHeight: number): Promise<string> {
  const sig = await base.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "confirmed" }).catch((e: any) => {
    const name = programError(e?.transactionError ?? e?.message);
    throw new CliError(name ?? "SendFailed", name ? `program rejected: ${name}` : String(e?.message ?? e));
  });
  const res = await base.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight }, "confirmed");
  if (res.value.err) {
    const name = programError(res.value.err);
    throw new CliError(name ?? "TxFailed", `${sig} failed: ${name ?? JSON.stringify(res.value.err)}`);
  }
  return sig;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sol = (lamports: bigint | string) => {
  const v = BigInt(lamports);
  return `${v / 1_000_000_000n}.${(v % 1_000_000_000n).toString().padStart(9, "0")} SOL`;
};

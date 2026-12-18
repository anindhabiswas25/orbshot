// Orb lab tooling shared helpers (ORB-LAB-001 §C). DEVNET ONLY.
//
// Every entry point calls preflight() first: it resolves the lab profile the
// same way the services do (ORB_PROFILE=lab, ORB_NETWORK=devnet, devnet
// genesis, allowlisted harness program id, on-chain ELF sha256 == pin) and
// refuses anything else. Keys are isolated harness test keys under
// keys/harness/ (gitignored); only public keys are ever printed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { getAuthToken } from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import { programErrorName } from "@orbshot/sdk/v2";
import { connectionProbe, resolveLabProfile } from "@orbshot/sdk/v2/lab";

export const ROOT = resolve(import.meta.dirname, "../../..");
// ORB_LAB_TARGET=local drives the Track B local combined stack
// (scripts/local/local-combined.sh) with the same code: the production
// program on the local chain, local test keys, the PER emulator.
export const LOCAL = process.env.ORB_LAB_TARGET === "local";
const localDeployment = LOCAL ? JSON.parse(readFileSync(resolve(ROOT, "var/local/deployment.json"), "utf8")) : null;
export const PROGRAM = new PublicKey(LOCAL ? localDeployment.program_id : "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig");
export const RPC = LOCAL ? localDeployment.base_rpc : (process.env.SOLANA_RPC_URL ?? "");
if (!RPC || /mainnet/i.test(RPC)) throw new Error("SOLANA_RPC_URL must be a devnet RPC");
export const TEE = (LOCAL ? "http://127.0.0.1:7799" : (process.env.MAGIC_TEE_RPC_URL ?? "https://devnet-tee.magicblock.app")).replace(/\/$/, "");
export const API = (process.env.ORB_LAB_API ?? (LOCAL ? "http://127.0.0.1:8091" : "http://127.0.0.1:8090")).replace(/\/$/, "");
/** Service control script of the target stack. */
export const STACK = resolve(ROOT, LOCAL ? "scripts/local/local-combined.sh" : "scripts/lab/lab-local.sh");
export const conn = new Connection(RPC, "confirmed");

export const now = () => performance.timeOrigin + performance.now();
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function preflight() {
  if (LOCAL) {
    // Bound to the running local chain: same genesis and program as the launcher wrote, program executable.
    const genesis = await conn.getGenesisHash();
    if (genesis !== localDeployment.genesis) throw new Error(`local genesis ${genesis} is not the launched chain ${localDeployment.genesis}`);
    if (!(await conn.getAccountInfo(PROGRAM))?.executable) throw new Error("orbshot-core not deployed on the local chain");
    return { genesis, program: PROGRAM.toBase58(), deployment: "local-combined", elf_sha256: localDeployment.elf_sha256 as string, controlled_inputs: localDeployment.controlled_inputs as string[] };
  }
  const env = { ...process.env, ORB_PROFILE: "lab", ORB_NETWORK: "devnet" };
  const p = await resolveLabProfile(env, connectionProbe(conn), PROGRAM.toBase58());
  return { genesis: p.genesis, program: p.programId, deployment: p.deployment.name, elf_sha256: p.deployment.elfSha256 };
}

export function harnessKey(name: string): Keypair {
  const file = LOCAL ? resolve(ROOT, `keys/local/${name}.json`) : name === "keeper" ? resolve(ROOT, "keys/keeper-keypair.json") : resolve(ROOT, `keys/harness/${name}.json`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
}

// ------------------------------------------------------------------ API

export class ApiError extends Error {
  constructor(readonly code: string, readonly status: number, msg: string) {
    super(msg);
  }
}

export class Api {
  token: string | null = null;
  constructor(readonly base = API) {}

  private key: Keypair | null = null;
  relogins = 0;

  async call<T = any>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, idem?: string): Promise<T> {
    try {
      return await this.once<T>(method, path, body, idem);
    } catch (e) {
      // Access tokens live 15 min: a long run signs in again (one more SIWS
      // signature, counted) and retries the same request once.
      if (e instanceof ApiError && e.status === 401 && this.key && !path.startsWith("/v1/auth/")) {
        await this.login(this.key);
        this.relogins++;
        return this.once<T>(method, path, body, idem);
      }
      throw e;
    }
  }

  private async once<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, idem?: string): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(idem ? { "idempotency-key": idem } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) {
      const e = json?.error ?? { code: `HTTP${res.status}`, message: res.statusText };
      throw new ApiError(e.code, res.status, `${method} ${path}: ${e.code}: ${e.message}`);
    }
    return json.data as T;
  }

  /** SIWS login: one authentication signature (counted separately from transaction prompts). */
  async login(k: Keypair) {
    const ch = await this.call("POST", "/v1/auth/challenge", { wallet: k.publicKey.toBase58() });
    const msg: string = ch.message;
    if (!msg.includes("This does not authorize any transaction or transfer.")) throw new Error("unexpected challenge text");
    const sig = nacl.sign.detached(new TextEncoder().encode(msg), k.secretKey);
    const t = await this.call("POST", "/v1/auth/verify", { wallet: k.publicKey.toBase58(), message: msg, signature_base64: Buffer.from(sig).toString("base64") });
    this.token = t.access_token;
    this.key = k;
  }
}

// ------------------------------------------------------------------ chain

export class TxError extends Error {
  constructor(readonly code: string, readonly sig: string | null, msg: string) {
    super(msg);
  }
}
export function errName(err: unknown): string {
  const ie = (err as { InstructionError?: [number, unknown] })?.InstructionError;
  const c = (ie?.[1] as { Custom?: number })?.Custom;
  if (c !== undefined) return programErrorName(c) ?? `Custom(${c})`;
  return JSON.stringify(err);
}

export async function sendBase(ixs: TransactionInstruction[], signers: Keypair[]) {
  const t = now();
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  const r = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (r.value.err) throw new TxError(errName(r.value.err), sig, `${errName(r.value.err)} (${sig})`);
  return { sig, ms: now() - t };
}

// ------------------------------------------------------------------ PER (TEE)

const tokens = new Map<string, string>();
export async function teeToken(k: Keypair): Promise<string> {
  const hit = tokens.get(k.publicKey.toBase58());
  if (hit) return hit;
  for (let a = 0; ; a++) {
    try {
      const { token } = await getAuthToken(TEE, k.publicKey, (m: Uint8Array) => Promise.resolve(nacl.sign.detached(m, k.secretKey)));
      tokens.set(k.publicKey.toBase58(), token);
      return token;
    } catch (e) {
      if (a >= 3) throw e;
      await sleep(800 * (a + 1));
    }
  }
}
export async function teeConn(k: Keypair | null): Promise<Connection> {
  return new Connection(k ? `${TEE}?token=${await teeToken(k)}` : TEE, "confirmed");
}

/** PER send: cached blockhash, send, poll status every 20 ms. ms = send -> confirmed on the PER. */
const bh = new WeakMap<Connection, { hash: string; at: number }>();
export async function sendPer(c: Connection, ixs: TransactionInstruction[], signers: Keypair[]) {
  let h = bh.get(c);
  // PER blockhashes are valid ~9 s (20 blocks/s): refresh after 2 s, never reuse one that timed out.
  if (!h || now() - h.at > 2_000) {
    h = { hash: (await c.getLatestBlockhash("confirmed")).blockhash, at: now() };
    bh.set(c, h);
  }
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, recentBlockhash: h.hash }).add(...ixs);
  tx.sign(...signers);
  const t = now();
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const sent = now();
  for (;;) {
    const st = (await c.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new TxError(errName(st.err), sig, `${errName(st.err)} (${sig})`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return { sig, ms: now() - t, sendMs: sent - t, t };
    if (now() - t > 10_000) {
      bh.delete(c);
      throw new TxError("Timeout", sig, `not confirmed (${sig})`);
    }
    await sleep(20);
  }
}

export const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! * 10) / 10;
};
export const stats = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: xs.length ? Math.round(Math.max(...xs)) : null });

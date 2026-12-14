// Shared helpers for Phase 0 spike runners. Devnet only.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Program, Wallet, type Idl } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

const here = dirname(fileURLToPath(import.meta.url));

export const BASE_RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
export const TEE_RPC = process.env.MAGIC_TEE_RPC_URL ?? "https://devnet-tee.magicblock.app";
export const TEE_VALIDATOR = new PublicKey("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export const idl = JSON.parse(
  readFileSync(join(here, "../target/idl/orbshot_spike.json"), "utf8"),
) as Idl;
export const PROGRAM_ID = new PublicKey((idl as { address: string }).address);

export function loadKeypair(path = process.env.WALLET ?? join(homedir(), ".config/solana/id.json")): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

/** Refuse to run anywhere but devnet (PRD F14). */
export async function assertDevnet(conn: Connection): Promise<void> {
  const genesis = await conn.getGenesisHash();
  if (genesis !== DEVNET_GENESIS) throw new Error(`not devnet: genesis ${genesis}`);
}

export function programFor(conn: Connection, signer: Keypair): Program {
  const provider = new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" });
  return new Program(idl, provider);
}

export function pda(seeds: (Buffer | Uint8Array)[]): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
}

/** Append-only evidence log: docs/phase0/results/<spike>.json */
export function record(spike: string, entry: Record<string, unknown>): void {
  const dir = join(here, "../../docs/phase0/results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${spike}.json`);
  let all: unknown[] = [];
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* first run */
  }
  all.push({ at: new Date().toISOString(), ...entry });
  writeFileSync(file, JSON.stringify(all, null, 2) + "\n");
  console.log(`[${spike}]`, JSON.stringify(entry));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Extract the custom error name/code from an Anchor/RPC failure for evidence. */
export function errorSummary(e: unknown): string {
  const s = String((e as { message?: string })?.message ?? e);
  const m = s.match(/Error Code: (\w+)/) ?? s.match(/custom program error: (0x[0-9a-f]+)/i);
  return m ? m[1] : s.slice(0, 200);
}

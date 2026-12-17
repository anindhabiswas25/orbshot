// Shared constants and cheatcode helpers for the local combined stack (LAB-ONLY).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { EXT } from "@orbshot/sdk/v2";

export const ROOT = resolve(import.meta.dirname, "../../..");
export const VAR = join(ROOT, "var/local");
export const KEYS = join(ROOT, "keys/local");
export const BASE_RPC = "http://127.0.0.1:8899";
export const ER_RPC = "http://127.0.0.1:8999";
export const ORE_PIN_SLOT = 477_546_227n; // mainnet ORE ProgramData slot (ore-compatibility.md)
export const MAGIC_STUB = join(ROOT, "programs/orbshot-core/tests/fixtures/magic-stub/target/deploy/magic_stub.so");
export const CORE_SO = join(ROOT, "target/deploy/orbshot_core_program.so");
export const CORE_KEYPAIR = join(ROOT, "target/deploy/orbshot_core-keypair.json");
const LOADER = EXT.loader;

export const KEY_NAMES = ["admin", "keeper", "admission", "rescue", "crank", "pyth-signer", "observer", ...Array.from({ length: 21 }, (_, i) => `player${i}`)] as const;

export function keyPath(name: string) {
  return join(KEYS, `${name}.json`);
}
export function loadKey(name: string): Keypair {
  const p = keyPath(name);
  if (!existsSync(p)) {
    mkdirSync(KEYS, { recursive: true, mode: 0o700 });
    writeFileSync(p, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

export async function rpc(url: string, method: string, params: unknown[]) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

export async function setAccount(url: string, key: PublicKey, a: { lamports: number | bigint; data: Uint8Array; owner: PublicKey; executable?: boolean }) {
  await rpc(url, "surfnet_setAccount", [key.toBase58(), { lamports: Number(a.lamports), data: Buffer.from(a.data).toString("hex"), owner: a.owner.toBase58(), executable: !!a.executable }]);
}

/** Install an upgradeable program from an ELF (Program + ProgramData, no upgrade authority). */
export async function installProgram(url: string, id: PublicKey, elfPath: string, slot = 1n) {
  const elf = readFileSync(elfPath);
  const [pd] = PublicKey.findProgramAddressSync([id.toBuffer()], LOADER);
  const pdd = Buffer.alloc(45 + elf.length);
  pdd.writeUInt32LE(3, 0);
  pdd.writeBigUInt64LE(slot, 4);
  elf.copy(pdd, 45);
  const prog = Buffer.alloc(36);
  prog.writeUInt32LE(2, 0);
  pd.toBuffer().copy(prog, 4);
  await setAccount(url, pd, { lamports: 10 * LAMPORTS_PER_SOL, data: pdd, owner: LOADER });
  await setAccount(url, id, { lamports: LAMPORTS_PER_SOL, data: prog, owner: LOADER, executable: true });
}


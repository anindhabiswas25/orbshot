// Canonical PDA derivation (PRD §8.1). Seeds mirror
// programs/orbshot/src/seeds.rs; numeric seeds are little-endian.

import { getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";

export const ORBSHOT_PROGRAM_ID = "7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh" as Address;

export const SEEDS = {
  config: "config",
  rules: "rules",
  round: "round",
  vault: "vault",
  entry: "entry",
  shot: "shot",
  control: "control",
  evidence: "evidence",
} as const;

const enc = new TextEncoder();
const addr = getAddressEncoder();

function le(value: bigint | number, size: number): Uint8Array {
  let v = BigInt(value);
  if (v < 0n || v >= 1n << BigInt(size * 8)) throw new RangeError(`seed ${value} out of range`);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export type Pda = readonly [Address, number];

const derive = (seeds: Uint8Array[], programAddress: Address) =>
  getProgramDerivedAddress({ programAddress, seeds });

export const configPda = (p = ORBSHOT_PROGRAM_ID) => derive([enc.encode(SEEDS.config)], p);

export const rulesPda = (version: number, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.rules), le(version, 4)], p);

export const roundPda = (roundId: bigint, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.round), le(roundId, 8)], p);

export const vaultPda = (round: Address, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.vault), addr.encode(round) as Uint8Array], p);

export const entryPda = (round: Address, wallet: Address, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.entry), addr.encode(round) as Uint8Array, addr.encode(wallet) as Uint8Array], p);

export const shotPda = (round: Address, wallet: Address, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.shot), addr.encode(round) as Uint8Array, addr.encode(wallet) as Uint8Array], p);

export const controlPda = (round: Address, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.control), addr.encode(round) as Uint8Array], p);

export const evidencePda = (round: Address, kind: number, p = ORBSHOT_PROGRAM_ID) =>
  derive([enc.encode(SEEDS.evidence), addr.encode(round) as Uint8Array, le(kind, 1)], p);

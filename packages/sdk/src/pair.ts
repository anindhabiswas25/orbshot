// VRF seed binding and pair selection (PRD §6). Mirrors
// programs/orbshot/src/pair.rs; pinned by the `pair` vectors.

import { sha256 } from "@noble/hashes/sha2.js";

const enc = new TextEncoder();
export const PAIR_DOMAIN = enc.encode("orbshot:pair:v1");
export const VRF_SEED_DOMAIN = enc.encode("orbshot:vrf:v1");
export const PAIR_MAX_ATTEMPTS = 32;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** VRF `caller_seed`: SHA-256("orbshot:vrf:v1" || round || rulesHash). */
export function vrfCallerSeed(round: Uint8Array, rulesHash: Uint8Array): Uint8Array {
  return sha256(concat(VRF_SEED_DOMAIN, round, rulesHash));
}

/**
 * Recompute the round's pair from the VRF output. `assetIds` sorted ascending.
 * Returns [x, y] (lower ID on X), or null if all 32 draws were rejected.
 */
export function selectPair(round: Uint8Array, randomness: Uint8Array, assetIds: readonly number[]): [number, number] | null {
  const n = BigInt(assetIds.length);
  if (n < 2n) return null;
  const m = (n * (n - 1n)) / 2n;
  const limit = ((1n << 64n) / m) * m;
  for (let counter = 0; counter < PAIR_MAX_ATTEMPTS; counter++) {
    const c = new Uint8Array(4);
    new DataView(c.buffer).setUint32(0, counter, true);
    const h = sha256(concat(PAIR_DOMAIN, round, randomness, c));
    const word = new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
    if (word >= limit) continue;
    let idx = word % m;
    for (let i = 0n; i < n; i++) {
      const row = n - 1n - i;
      if (idx < row) return [assetIds[Number(i)]!, assetIds[Number(i + 1n + idx)]!];
      idx -= row;
    }
  }
  return null;
}

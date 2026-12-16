// Little-endian codecs and hashing for the v2 wire formats. Money and IDs
// are bigint end to end (never JS Number).

import { sha256 } from "@noble/hashes/sha2.js";

export const U64_MAX = (1n << 64n) - 1n;

export function le(value: bigint | number, size: number, signed = false): Uint8Array {
  let v = BigInt(value);
  const bits = BigInt(size * 8);
  if (signed) {
    const min = -(1n << (bits - 1n));
    const max = (1n << (bits - 1n)) - 1n;
    if (v < min || v > max) throw new RangeError(`${value} out of i${bits} range`);
    if (v < 0n) v += 1n << bits;
  } else if (v < 0n || v >= 1n << bits) {
    throw new RangeError(`${value} out of u${bits} range`);
  }
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function readLe(b: Uint8Array, o: number, size: number, signed = false): bigint {
  if (o + size > b.length) throw new RangeError("read past end");
  let v = 0n;
  for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]!);
  if (signed && v >= 1n << BigInt(size * 8 - 1)) v -= 1n << BigInt(size * 8);
  return v;
}

export const u8 = (v: number) => le(v, 1);
export const u16 = (v: number) => le(v, 2);
export const u32 = (v: number) => le(v, 4);
export const u64 = (v: bigint | number) => le(v, 8);
export const i64 = (v: bigint | number) => le(v, 8, true);

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const utf8 = (s: string) => new TextEncoder().encode(s);
export const hashv = (...parts: Uint8Array[]) => sha256(concat(...parts));

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export function fromHex(h: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/i.test(h)) throw new RangeError("invalid hex");
  return new Uint8Array(Buffer.from(h, "hex"));
}
export function bytes32(b: Uint8Array, what = "value"): Uint8Array {
  if (b.length !== 32) throw new RangeError(`${what} must be 32 bytes`);
  return b;
}

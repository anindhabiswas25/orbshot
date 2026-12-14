// Canonical RulesConfig Borsh encoding and config hash. Field order mirrors
// programs/orbshot/src/rules.rs exactly:
//   config_hash = SHA-256("orbshot:config:v1" || borsh(RulesConfig))

import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressEncoder, type Address } from "@solana/kit";

export const CONFIG_DOMAIN = "orbshot:config:v1";
export const CHANNEL_FIXED_RATE_200MS = 1;

export interface AssetProfile {
  assetId: number; // u16, Orbshot's own ID (not the Lazer ID)
  ticker: string; // ASCII, max 8 bytes
  lazerFeedId: number; // u32
  exponent: number; // i8
  cellStepPpb: bigint; // u64
  erFeed: Address;
  erFeedOwner: Address;
  profileVersion: number; // u16
}

export interface RulesConfig {
  version: number; // u32
  programVersion: number; // u32
  entryLamports: bigint; // u64
  minPlayers: number; // u8
  maxPlayers: number; // u8
  lobbyTimeoutS: number; // u32
  prepTimeoutS: number;
  startLeadS: number;
  predictionS: number;
  suspenseS: number;
  settlementWindowS: number;
  gridCols: number; // u8
  gridRows: number;
  maxShots: number;
  feeBps: number; // u16
  channel: number; // u8
  maxStalenessUs: bigint; // u64
  maxConfBps: number; // u16
  maxPriceMantissa: bigint; // u64
  maxAbsReturnPpb: bigint; // u64
  assets: AssetProfile[]; // sorted ascending by assetId
}

class Writer {
  private bytes: number[] = [];
  private int(value: bigint | number, size: number, signed = false) {
    let v = BigInt(value);
    const bits = BigInt(size * 8);
    const min = signed ? -(1n << (bits - 1n)) : 0n;
    const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
    if (v < min || v > max) throw new RangeError(`${value} out of range for ${signed ? "i" : "u"}${size * 8}`);
    if (v < 0n) v += 1n << bits;
    for (let i = 0; i < size; i++) {
      this.bytes.push(Number(v & 0xffn));
      v >>= 8n;
    }
  }
  u8 = (v: number) => this.int(v, 1);
  i8 = (v: number) => this.int(v, 1, true);
  u16 = (v: number) => this.int(v, 2);
  u32 = (v: number) => this.int(v, 4);
  u64 = (v: bigint) => this.int(v, 8);
  raw(b: ArrayLike<number>) {
    for (let i = 0; i < b.length; i++) this.bytes.push(b[i]!);
  }
  done = () => Uint8Array.from(this.bytes);
}

export function encodeTicker(ticker: string): Uint8Array {
  const raw = new TextEncoder().encode(ticker);
  if (raw.length === 0 || raw.length > 8 || [...ticker].some((c) => c.charCodeAt(0) > 0x7f)) {
    throw new RangeError(`ticker must be 1-8 ASCII chars: ${ticker}`);
  }
  const out = new Uint8Array(8);
  out.set(raw);
  return out;
}

export function encodeRules(r: RulesConfig): Uint8Array {
  const w = new Writer();
  const addr = getAddressEncoder();
  w.u32(r.version);
  w.u32(r.programVersion);
  w.u64(r.entryLamports);
  w.u8(r.minPlayers);
  w.u8(r.maxPlayers);
  for (const v of [r.lobbyTimeoutS, r.prepTimeoutS, r.startLeadS, r.predictionS, r.suspenseS, r.settlementWindowS]) {
    w.u32(v);
  }
  w.u8(r.gridCols);
  w.u8(r.gridRows);
  w.u8(r.maxShots);
  w.u16(r.feeBps);
  w.u8(r.channel);
  w.u64(r.maxStalenessUs);
  w.u16(r.maxConfBps);
  w.u64(r.maxPriceMantissa);
  w.u64(r.maxAbsReturnPpb);
  w.u32(r.assets.length);
  for (const a of r.assets) {
    w.u16(a.assetId);
    w.raw(encodeTicker(a.ticker));
    w.u32(a.lazerFeedId);
    w.i8(a.exponent);
    w.u64(a.cellStepPpb);
    w.raw(addr.encode(a.erFeed));
    w.raw(addr.encode(a.erFeedOwner));
    w.u16(a.profileVersion);
  }
  return w.done();
}

export function configHash(r: RulesConfig): Uint8Array {
  const domain = new TextEncoder().encode(CONFIG_DOMAIN);
  const body = encodeRules(r);
  const msg = new Uint8Array(domain.length + body.length);
  msg.set(domain);
  msg.set(body, domain.length);
  return sha256(msg);
}

// MagicBlock ER price feed accounts (display only, never settlement).
//
// Layout observed on devnet (owner PriCems5…, 134 bytes, PriceUpdateV2-like):
//   0   discriminator  [u8; 8] = ea a1 0e 24 ac ef 0f e8
//   8   write_authority [u8; 32]
//   40  verification_level u8
//   41  feed_id [u8; 32]   (the account's own address)
//   73  price i64           <- the only value the gateway trusts
//   81  conf u64            (0 on devnet)
//   89  exponent i32        (always +8 on devnet: IGNORE, use the rules registry)
//   93  publish_time i64    seconds; NOT maintained on devnet (lagged the
//                           wall clock by ~68 min and did not change across
//                           108 updates), so it is never a source timestamp
//   101 prev_publish_time i64
//   109 ema_price i64, 117 ema_conf u64
//   125 posted_slot u64     ER slot of the write; strictly increasing per update
// Always pin the account address and owner: anyone can create a feed account.

import { coordinate } from "./math.ts";

export const ER_FEED_DISCRIMINATOR = Uint8Array.from([0xea, 0xa1, 0x0e, 0x24, 0xac, 0xef, 0x0f, 0xe8]);
export const ER_FEED_LEN = 134;

export interface ErFeedUpdate {
  /** Embedded feed id; on devnet it equals the account's own address. */
  feedId: Uint8Array;
  price: bigint;
  publishTimeS: bigint;
  postedSlot: bigint;
}

export function decodeErFeed(data: Uint8Array): ErFeedUpdate {
  if (data.length !== ER_FEED_LEN) throw new Error(`ER feed: expected ${ER_FEED_LEN} bytes, got ${data.length}`);
  for (let i = 0; i < 8; i++) if (data[i] !== ER_FEED_DISCRIMINATOR[i]) throw new Error("ER feed: bad discriminator");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { feedId: data.slice(41, 73), price: v.getBigInt64(73, true), publishTimeS: v.getBigInt64(93, true), postedSlot: v.getBigUint64(125, true) };
}

/** One axis of the live orb (PRD §5.2): latest accepted update plus derived coordinate. */
export interface AxisState {
  assetId: number;
  price: bigint;
  publishTimeS: bigint;
  postedSlot: bigint;
  receivedMs: number;
}

export type MarketQuality = "LIVE" | "DEGRADED" | "STALE" | "UNAVAILABLE";

export interface QualityLimits {
  /** An axis with no update for longer than this is stale. */
  maxAgeMs: number;
  /** Max receipt skew between the two axes for LIVE. */
  maxSkewMs: number;
}

export const DEFAULT_QUALITY: QualityLimits = { maxAgeMs: 1_000, maxSkewMs: 500 };

/**
 * Accept `next` for an axis only if it is newer (strictly greater ER slot) and
 * has a positive price. Duplicates and out-of-order updates are dropped.
 */
export function acceptUpdate(prev: AxisState | null, next: Pick<ErFeedUpdate, "price" | "postedSlot">): boolean {
  if (next.price <= 0n) return false;
  return prev === null || next.postedSlot > prev.postedSlot;
}

export function quality(x: AxisState | null, y: AxisState | null, nowMs: number, lim: QualityLimits = DEFAULT_QUALITY): MarketQuality {
  if (!x || !y) return "UNAVAILABLE";
  const ax = nowMs - x.receivedMs;
  const ay = nowMs - y.receivedMs;
  if (ax > lim.maxAgeMs || ay > lim.maxAgeMs) return "STALE";
  if (Math.abs(x.receivedMs - y.receivedMs) > lim.maxSkewMs) return "DEGRADED";
  return "LIVE";
}

/** Live coordinate against a baseline, or null if the move is outside the v1 domain. */
export function liveCoordinate(open: bigint, live: bigint, stepPpb: bigint): bigint | null {
  try {
    return coordinate(open, live, stepPpb);
  } catch {
    return null;
  }
}

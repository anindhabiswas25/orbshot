// Live market data (display only, never settlement). ORB-ENG-002 §6.2.
//
// Two real sources, never mixed within one tick:
//
// 1. Pyth Pro stream (`pyth_pro`): the same Lazer feed IDs and the same
//    `fixed_rate@200ms` channel the settlement snapshots use, with a real
//    per-feed `feedUpdateTimestamp`. Fresh and in step, it is LIVE.
// 2. MagicBlock ER price accounts (`magicblock_er`): real updates, but no
//    maintained source timestamp (see below), so at best INDICATIVE.
//
// ER account layout observed on devnet (owner PriCems5…, 134 bytes):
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
//
// Source time and receipt time are different things. A missing source
// timestamp stays null; it is never replaced by the receipt time.

import { coordinate, R } from "./math.ts";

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

// ------------------------------------------------------------ Pyth stream

/** The live channel: identical to the settlement snapshots' channel. */
export const PYTH_STREAM_CHANNEL = "fixed_rate@200ms";

export interface PythStreamFeed {
  lazerFeedId: number;
  price: bigint;
  exponent: number;
  /** Per-feed source update time, µs. */
  sourceTimestampUs: bigint;
}

/**
 * Feeds from one Pyth Pro `streamUpdated` JSON message (parsed form). A feed
 * missing any of price, exponent or feedUpdateTimestamp is left out, never
 * filled in. Other message types return [].
 */
export function parsePythStreamUpdate(msg: unknown): PythStreamFeed[] {
  const m = msg as { type?: string; parsed?: { priceFeeds?: unknown[] } };
  if (m?.type !== "streamUpdated" || !Array.isArray(m.parsed?.priceFeeds)) return [];
  const out: PythStreamFeed[] = [];
  for (const f of m.parsed.priceFeeds as Record<string, unknown>[]) {
    const id = f.priceFeedId, price = f.price, exp = f.exponent, ts = f.feedUpdateTimestamp;
    if (typeof id !== "number" || typeof exp !== "number") continue;
    if (typeof price !== "string" && typeof price !== "number") continue;
    if (typeof ts !== "string" && typeof ts !== "number") continue;
    try {
      out.push({ lazerFeedId: id, price: BigInt(price), exponent: exp, sourceTimestampUs: BigInt(ts) });
    } catch {
      /* malformed number: dropped */
    }
  }
  return out;
}

// ---------------------------------------------------------------- quality

export type FeedSource = "pyth_pro" | "magicblock_er";

/** ORB-ENG-002 §6.2. Independent of round phase, admission and claims. */
export type MarketQuality =
  | "BASELINE_PENDING"
  | "LIVE"
  | "INDICATIVE"
  | "STALE"
  | "VERIFYING_RESULT"
  | "VERIFIED_CLOSE"
  | "UNAVAILABLE";

/** The part of the quality that depends on the feeds alone. */
export type FeedQuality = "LIVE" | "INDICATIVE" | "STALE" | "UNAVAILABLE";

export type QualityReason =
  | "axis_missing"
  | "receipt_stale"
  | "source_stale"
  | "no_source_timestamp"
  | "clock_skew"
  | "pair_skew"
  | "mixed_sources";

/** One axis of the live orb: latest accepted update. */
export interface AxisState {
  assetId: number;
  price: bigint;
  source: FeedSource;
  /** Source update time (µs), or null when the source does not provide one. */
  sourceTimestampUs: bigint | null;
  /** ER slot of the write (ER source only). */
  postedSlot: bigint | null;
  receivedMs: number;
}

export interface QualityLimits {
  /** No update received for longer than this: stale. */
  maxAgeMs: number;
  /** Source age above this: stale (LIVE needs a known, fresh source age). */
  maxSourceAgeMs: number;
  /** Max |source time difference| between the two axes for LIVE. */
  maxSkewMs: number;
  /** Source time ahead of our clock by more than this is invalid. */
  clockToleranceMs: number;
}

export const DEFAULT_QUALITY: QualityLimits = { maxAgeMs: 1_000, maxSourceAgeMs: 1_000, maxSkewMs: 1_000, clockToleranceMs: 250 };

export interface FeedAssessment {
  quality: FeedQuality;
  reasons: QualityReason[];
  /** now - source time per axis, or null when unknown. */
  sourceAgeMs: [number | null, number | null];
  /** |source time x - source time y|, or null when either is unknown. */
  pairSkewMs: number | null;
}

export const sourceAgeMs = (a: AxisState, nowMs: number): number | null =>
  a.sourceTimestampUs === null ? null : Math.round(nowMs - Number(a.sourceTimestampUs) / 1000);

/** Quality of a pair of axes from one source, at `nowMs` (synced wall clock). */
export function assessFeeds(x: AxisState | null, y: AxisState | null, nowMs: number, lim: QualityLimits = DEFAULT_QUALITY): FeedAssessment {
  if (!x || !y) return { quality: "UNAVAILABLE", reasons: ["axis_missing"], sourceAgeMs: [null, null], pairSkewMs: null };
  const ages: [number | null, number | null] = [sourceAgeMs(x, nowMs), sourceAgeMs(y, nowMs)];
  const skew =
    x.sourceTimestampUs !== null && y.sourceTimestampUs !== null
      ? Math.abs(Number(x.sourceTimestampUs - y.sourceTimestampUs)) / 1000
      : null;
  const reasons: QualityReason[] = [];
  if (nowMs - x.receivedMs > lim.maxAgeMs || nowMs - y.receivedMs > lim.maxAgeMs) reasons.push("receipt_stale");
  if (ages.some((a) => a !== null && a > lim.maxSourceAgeMs)) reasons.push("source_stale");
  if (reasons.length) return { quality: "STALE", reasons, sourceAgeMs: ages, pairSkewMs: skew };
  if (x.source !== y.source) reasons.push("mixed_sources");
  if (ages.some((a) => a === null)) reasons.push("no_source_timestamp");
  if (ages.some((a) => a !== null && a < -lim.clockToleranceMs)) reasons.push("clock_skew");
  if (skew !== null && skew > lim.maxSkewMs) reasons.push("pair_skew");
  return { quality: reasons.length ? "INDICATIVE" : "LIVE", reasons, sourceAgeMs: ages, pairSkewMs: skew };
}

const RANK: Record<FeedQuality, number> = { LIVE: 3, INDICATIVE: 2, STALE: 1, UNAVAILABLE: 0 };
export const betterFeed = (a: FeedQuality, b: FeedQuality) => RANK[a] >= RANK[b];

/**
 * Accept `next` for an axis only if it is strictly newer than `prev` from the
 * same source (source time for Pyth, ER slot for MagicBlock) and has a
 * positive price. Duplicates and out-of-order updates are dropped.
 */
export function acceptUpdate(
  prev: Pick<AxisState, "sourceTimestampUs" | "postedSlot"> | null,
  next: { price: bigint; sourceTimestampUs?: bigint | null; postedSlot?: bigint | null },
): boolean {
  if (next.price <= 0n) return false;
  if (prev === null) return true;
  if (next.sourceTimestampUs != null && prev.sourceTimestampUs !== null) return next.sourceTimestampUs > prev.sourceTimestampUs;
  if (next.postedSlot != null && prev.postedSlot !== null) return next.postedSlot > prev.postedSlot;
  return false;
}

/** Live coordinate (micro-cells) against a baseline, or null if outside the v1 domain. */
export function liveCoordinate(open: bigint, live: bigint, stepPpb: bigint): bigint | null {
  try {
    return coordinate(open, live, stepPpb);
  } catch {
    return null;
  }
}

/** return_ppb = trunc((price - open) * 1e9 / open), the settlement's definition. */
export function returnPpb(open: bigint, price: bigint): bigint | null {
  if (open <= 0n || price <= 0n) return null;
  return ((price - open) * R) / open;
}

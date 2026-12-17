// Live market path for orbshot-core (ORB-LAB-001 §B). Pure and isomorphic
// (Node and browser): no RPC, no timers. Display only — settlement uses the
// signed boundary snapshots on chain and never these values.
//
//   - coordinateMicro / returnPpbOf: the settlement's integer arithmetic,
//     truncation toward zero, no clipping.
//   - parsePythPayload / checkBoundaryPayload: TS mirror of
//     programs/orbshot-core/src/cpi/pyth.rs `parse` and ix/oracle.rs
//     `check_payload`, used to verify a signed t0 payload before the chain
//     accepts it (a PROVISIONAL baseline, never counted as chain-confirmed).
//   - MarketTickV2: the frozen wire format (packages/contracts
//     schemas/v2.schema.json#/$defs/MarketTick), validateMarketTick, and the
//     client reducer MarketFeed (epoch / sequence / reconnect rules).

import type { RulesV2 } from "./rules.ts";

export const MARKET_TICK_SCHEMA = "orbshot.market.v2" as const;
export const MARKET_TICK_VERSION = 1 as const;

const R = 1_000_000_000n; // parts per billion
const U = 1_000_000n; // micro-cells per cell
/** Center cell of the 9x9 grid (row-major, 0-based): coordinate (0, 0). */
export const CENTER_CELL = 40;

/**
 * Axis coordinate in micro-cells:
 * (price - open) * 10^9 * 10^6 / (open * step_ppb), BigInt division
 * (truncates toward zero, like the program's i128). No clipping. Null only
 * when the inputs are outside the settlement's domain (non-positive).
 */
export function coordinateMicro(open: bigint, price: bigint, stepPpb: bigint): bigint | null {
  if (open <= 0n || price <= 0n || stepPpb <= 0n) return null;
  return ((price - open) * R * U) / (open * stepPpb);
}

/** return_ppb = trunc((price - open) * 10^9 / open). */
export function returnPpbOf(open: bigint, price: bigint): bigint | null {
  if (open <= 0n || price <= 0n) return null;
  return ((price - open) * R) / open;
}

// ------------------------------------------------------------ Pyth payload

export const PYTH_PAYLOAD_MAGIC = 2_479_346_549;
export const PYTH_CHANNEL_FIXED_RATE_200 = 3;
const PROP = { price: 0, exponent: 4, confidence: 5, feedUpdateTs: 12 } as const;

export interface PythFeedValue {
  feedId: number;
  price: bigint;
  exponent: number;
  confidence: bigint;
  updatedUs: bigint;
}
export interface PythPayload {
  timestampUs: bigint;
  channel: number;
  feeds: [PythFeedValue, PythFeedValue];
}

export class PayloadError extends Error {
  constructor(readonly code: "InvalidOracleProof" | "WrongFeed" | "StalePrice" | "WrongTimestamp" | "InvalidPrice" | "BadConfidence" | "InvalidRules") {
    super(code);
  }
}

/** Fail-closed parse of a signed Pyth Pro payload (exactly 2 feeds, the 4 settlement properties once each). */
export function parsePythPayload(p: Uint8Array): PythPayload {
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  let o = 0;
  const need = (n: number) => {
    if (o + n > p.length) throw new PayloadError("InvalidOracleProof");
  };
  const u8 = () => (need(1), p[o++]!);
  const u32 = () => (need(4), (o += 4), v.getUint32(o - 4, true));
  const u64 = () => (need(8), (o += 8), v.getBigUint64(o - 8, true));
  const i64 = () => (need(8), (o += 8), v.getBigInt64(o - 8, true));
  const i16 = () => (need(2), (o += 2), v.getInt16(o - 2, true));
  if (u32() !== PYTH_PAYLOAD_MAGIC) throw new PayloadError("InvalidOracleProof");
  const timestampUs = u64();
  const channel = u8();
  if (u8() !== 2) throw new PayloadError("WrongFeed");
  const feeds: PythFeedValue[] = [];
  for (let k = 0; k < 2; k++) {
    const f: PythFeedValue = { feedId: u32(), price: 0n, exponent: 0, confidence: 0n, updatedUs: 0n };
    const n = u8();
    let seen = 0;
    for (let i = 0; i < n; i++) {
      const id = u8();
      let bit: number;
      if (id === PROP.price) (f.price = i64()), (bit = 1);
      else if (id === PROP.exponent) (f.exponent = i16()), (bit = 2);
      else if (id === PROP.confidence) (f.confidence = i64()), (bit = 4);
      else if (id === PROP.feedUpdateTs) {
        if (u8() !== 1) throw new PayloadError("StalePrice");
        f.updatedUs = u64();
        bit = 8;
      } else throw new PayloadError("InvalidOracleProof");
      if (seen & bit) throw new PayloadError("InvalidOracleProof");
      seen |= bit;
    }
    if (seen !== 15) throw new PayloadError("InvalidOracleProof");
    feeds.push(f);
  }
  if (o !== p.length) throw new PayloadError("InvalidOracleProof");
  return { timestampUs, channel, feeds: feeds as [PythFeedValue, PythFeedValue] };
}

/** Mirror of `check_payload`: exact boundary, channel, (x, y) feeds by asset id, exponent, bounds, staleness, confidence. */
export function checkBoundaryPayload(rules: RulesV2, p: PythPayload, wantUs: bigint, assetX: number, assetY: number): void {
  if (p.timestampUs !== wantUs) throw new PayloadError("WrongTimestamp");
  if (p.channel !== PYTH_CHANNEL_FIXED_RATE_200) throw new PayloadError("InvalidOracleProof");
  [assetX, assetY].forEach((id, i) => {
    const a = rules.assets.find((x) => x.assetId === id);
    if (!a) throw new PayloadError("InvalidRules");
    const f = p.feeds[i]!;
    if (f.feedId !== a.lazerFeedId) throw new PayloadError("WrongFeed");
    if (f.exponent !== a.exponent) throw new PayloadError("InvalidPrice");
    if (f.price <= 0n || f.price > rules.maxPriceMantissa) throw new PayloadError("InvalidPrice");
    if (f.updatedUs > p.timestampUs || p.timestampUs - f.updatedUs > rules.maxStalenessUs) throw new PayloadError("StalePrice");
    if (f.confidence < 0n || f.confidence * 10_000n > f.price * BigInt(rules.maxConfBps)) throw new PayloadError("BadConfidence");
  });
}

/**
 * Ordered pair checks for the display: distinct assets, both in the bound
 * rules, feeds resolved by asset id (never by position). Throws on anything
 * unexpected.
 */
export function resolvePair(rules: RulesV2, assetX: number, assetY: number) {
  if (assetX === assetY) throw new Error(`identical assets ${assetX}`);
  const pick = (id: number) => {
    const a = rules.assets.find((x) => x.assetId === id);
    if (!a) throw new Error(`asset ${id} is not in the bound rules`);
    return a;
  };
  const x = pick(assetX);
  const y = pick(assetY);
  if (x.lazerFeedId === y.lazerFeedId) throw new Error("both axes resolve to one feed");
  return [x, y] as const;
}

// ------------------------------------------------------------ wire format

/** Display phase on the round's clock (t0, t_lock, t_end are unix seconds). */
export type MarketPhase = "PRE_START" | "PICKING" | "LOCKED" | "VERIFYING" | "CLOSED" | "CANCELLED";
export type MarketQualityV2 = "BASELINE_PENDING" | "LIVE" | "INDICATIVE" | "STALE" | "UNAVAILABLE" | "VERIFYING_RESULT" | "VERIFIED_CLOSE";
export type MarketSource = "pyth_pro" | "magicblock_er" | "signed_close";
export type BaselineStatus = "pending" | "provisional" | "chain_confirmed" | "mismatch";

export interface MarketAxisV2 {
  asset_id: number;
  ticker: string;
  /** Pyth Pro (Lazer) feed id from the bound rules. */
  feed_id: number;
  exponent: number;
  /** Verified opening mantissa (decimal string) or null before the baseline. */
  open_price: string | null;
  /** Current mantissa: last accepted observation, or the verified close. */
  price: string | null;
  confidence: string | null;
  step_ppb: string;
  return_ppb: string | null;
  /** Signed axis coordinate, micro-cells (1 cell = 1,000,000). X right, Y up. */
  coordinate: string | null;
  /** Source update time of `price` (µs) — Pyth feedUpdateTimestamp, or the boundary for a close. */
  source_timestamp_us: string | null;
  /** Publish time of the message carrying `price` (µs). */
  publish_time_us: string | null;
  /** Solana slot that carries the value (verified close), else null. */
  slot: string | null;
  /** Gateway receipt time (ms, unix). */
  received_ms: string | null;
  /** now - source time, ms. */
  age_ms: number | null;
}

export interface MarketTickV2 {
  type: "market.tick";
  schema: typeof MARKET_TICK_SCHEMA;
  schema_version: typeof MARKET_TICK_VERSION;
  topic: string;
  // identity
  cluster: string;
  program_id: string;
  round_id: string;
  round_pubkey: string;
  rules_hash: string;
  /** Gateway publication epoch; a new epoch resets client state. */
  epoch: string;
  /** Strictly increasing per (epoch, round). Decimal string. */
  sequence: string;
  // timing
  timing: {
    unit: "unix_s";
    t0: string;
    t_lock: string;
    t_end: string;
    server_time_ms: number;
  };
  x: MarketAxisV2;
  y: MarketAxisV2;
  // trust
  phase: MarketPhase;
  source: MarketSource | null;
  quality: MarketQualityV2;
  quality_reasons: string[];
  freshness: { max_age_ms: number | null; pair_skew_ms: number | null; stale: boolean };
  baseline: {
    status: BaselineStatus;
    /** sha256 of the signed t0 payload (hex), provisional or as stored on chain. */
    payload_sha256: string | null;
    evidence_pubkey: string | null;
    /** Chain slot of the accepted opening evidence. */
    confirmed_slot: string | null;
  };
  close: null | {
    status: "chain_confirmed";
    payload_sha256: string;
    evidence_pubkey: string;
    confirmed_slot: string;
  };
}

const U64 = /^(0|[1-9][0-9]{0,19})$/;
const I64 = /^(0|-?[1-9][0-9]{0,18})$/;
const I128 = /^(0|-?[1-9][0-9]{0,38})$/;
const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const PHASES = new Set<MarketPhase>(["PRE_START", "PICKING", "LOCKED", "VERIFYING", "CLOSED", "CANCELLED"]);
const QUALITIES = new Set<MarketQualityV2>(["BASELINE_PENDING", "LIVE", "INDICATIVE", "STALE", "UNAVAILABLE", "VERIFYING_RESULT", "VERIFIED_CLOSE"]);
const SOURCES = new Set(["pyth_pro", "magicblock_er", "signed_close"]);
const BASELINES = new Set(["pending", "provisional", "chain_confirmed", "mismatch"]);
/** Private or user-specific fields that must never appear in a public tick. */
const FORBIDDEN = ["wallet", "selection", "market_cells", "picks", "session", "token", "permission", "transaction", "signature_bytes", "owner"];

/**
 * Runtime validation of a received tick (same rules as the JSON schema).
 * Returns null when valid, else the first problem.
 */
export function validateMarketTick(t: unknown): string | null {
  const o = t as MarketTickV2;
  if (!o || typeof o !== "object") return "not an object";
  if (o.type !== "market.tick" || o.schema !== MARKET_TICK_SCHEMA || o.schema_version !== MARKET_TICK_VERSION) return "schema";
  const keys = new Set(Object.keys(o));
  for (const k of ["type", "schema", "schema_version", "topic", "cluster", "program_id", "round_id", "round_pubkey", "rules_hash", "epoch", "sequence", "timing", "x", "y", "phase", "source", "quality", "quality_reasons", "freshness", "baseline", "close"])
    if (!keys.has(k)) return `missing ${k}`;
  if (keys.size !== 21) return "unexpected field";
  if (!PUBKEY.test(o.cluster) || !PUBKEY.test(o.program_id) || !PUBKEY.test(o.round_pubkey)) return "identity";
  if (!U64.test(o.round_id) || !U64.test(o.sequence) || !HEX32.test(o.rules_hash)) return "identity numbers";
  if (o.topic !== `market:${o.round_id}`) return "topic";
  if (typeof o.epoch !== "string" || !/^[A-Za-z0-9-]{4,64}$/.test(o.epoch)) return "epoch";
  const tm = o.timing;
  if (!tm || tm.unit !== "unix_s" || ![tm.t0, tm.t_lock, tm.t_end].every((v) => I64.test(v)) || !Number.isInteger(tm.server_time_ms)) return "timing";
  for (const ax of [o.x, o.y]) {
    if (!ax || typeof ax !== "object") return "axis";
    if (!Number.isInteger(ax.asset_id) || typeof ax.ticker !== "string" || !Number.isInteger(ax.feed_id) || !Number.isInteger(ax.exponent)) return "axis id";
    for (const k of ["open_price", "price", "confidence", "source_timestamp_us", "publish_time_us", "slot", "received_ms"] as const)
      if (ax[k] !== null && !I64.test(ax[k]!)) return `axis ${k}`;
    if (!U64.test(ax.step_ppb)) return "axis step";
    for (const k of ["return_ppb", "coordinate"] as const) if (ax[k] !== null && !I128.test(ax[k]!)) return `axis ${k}`;
    if (ax.age_ms !== null && typeof ax.age_ms !== "number") return "axis age";
    if (Object.keys(ax).length !== 15) return "axis fields";
  }
  if (o.x.asset_id === o.y.asset_id) return "identical assets";
  if (!PHASES.has(o.phase) || !QUALITIES.has(o.quality)) return "phase/quality";
  if (o.source !== null && !SOURCES.has(o.source)) return "source";
  if (!Array.isArray(o.quality_reasons) || o.quality_reasons.some((r) => typeof r !== "string")) return "reasons";
  if (!o.baseline || !BASELINES.has(o.baseline.status)) return "baseline";
  const coords = o.x.coordinate !== null || o.y.coordinate !== null;
  if (coords && o.baseline.status !== "provisional" && o.baseline.status !== "chain_confirmed") return "coordinate without a verified baseline";
  if (o.quality === "BASELINE_PENDING" && coords) return "coordinate while BASELINE_PENDING";
  if (o.quality === "VERIFIED_CLOSE" && (!o.close || o.source !== "signed_close")) return "verified close without close evidence";
  if (o.close !== null && (o.close.status !== "chain_confirmed" || !HEX32.test(o.close.payload_sha256) || !PUBKEY.test(o.close.evidence_pubkey))) return "close";
  const text = JSON.stringify(o);
  for (const f of FORBIDDEN) if (text.includes(`"${f}"`)) return `private field ${f}`;
  return null;
}

// ------------------------------------------------------------ client reducer

export type FeedVerdict = "accepted" | "duplicate" | "older" | "other_round" | "invalid" | "epoch_reset";

/**
 * Client-side ordering for one round's market topic. Rules (ORB-LAB-001 §B):
 * reject other rounds, invalid ticks, duplicates and older sequences within
 * an epoch; a different epoch resets state (fresh snapshot semantics); after
 * a reconnect the caller feeds the REST snapshot first, then live ticks.
 */
export class MarketFeed {
  epoch: string | null = null;
  sequence = -1n;
  latest: MarketTickV2 | null = null;
  readonly counts: Record<FeedVerdict, number> = { accepted: 0, duplicate: 0, older: 0, other_round: 0, invalid: 0, epoch_reset: 0 };
  private retired = new Set<string>();
  constructor(readonly roundId: string | null = null) {}

  offer(t: unknown): FeedVerdict {
    const bad = validateMarketTick(t);
    if (bad) return this.count("invalid");
    const tick = t as MarketTickV2;
    if (this.roundId !== null && tick.round_id !== this.roundId) return this.count("other_round");
    if (this.latest && this.roundId === null && tick.round_id !== this.latest.round_id) {
      // Following "current": a new round replaces the old one entirely.
      this.reset();
    }
    const seq = BigInt(tick.sequence);
    let verdict: FeedVerdict = "accepted";
    if (this.retired.has(tick.epoch)) return this.count("older");
    if (this.epoch !== null && tick.epoch !== this.epoch) {
      // A new publication epoch (gateway restart) supersedes the old one only
      // if it is newer on the server clock; a delayed tick of a retired
      // epoch is never applied.
      if (this.latest && tick.timing.server_time_ms <= this.latest.timing.server_time_ms) return this.count("older");
      this.retired.add(this.epoch);
      this.reset();
      this.counts.epoch_reset++;
      verdict = "epoch_reset";
    } else if (seq === this.sequence) return this.count("duplicate");
    else if (seq < this.sequence) return this.count("older");
    this.epoch = tick.epoch;
    this.sequence = seq;
    this.latest = tick;
    this.counts.accepted++;
    return verdict;
  }

  reset() {
    this.epoch = null;
    this.sequence = -1n;
    this.latest = null;
  }

  private count(v: FeedVerdict): FeedVerdict {
    this.counts[v]++;
    return v;
  }
}

/** Phase of the round at `nowS` (unix seconds) from its schedule. */
export function marketPhase(nowS: number, t: { t0: bigint | number; tLock: bigint | number; tEnd: bigint | number }, status: string, closeVerified: boolean): MarketPhase {
  if (status === "CANCELLED") return "CANCELLED";
  if (closeVerified) return "CLOSED";
  if (nowS < Number(t.t0)) return "PRE_START";
  if (nowS < Number(t.tLock)) return "PICKING";
  if (nowS < Number(t.tEnd)) return "LOCKED";
  return "VERIFYING";
}

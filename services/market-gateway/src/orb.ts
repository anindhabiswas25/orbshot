// The live orb for one round (PRD §11.4, §5.2; ORB-ENG-002 §6). Pure: feed
// updates and clocks in, contract MarketTick (ws.schema.json) out. Display
// only: the payout uses the signed Pyth snapshots on-chain, never these values.
//
// Sources (never mixed within one tick; the better one is shown):
// - Pyth Pro stream: the settlement's own Lazer feed IDs and channel, with a
//   real per-feed source timestamp. Fresh and in step: LIVE.
// - MagicBlock ER accounts: pinned address and owner, expected layout, and an
//   embedded feed id equal to that address (anyone can create a look-alike).
//   No maintained source timestamp, so at best INDICATIVE.
// Duplicates and out-of-order updates are dropped per source.
//
// Axis mapping, exponent and cell step come from the same rules registry
// entry the settlement uses for that asset (T13: one certified mapping).
//
// Baseline: only the signed opening accepted on base. Until then the stream
// is BASELINE_PENDING and carries no coordinate: there is no provisional
// baseline, so the orb never jumps when the verified one arrives.
//
// At t_end the display freezes (VERIFYING_RESULT, last observation, marked
// indicative). Once the signed close is accepted on base the tick carries the
// verified close coordinate (VERIFIED_CLOSE), never a live value.
import { PublicKey } from "@solana/web3.js";
import {
  acceptUpdate, assessFeeds, betterFeed, decodeErFeed, DEFAULT_QUALITY, liveCoordinate, returnPpb, sourceAgeMs,
  type AxisState, type ChainPhase, type FeedAssessment, type FeedSource, type MarketQuality, type PythStreamFeed, type QualityLimits,
} from "@orbshot/sdk";

export interface AxisConfig {
  assetId: number;
  symbol: string;
  lazerFeedId: number;
  /** Registry exponent (the ER account's own exponent field is ignored). */
  exponent: number;
  cellStepPpb: bigint;
  erFeed: string;
  erFeedOwner: string;
}

export interface RoundView {
  pubkey: string;
  roundId: bigint;
  status: ChainPhase;
  assetX: number;
  assetY: number;
  t0: number;
  tLock: number;
  tEnd: number;
  /** Signed opening prices, once the opening snapshot is accepted on base. */
  openPrices: [bigint, bigint] | null;
  /** payload_hash of the accepted opening evidence (hex). */
  openEvidenceHash: string | null;
  /** Signed closing prices, once the closing snapshot is accepted on base. */
  closePrices: [bigint, bigint] | null;
  /** The program's final orb coordinate (micro-cells), with the close. */
  finalXY: [bigint, bigint] | null;
}

export type Rejection =
  | "address" | "owner" | "layout" | "feed_id" | "price" | "stale_slot" | "after_end" | "exponent" | "unknown_feed";
export type OrbPhase = "pre_start" | "active" | "locked" | "ended";
export type TickSource = FeedSource | "signed_close";
export type CoordinateStatus = "indicative" | "verified_close" | "unavailable";
export type Reason =
  | FeedAssessment["reasons"][number]
  | "baseline_not_verified"
  | "awaiting_close_evidence"
  | "round_cancelled";

interface AxisTick {
  asset_id: number;
  symbol: string;
  mantissa: string;
  exponent: number;
  coordinate: string | null;
  return_ppb: string | null;
  cell_step_ppb: string;
  source_slot: string | null;
  source_timestamp_us: string | null;
  source_age_ms: number | null;
  received_ms: string;
  age_ms: number;
}
export interface MarketTick {
  schema_version: 2;
  x: AxisTick;
  y: AxisTick;
  quality: MarketQuality;
  quality_reasons: Reason[];
  source: TickSource;
  baseline_proven: boolean;
  baseline_evidence_hash: string | null;
  coordinate_status: CoordinateStatus;
  pair_skew_ms: number | null;
  observed_at_ms: string;
  phase: OrbPhase;
}

export interface OrbOptions {
  quality: QualityLimits;
  /** Minimum spacing of price-only publishes (10 Hz cap, PRD §11.4). */
  minIntervalMs: number;
}
export const DEFAULT_ORB: OrbOptions = { quality: DEFAULT_QUALITY, minIntervalMs: 100 };

type Pair = [AxisState | null, AxisState | null];

export interface OrbState {
  quality: MarketQuality;
  reasons: Reason[];
  phase: OrbPhase;
  source: TickSource | null;
}

export class Orb {
  private pyth: Pair = [null, null];
  private er: Pair = [null, null];
  /** Last published axes (what VERIFYING_RESULT freezes on). */
  private shown: [AxisTick, AxisTick] | null = null;
  private lastKey = "";
  private lastPublishMs = -Infinity;
  readonly rejected: Partial<Record<Rejection, number>> = {};
  accepted = 0;

  constructor(
    public round: RoundView,
    readonly cfg: [AxisConfig, AxisConfig],
    private opts: OrbOptions = DEFAULT_ORB,
  ) {
    if (cfg[0].assetId !== round.assetX || cfg[1].assetId !== round.assetY) throw new Error("axis config does not match the round's pair");
    if (cfg[0].lazerFeedId === cfg[1].lazerFeedId) throw new Error("axes must be distinct feeds");
  }

  /** Refreshed round state (e.g. the opening snapshot was accepted). */
  update(r: RoundView) {
    if (r.pubkey !== this.round.pubkey || r.assetX !== this.round.assetX || r.assetY !== this.round.assetY) throw new Error("different round or pair");
    this.round = r;
  }

  phase(chainNowMs: number): OrbPhase {
    const s = chainNowMs / 1000;
    if (this.round.status === "finalized" || this.round.status === "cancelled" || s >= this.round.tEnd) return "ended";
    if (s < this.round.t0) return "pre_start";
    return s < this.round.tLock ? "active" : "locked";
  }

  private reject(r: Rejection): Rejection {
    this.rejected[r] = (this.rejected[r] ?? 0) + 1;
    return r;
  }

  /** One ER account notification for axis `i`. Returns why it was dropped, or null. */
  onAccount(i: 0 | 1, address: string, owner: string, data: Uint8Array, receivedMs: number, chainNowMs: number): Rejection | null {
    const c = this.cfg[i];
    if (address !== c.erFeed) return this.reject("address");
    if (owner !== c.erFeedOwner) return this.reject("owner");
    let u;
    try {
      u = decodeErFeed(data);
    } catch {
      return this.reject("layout");
    }
    if (new PublicKey(u.feedId).toBase58() !== c.erFeed) return this.reject("feed_id");
    if (this.phase(chainNowMs) === "ended") return this.reject("after_end");
    if (u.price <= 0n) return this.reject("price");
    if (!acceptUpdate(this.er[i], u)) return this.reject("stale_slot");
    this.er[i] = { assetId: c.assetId, price: u.price, source: "magicblock_er", sourceTimestampUs: null, postedSlot: u.postedSlot, receivedMs };
    this.accepted++;
    return null;
  }

  /**
   * Feeds from one Pyth Pro stream message. Feeds of other assets are ignored
   * (one shared stream serves every round); returns the rejections.
   */
  onPyth(feeds: PythStreamFeed[], receivedMs: number, chainNowMs: number): Rejection[] {
    const out: Rejection[] = [];
    for (const f of feeds) {
      const found = this.cfg.findIndex((c) => c.lazerFeedId === f.lazerFeedId);
      if (found < 0) continue;
      const i = found as 0 | 1;
      const c = this.cfg[i];
      let r: Rejection | null = null;
      if (f.exponent !== c.exponent) r = "exponent";
      else if (this.phase(chainNowMs) === "ended") r = "after_end";
      else if (f.price <= 0n) r = "price";
      else if (!acceptUpdate(this.pyth[i], f)) r = "stale_slot";
      if (r) {
        out.push(this.reject(r));
        continue;
      }
      this.pyth[i] = { assetId: c.assetId, price: f.price, source: "pyth_pro", sourceTimestampUs: f.sourceTimestampUs, postedSlot: null, receivedMs };
      this.accepted++;
    }
    return out;
  }

  /** The better of the two sources right now (Pyth on a tie). */
  private select(nowMs: number): { axes: Pair; source: FeedSource; a: FeedAssessment } {
    const p = assessFeeds(this.pyth[0], this.pyth[1], nowMs, this.opts.quality);
    const e = assessFeeds(this.er[0], this.er[1], nowMs, this.opts.quality);
    return betterFeed(p.quality, e.quality)
      ? { axes: this.pyth, source: "pyth_pro", a: p }
      : { axes: this.er, source: "magicblock_er", a: e };
  }

  get baselineProven() {
    return this.round.openPrices !== null;
  }

  private get closeVerified() {
    return this.round.closePrices !== null && this.round.finalXY !== null && this.round.openPrices !== null;
  }

  /** Current quality and phase, whether or not a tick is due. */
  status(nowMs: number, chainNowMs: number): OrbState {
    const phase = this.phase(chainNowMs);
    if (phase === "ended") {
      if (this.closeVerified) return { quality: "VERIFIED_CLOSE", reasons: [], phase, source: "signed_close" };
      if (this.round.status === "cancelled") return { quality: "UNAVAILABLE", reasons: ["round_cancelled"], phase, source: null };
      return { quality: "VERIFYING_RESULT", reasons: ["awaiting_close_evidence"], phase, source: null };
    }
    const s = this.select(nowMs);
    if (phase !== "pre_start" && !this.baselineProven && s.a.quality !== "UNAVAILABLE")
      return { quality: "BASELINE_PENDING", reasons: ["baseline_not_verified", ...s.a.reasons], phase, source: s.source };
    return { quality: s.a.quality, reasons: s.a.reasons, phase, source: s.a.quality === "UNAVAILABLE" ? null : s.source };
  }

  private axisTick(i: 0 | 1, a: AxisState, nowMs: number, withCoord: boolean): AxisTick {
    const c = this.cfg[i];
    const open = this.round.openPrices?.[i] ?? null;
    const coord = withCoord && open !== null ? liveCoordinate(open, a.price, c.cellStepPpb) : null;
    const ret = withCoord && open !== null ? returnPpb(open, a.price) : null;
    return {
      asset_id: c.assetId,
      symbol: c.symbol,
      mantissa: a.price.toString(),
      exponent: c.exponent,
      coordinate: coord === null ? null : coord.toString(),
      return_ppb: ret === null ? null : ret.toString(),
      cell_step_ppb: c.cellStepPpb.toString(),
      source_slot: a.postedSlot === null ? null : a.postedSlot.toString(),
      source_timestamp_us: a.sourceTimestampUs === null ? null : a.sourceTimestampUs.toString(),
      source_age_ms: sourceAgeMs(a, nowMs),
      received_ms: String(a.receivedMs),
      age_ms: Math.max(0, nowMs - a.receivedMs),
    };
  }

  /** The verified close, as carried by the program's accounts. */
  private closeTick(i: 0 | 1, nowMs: number): AxisTick {
    const c = this.cfg[i];
    const close = this.round.closePrices![i];
    const open = this.round.openPrices![i];
    const ret = returnPpb(open, close);
    return {
      asset_id: c.assetId,
      symbol: c.symbol,
      mantissa: close.toString(),
      exponent: c.exponent,
      coordinate: this.round.finalXY![i].toString(),
      return_ppb: ret === null ? null : ret.toString(),
      cell_step_ppb: c.cellStepPpb.toString(),
      source_slot: null,
      source_timestamp_us: (BigInt(this.round.tEnd) * 1_000_000n).toString(),
      source_age_ms: null,
      received_ms: String(nowMs),
      age_ms: 0,
    };
  }

  /**
   * The tick to publish now, or null when nothing visible changed (or a
   * price-only change comes sooner than minIntervalMs). Call `published`
   * with the tick after it is durably out (it is what t_end freezes on).
   */
  tick(nowMs: number, chainNowMs: number): { tick: MarketTick; key: string } | null {
    const st = this.status(nowMs, chainNowMs);
    const common = {
      schema_version: 2 as const,
      quality: st.quality,
      quality_reasons: st.reasons,
      baseline_proven: this.baselineProven,
      baseline_evidence_hash: this.round.openEvidenceHash,
      observed_at_ms: String(nowMs),
      phase: st.phase,
    };
    let body: Pick<MarketTick, "x" | "y" | "source" | "coordinate_status" | "pair_skew_ms">;
    let version: string;
    if (st.quality === "VERIFIED_CLOSE") {
      body = { x: this.closeTick(0, nowMs), y: this.closeTick(1, nowMs), source: "signed_close", coordinate_status: "verified_close", pair_skew_ms: 0 };
      version = "close";
    } else if (st.phase === "ended") {
      // Frozen on the last observation shown; nothing new is accepted.
      if (!this.shown) return null;
      const [x, y] = this.shown;
      const hasCoord = x.coordinate !== null && y.coordinate !== null && st.quality !== "UNAVAILABLE";
      const strip = (a: AxisTick): AxisTick => (hasCoord ? a : { ...a, coordinate: null, return_ppb: null });
      body = { x: strip(x), y: strip(y), source: this.lastSource, coordinate_status: hasCoord ? "indicative" : "unavailable", pair_skew_ms: null };
      version = "frozen";
    } else {
      const s = this.select(nowMs);
      const [x, y] = s.axes;
      if (!x || !y) return null; // nothing to draw until both axes have a value
      const withCoord = st.phase !== "pre_start" && st.quality !== "BASELINE_PENDING";
      const tx = this.axisTick(0, x, nowMs, withCoord);
      const ty = this.axisTick(1, y, nowMs, withCoord);
      const hasCoord = tx.coordinate !== null && ty.coordinate !== null;
      body = { x: tx, y: ty, source: s.source, coordinate_status: hasCoord ? "indicative" : "unavailable", pair_skew_ms: s.a.pairSkewMs };
      const ver = (a: AxisState) => String(a.sourceTimestampUs ?? a.postedSlot);
      version = `${s.source}:${ver(x)}:${ver(y)}`;
    }
    const state = `${st.quality}:${st.phase}:${this.baselineProven}`;
    const key = `${version}|${state}`;
    if (key === this.lastKey) return null;
    const stateChanged = !this.lastKey.endsWith(`|${state}`);
    if (!stateChanged && nowMs - this.lastPublishMs < this.opts.minIntervalMs) return null;
    return { tick: { ...common, ...body }, key };
  }

  private lastSource: TickSource = "pyth_pro";

  published(key: string, nowMs: number, tick: MarketTick) {
    this.lastKey = key;
    this.lastPublishMs = nowMs;
    if (tick.phase !== "ended") {
      this.shown = [tick.x, tick.y];
      this.lastSource = tick.source;
    }
  }
}

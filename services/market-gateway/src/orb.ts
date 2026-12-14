// The live orb for one round (PRD §11.4, §5.2). Pure: account notifications
// and clocks in, contract MarketTick (ws.schema.json) out. Display only: the
// payout uses the signed Pyth snapshots on-chain, never these values.
//
// - Each update must come from the round's pinned ER feed account, with the
//   pinned owner, the expected layout, and an embedded feed id equal to that
//   address (anyone can create a look-alike account).
// - Duplicates and out-of-order updates (by ER posted slot) are dropped.
// - Axis mapping, exponent and cell step come from the same rules registry
//   entry the settlement uses for that asset (T13: one certified mapping).
// - Baseline: the signed opening prices once accepted on base
//   (baseline_proven). Before that, a provisional baseline is captured at the
//   first evaluation at or after t0, and the stream says BASELINE_PENDING.
// - No source timestamp is published: the devnet feed's publish_time is not
//   maintained, so age is measured from receipt (never synthesized).
// - At t_end the display freezes; the result snaps to the verified close
//   coordinate carried by round.finalized, never to a live value.
import { PublicKey } from "@solana/web3.js";
import {
  acceptUpdate, decodeErFeed, DEFAULT_QUALITY, liveCoordinate, quality, type AxisState, type ChainPhase, type MarketQuality, type QualityLimits,
} from "@orbshot/sdk";

export interface AxisConfig {
  assetId: number;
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
}

export type Rejection = "address" | "owner" | "layout" | "feed_id" | "price" | "stale_slot" | "after_end";
export type OrbPhase = "pre_start" | "active" | "locked" | "ended";

interface AxisTick {
  asset_id: number;
  mantissa: string;
  exponent: number;
  coordinate: string | null;
  source_slot: string;
  source_timestamp_us: null;
  received_ms: string;
  age_ms: number;
}
export interface MarketTick {
  x: AxisTick;
  y: AxisTick;
  quality: MarketQuality;
  baseline_proven: boolean;
  phase: OrbPhase;
}

export interface OrbOptions {
  quality: QualityLimits;
  /** Minimum spacing of price-only publishes (10 Hz cap, PRD §11.4). */
  minIntervalMs: number;
}
export const DEFAULT_ORB: OrbOptions = { quality: DEFAULT_QUALITY, minIntervalMs: 100 };

export class Orb {
  private axes: [AxisState | null, AxisState | null] = [null, null];
  private provisional: [bigint, bigint] | null = null;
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

  /** One account notification for axis `i`. Returns why it was dropped, or null. */
  onAccount(i: 0 | 1, address: string, owner: string, data: Uint8Array, receivedMs: number, chainNowMs: number): Rejection | null {
    const reason = this.check(i, address, owner, data, receivedMs, chainNowMs);
    if (reason) this.rejected[reason] = (this.rejected[reason] ?? 0) + 1;
    return reason;
  }

  private check(i: 0 | 1, address: string, owner: string, data: Uint8Array, receivedMs: number, chainNowMs: number): Rejection | null {
    const c = this.cfg[i];
    if (address !== c.erFeed) return "address";
    if (owner !== c.erFeedOwner) return "owner";
    let u;
    try {
      u = decodeErFeed(data);
    } catch {
      return "layout";
    }
    if (new PublicKey(u.feedId).toBase58() !== c.erFeed) return "feed_id";
    if (this.phase(chainNowMs) === "ended") return "after_end";
    if (u.price <= 0n) return "price";
    if (!acceptUpdate(this.axes[i], u)) return "stale_slot";
    this.axes[i] = { assetId: c.assetId, price: u.price, publishTimeS: u.publishTimeS, postedSlot: u.postedSlot, receivedMs };
    this.accepted++;
    return null;
  }

  /** Current feed quality and phase, whether or not a tick is due. */
  status(nowMs: number, chainNowMs: number): { quality: MarketQuality; phase: OrbPhase } {
    return { quality: quality(this.axes[0], this.axes[1], nowMs, this.opts.quality), phase: this.phase(chainNowMs) };
  }

  get baselineProven() {
    return this.round.openPrices !== null;
  }

  /**
   * The tick to publish now, or null when nothing visible changed (or a
   * price-only change comes sooner than minIntervalMs). Call `published`
   * after the tick is durably out.
   */
  tick(nowMs: number, chainNowMs: number): { tick: MarketTick; key: string } | null {
    const [x, y] = this.axes;
    if (!x || !y) return null;
    const phase = this.phase(chainNowMs);
    if (phase === "ended" && this.lastKey.includes(":ended:")) return null; // frozen: one ended tick only
    if (phase !== "pre_start" && !this.provisional) this.provisional = [x.price, y.price];
    const base = this.round.openPrices ?? this.provisional;
    const q = quality(x, y, nowMs, this.opts.quality);
    const coord = (i: 0 | 1, a: AxisState) => {
      if (phase === "pre_start" || !base) return null; // (0,0) by definition at t0
      const c = liveCoordinate(base[i], a.price, this.cfg[i].cellStepPpb);
      return c === null ? null : c.toString();
    };
    const axis = (i: 0 | 1, a: AxisState): AxisTick => ({
      asset_id: a.assetId,
      mantissa: a.price.toString(),
      exponent: this.cfg[i].exponent,
      coordinate: coord(i, a),
      source_slot: a.postedSlot.toString(),
      source_timestamp_us: null,
      received_ms: String(a.receivedMs),
      age_ms: Math.max(0, nowMs - a.receivedMs),
    });
    const state = `${q}:${phase}:${this.baselineProven}`;
    const key = `${x.postedSlot}:${y.postedSlot}:${state}`;
    if (key === this.lastKey) return null;
    const stateChanged = !this.lastKey.endsWith(`:${state}`);
    if (!stateChanged && nowMs - this.lastPublishMs < this.opts.minIntervalMs) return null;
    return { tick: { x: axis(0, x), y: axis(1, y), quality: q, baseline_proven: this.baselineProven, phase }, key };
  }

  published(key: string, nowMs: number) {
    this.lastKey = key;
    this.lastPublishMs = nowMs;
  }
}

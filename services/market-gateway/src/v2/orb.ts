// V2 live orb for one orbshot-core round (ORB-LAB-001 §B). Pure: feed
// observations, chain round state and clocks in; MarketTickV2 out. Display
// only — settlement uses the signed boundary snapshots on chain.
//
// - Feeds: Pyth Pro stream, the settlement's own channel (fixed_rate@200ms)
//   and Lazer feed ids, resolved by asset id from the round's bound rules.
//   One shared FeedBook keeps all six assets warm; a round reads its two.
// - Baseline: none until the exact signed t0 update is verified. A
//   PROVISIONAL baseline (signature + trusted signer + check_payload mirror,
//   before chain acceptance) is labelled as such; it becomes
//   chain_confirmed only when the on-chain evidence carries the same payload
//   hash. A mismatch drops the coordinate and raises an incident.
// - Coordinate: SDK coordinateMicro (the settlement's integer formula).
//   No interpolation, drift or clipping; equal prices give equal output.
// - Quality: STALE after maxAgeMs without an update, UNAVAILABLE after
//   unavailableMs (coordinate withdrawn). At t_end the last observation is
//   frozen (VERIFYING_RESULT); VERIFIED_CLOSE only from the on-chain close.
import {
  coordinateMicro, marketPhase, MARKET_TICK_SCHEMA, MARKET_TICK_VERSION, returnPpbOf,
  type Asset, type BaselineStatus, type MarketAxisV2, type MarketQualityV2, type MarketSource, type MarketTickV2, type RulesV2,
} from "@orbshot/sdk/v2";

export interface FeedObs {
  feedId: number;
  price: bigint;
  exponent: number;
  confidence: bigint | null;
  /** feedUpdateTimestamp, µs */
  sourceUs: bigint;
  /** message timestampUs (publish time), µs */
  publishUs: bigint | null;
  receivedMs: number;
}

/** Latest accepted observation per Lazer feed; strictly newer source time only. */
export class FeedBook {
  private latest = new Map<number, FeedObs>();
  readonly dropped = { older: 0, duplicate: 0, invalid: 0 };
  accepted = 0;
  constructor(private exponents: Map<number, number>) {}

  setExponents(m: Map<number, number>) {
    this.exponents = m;
  }

  offer(o: FeedObs): boolean {
    const exp = this.exponents.get(o.feedId);
    if (exp === undefined || o.exponent !== exp || o.price <= 0n) {
      this.dropped.invalid++;
      return false;
    }
    const prev = this.latest.get(o.feedId);
    if (prev) {
      if (o.sourceUs === prev.sourceUs) {
        this.dropped.duplicate++;
        return false;
      }
      if (o.sourceUs < prev.sourceUs) {
        this.dropped.older++;
        return false;
      }
    }
    this.latest.set(o.feedId, o);
    this.accepted++;
    return true;
  }

  get(feedId: number) {
    return this.latest.get(feedId) ?? null;
  }

  /** ms since the oldest of the given feeds was received (Infinity if missing). */
  ageMs(feedIds: number[], nowMs: number) {
    let worst = 0;
    for (const id of feedIds) {
      const o = this.latest.get(id);
      if (!o) return Infinity;
      worst = Math.max(worst, nowMs - o.receivedMs);
    }
    return worst;
  }
}

export interface RoundMeta {
  cluster: string;
  programId: string;
  roundId: bigint;
  roundPubkey: string;
  rulesHash: string;
  status: string;
  t0: bigint;
  tLock: bigint;
  tEnd: bigint;
  assets: readonly [Asset, Asset];
}

export interface Baseline {
  status: BaselineStatus;
  prices: [bigint, bigint] | null;
  payloadSha256: string | null;
  evidencePubkey: string | null;
  confirmedSlot: bigint | null;
}

export interface CloseEvidence {
  prices: [bigint, bigint];
  /** The program's x, y (micro-cells), as stored after settle_orb. */
  xy: [bigint, bigint];
  payloadSha256: string;
  evidencePubkey: string;
  slot: bigint;
}

export interface OrbLimits {
  maxAgeMs: number;
  unavailableMs: number;
  maxSourceAgeMs: number;
  maxSkewMs: number;
  maxConfBps: number;
}
export const LIMITS: OrbLimits = { maxAgeMs: 1_000, unavailableMs: 5_000, maxSourceAgeMs: 1_500, maxSkewMs: 1_000, maxConfBps: 100 };

export class RoundOrb {
  baseline: Baseline = { status: "pending", prices: null, payloadSha256: null, evidencePubkey: null, confirmedSlot: null };
  close: CloseEvidence | null = null;
  /** Observations frozen at t_end (VERIFYING_RESULT). */
  private frozen: [FeedObs | null, FeedObs | null] | null = null;
  /** Independent recomputation of the verified close vs the program's x, y. */
  closeCheck: { equal: boolean; recomputed: [string, string]; chain: [string, string] } | null = null;

  constructor(public meta: RoundMeta, readonly limits: OrbLimits = LIMITS) {
    if (meta.assets[0].assetId === meta.assets[1].assetId) throw new Error("identical assets");
  }

  get feeds(): [number, number] {
    return [this.meta.assets[0].lazerFeedId, this.meta.assets[1].lazerFeedId];
  }

  get isFrozen() {
    return this.frozen !== null;
  }

  /**
   * Freeze the display on the last observation before t_end. Called before a
   * feed update whose source time is at or after t_end enters the book, so the
   * frozen point never includes post-boundary prices.
   */
  freeze(book: FeedBook) {
    this.frozen ??= [book.get(this.feeds[0]), book.get(this.feeds[1])];
  }

  /**
   * Followed at or after t_end (gateway restart during settlement): the book
   * holds no pre-boundary observation, so the orb shows no coordinate until
   * the verified close. Never a point built from post-boundary prices.
   */
  followedLate() {
    this.frozen ??= [null, null];
  }

  setClose(c: CloseEvidence) {
    this.close = c;
    if (this.baseline.prices) {
      const rx = coordinateMicro(this.baseline.prices[0], c.prices[0], this.meta.assets[0].cellStepPpb);
      const ry = coordinateMicro(this.baseline.prices[1], c.prices[1], this.meta.assets[1].cellStepPpb);
      this.closeCheck = { equal: rx === c.xy[0] && ry === c.xy[1], recomputed: [String(rx), String(ry)], chain: [String(c.xy[0]), String(c.xy[1])] };
    }
  }

  /** Build the tick for `nowMs` (wall clock, ms). `sequence` and `epoch` come from the publisher. */
  tick(book: FeedBook, nowMs: number, epoch: string, sequence: bigint): MarketTickV2 {
    const m = this.meta;
    const closeVerified = this.close !== null && (m.status === "SETTLING" || m.status === "FINALIZED");
    const phase = marketPhase(nowMs / 1000, { t0: m.t0, tLock: m.tLock, tEnd: m.tEnd }, m.status, closeVerified);
    const reasons: string[] = [];
    let quality: MarketQualityV2;
    let source: MarketSource | null = "pyth_pro";
    let obs: [FeedObs | null, FeedObs | null];

    if (phase === "VERIFYING" || phase === "CLOSED" || phase === "CANCELLED") {
      this.frozen ??= [book.get(this.feeds[0]), book.get(this.feeds[1])];
      obs = this.frozen;
    } else obs = [book.get(this.feeds[0]), book.get(this.feeds[1])];

    const age = obs.every((o) => o) ? Math.max(...obs.map((o) => nowMs - o!.receivedMs)) : null;
    const srcAge = obs.every((o) => o) ? Math.max(...obs.map((o) => nowMs - Number(o!.sourceUs / 1000n))) : null;
    const skew = obs.every((o) => o) ? Math.abs(Number(obs[0]!.sourceUs - obs[1]!.sourceUs)) / 1000 : null;
    const stale = age === null || age > this.limits.maxAgeMs || (srcAge !== null && srcAge > this.limits.maxSourceAgeMs);
    const gone = age === null || age > this.limits.unavailableMs;
    const baselineOk = this.baseline.status === "provisional" || this.baseline.status === "chain_confirmed";
    let withCoord = baselineOk;

    if (phase === "CANCELLED") {
      quality = "UNAVAILABLE";
      reasons.push("round_cancelled");
      withCoord = false;
      source = null;
    } else if (phase === "CLOSED") {
      quality = "VERIFIED_CLOSE";
      source = "signed_close";
    } else if (phase === "VERIFYING") {
      quality = "VERIFYING_RESULT";
      reasons.push("awaiting_close_evidence");
      if (!obs[0] || !obs[1]) (withCoord = false), (source = null);
    } else if (this.baseline.status === "mismatch") {
      quality = "UNAVAILABLE";
      reasons.push("baseline_mismatch");
      withCoord = false;
    } else if (gone) {
      quality = "UNAVAILABLE";
      reasons.push(age === null ? "axis_missing" : "feed_timeout");
      withCoord = false;
      source = null;
    } else if (phase !== "PRE_START" && !baselineOk) {
      quality = "BASELINE_PENDING";
      reasons.push("baseline_not_verified");
      if (stale) reasons.push("feed_stale");
    } else if (stale) {
      quality = "STALE";
      reasons.push(age! > this.limits.maxAgeMs ? "receipt_stale" : "source_stale");
    } else {
      quality = "LIVE";
      if (skew !== null && skew > this.limits.maxSkewMs) (quality = "INDICATIVE"), reasons.push("pair_skew");
      for (const o of obs) {
        if (o!.confidence === null) continue;
        if (o!.confidence * 10_000n > o!.price * BigInt(this.limits.maxConfBps)) (quality = "INDICATIVE"), reasons.push("confidence");
      }
      if (phase === "PRE_START") reasons.push("pre_start");
    }
    if (phase === "PRE_START") withCoord = false;

    const axis = (i: 0 | 1): MarketAxisV2 => {
      const a = m.assets[i];
      const open = this.baseline.prices?.[i] ?? null;
      if (quality === "VERIFIED_CLOSE" && this.close) {
        const close = this.close.prices[i];
        return {
          asset_id: a.assetId, ticker: a.ticker, feed_id: a.lazerFeedId, exponent: a.exponent,
          open_price: open === null ? null : open.toString(), price: close.toString(), confidence: null, step_ppb: a.cellStepPpb.toString(),
          return_ppb: open === null ? null : String(returnPpbOf(open, close)), coordinate: this.close.xy[i].toString(),
          source_timestamp_us: (m.tEnd * 1_000_000n).toString(), publish_time_us: (m.tEnd * 1_000_000n).toString(), slot: this.close.slot.toString(),
          received_ms: null, age_ms: null,
        };
      }
      const o = obs[i];
      const coord = withCoord && o && open !== null ? coordinateMicro(open, o.price, a.cellStepPpb) : null;
      return {
        asset_id: a.assetId, ticker: a.ticker, feed_id: a.lazerFeedId, exponent: a.exponent,
        open_price: open === null ? null : open.toString(), price: o ? o.price.toString() : null, confidence: o?.confidence?.toString() ?? null,
        step_ppb: a.cellStepPpb.toString(), return_ppb: coord !== null ? String(returnPpbOf(open!, o!.price)) : null,
        coordinate: coord === null ? null : coord.toString(), source_timestamp_us: o ? o.sourceUs.toString() : null,
        publish_time_us: o?.publishUs?.toString() ?? null, slot: null, received_ms: o ? String(o.receivedMs) : null,
        age_ms: o ? Math.max(0, Math.round(nowMs - Number(o.sourceUs / 1000n))) : null,
      };
    };
    const x = axis(0);
    const y = axis(1);
    if (quality === "BASELINE_PENDING" || x.coordinate === null || y.coordinate === null) {
      // Never half a point: both coordinates or neither.
      x.coordinate = y.coordinate = null;
      x.return_ppb = y.return_ppb = null;
    }
    const b = this.baseline;
    return {
      type: "market.tick", schema: MARKET_TICK_SCHEMA, schema_version: MARKET_TICK_VERSION, topic: `market:${m.roundId}`,
      cluster: m.cluster, program_id: m.programId, round_id: m.roundId.toString(), round_pubkey: m.roundPubkey, rules_hash: m.rulesHash,
      epoch, sequence: sequence.toString(),
      timing: { unit: "unix_s", t0: m.t0.toString(), t_lock: m.tLock.toString(), t_end: m.tEnd.toString(), server_time_ms: Math.round(nowMs) },
      x, y, phase, source, quality, quality_reasons: reasons,
      freshness: { max_age_ms: age === null ? null : Math.round(age), pair_skew_ms: skew === null ? null : Math.round(skew), stale },
      baseline: { status: b.status, payload_sha256: b.payloadSha256, evidence_pubkey: b.evidencePubkey, confirmed_slot: b.confirmedSlot?.toString() ?? null },
      close: this.close && quality === "VERIFIED_CLOSE"
        ? { status: "chain_confirmed", payload_sha256: this.close.payloadSha256, evidence_pubkey: this.close.evidencePubkey, confirmed_slot: this.close.slot.toString() }
        : null,
    };
  }
}

/** Rules → exponent per Lazer feed for every asset (the FeedBook filter). */
export const exponentsOf = (rules: RulesV2) => new Map(rules.assets.map((a) => [a.lazerFeedId, a.exponent]));

/** Parse one Pyth Pro streamUpdated message, keeping per-feed confidence and the message publish time. */
export function parseStream(msg: unknown, receivedMs: number): FeedObs[] {
  const m = msg as { type?: string; parsed?: { timestampUs?: string | number; priceFeeds?: Record<string, unknown>[] } };
  if (m?.type !== "streamUpdated" || !Array.isArray(m.parsed?.priceFeeds)) return [];
  let publishUs: bigint | null = null;
  try {
    publishUs = m.parsed.timestampUs !== undefined ? BigInt(m.parsed.timestampUs) : null;
  } catch {
    publishUs = null;
  }
  const out: FeedObs[] = [];
  for (const f of m.parsed.priceFeeds) {
    const id = f.priceFeedId, price = f.price, exp = f.exponent, ts = f.feedUpdateTimestamp, conf = f.confidence;
    if (typeof id !== "number" || typeof exp !== "number") continue;
    if (typeof price !== "string" && typeof price !== "number") continue;
    if (typeof ts !== "string" && typeof ts !== "number") continue;
    try {
      out.push({
        feedId: id, price: BigInt(price), exponent: exp, sourceUs: BigInt(ts), publishUs, receivedMs,
        confidence: typeof conf === "string" || typeof conf === "number" ? BigInt(conf) : null,
      });
    } catch {
      /* malformed number: dropped, never filled in */
    }
  }
  return out;
}

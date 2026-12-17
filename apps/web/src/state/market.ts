// Market view (ORB-UX-001 §5). The orb is drawn only from received ticks.
// No prediction, no random movement; a flat price stays flat.
//
// Client watchdog (same limits as the lab page and the gateway): no tick for
// 1.5 s → STALE (point frozen, age shown); 5 s → UNAVAILABLE (point
// withdrawn). The round clock keeps running from the authoritative times.
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";

export type Watch = "OK" | "STALE" | "UNAVAILABLE";
export const STALE_AFTER_MS = 1_500;
export const UNAVAILABLE_AFTER_MS = 5_000;
const SETTLED = new Set(["CLOSED", "CANCELLED"]);

export function watchdog(tick: MarketTickV2 | null, lastTickAtMs: number, nowMs: number): { watch: Watch; silentMs: number } {
  if (!tick || !lastTickAtMs || SETTLED.has(tick.phase) || tick.quality === "VERIFIED_CLOSE" || tick.quality === "VERIFYING_RESULT") return { watch: "OK", silentMs: 0 };
  const silent = nowMs - lastTickAtMs;
  return { watch: silent > UNAVAILABLE_AFTER_MS ? "UNAVAILABLE" : silent > STALE_AFTER_MS ? "STALE" : "OK", silentMs: silent };
}

export interface OrbView {
  show: boolean;
  x: bigint | null;
  y: bigint | null;
  /** frozen: stale, verifying (t18 freeze) or verified close. */
  mode: "live" | "indicative" | "stale" | "frozen" | "verified" | "none";
  label: string;
  provisional: boolean;
  incident: boolean;
}

export function orbView(t: MarketTickV2 | null, watch: Watch, silentMs: number): OrbView {
  const none = (label: string, incident = false): OrbView => ({ show: false, x: null, y: null, mode: "none", label, provisional: false, incident });
  if (!t) return none("Waiting for the market");
  if (t.baseline.status === "mismatch") return none("Opening price mismatch. Admission stopped; an incident is open.", true);
  if (t.x.coordinate === null || t.y.coordinate === null) {
    return none(t.quality === "UNAVAILABLE" ? "Market data unavailable" : t.phase === "PRE_START" ? "Waiting for the opening price" : "Waiting for a verified opening price");
  }
  if (watch === "UNAVAILABLE" || t.quality === "UNAVAILABLE") return none(`No market data for ${(silentMs / 1000).toFixed(1)} s`);
  const x = BigInt(t.x.coordinate);
  const y = BigInt(t.y.coordinate);
  const provisional = t.baseline.status === "provisional";
  if (t.quality === "VERIFIED_CLOSE" || t.close) return { show: true, x, y, mode: "verified", label: "Verified close", provisional: false, incident: false };
  if (t.quality === "VERIFYING_RESULT" || t.phase === "VERIFYING") return { show: true, x, y, mode: "frozen", label: "Last observation · verifying the close", provisional, incident: false };
  if (watch === "STALE" || t.quality === "STALE" || t.freshness.stale) {
    const age = Math.max(silentMs, t.freshness.max_age_ms ?? 0);
    return { show: true, x, y, mode: "stale", label: `Stale · ${(age / 1000).toFixed(1)} s old`, provisional, incident: false };
  }
  if (t.quality === "INDICATIVE") return { show: true, x, y, mode: "indicative", label: `Indicative · ${t.quality_reasons.join(", ") || "reduced quality"}`, provisional, incident: false };
  return { show: true, x, y, mode: "live", label: provisional ? "Live · provisional opening" : "Live · opening confirmed on chain", provisional, incident: false };
}

/**
 * Bounded interpolation between two KNOWN points: progress in [0,1] over at
 * most `maxMs`. Never extrapolates past the newest point.
 */
export function interpolate(from: { x: number; y: number } | null, to: { x: number; y: number }, elapsedMs: number, maxMs: number): { x: number; y: number } {
  if (!from || maxMs <= 0) return to;
  const p = Math.min(1, Math.max(0, elapsedMs / maxMs));
  return { x: from.x + (to.x - from.x) * p, y: from.y + (to.y - from.y) * p };
}

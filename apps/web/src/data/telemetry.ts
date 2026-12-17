// Client instrumentation (ORB-UX-001 §7). In memory only, never sent
// anywhere, and never containing wallet secrets, session keys, tokens or
// picks (only revisions and timings).
//
// Paint marker for 03 (observable from a headless browser):
//   * performance.mark("orbshot:paint", { detail: { round, seq, epoch } })
//     on the animation frame after an accepted coordinate is drawn;
//   * the board's SVG carries data-painted-round / data-painted-seq;
//   * window.__orbshot.paints[] = { round, seq, epoch, received_ms, painted_ms, t0_ms }.
// All times are wall-clock ms (performance.timeOrigin + performance.now()).

export interface PaintRec { round: string; seq: string; epoch: string; received_ms: number; painted_ms: number; t0_ms: number }
export interface EditRec { round: string; revision: number; sent_ms: number; ack_ms: number | null; ok: boolean; err: string | null; signer: "session" | "owner" }

export interface JoinRec { round: string; offer_id: string; seen_ms: number; via: "stream" | "poll"; left_at_seen_ms: number; quote_ms: number | null; sign_click_ms: number | null; confirmed_ms: number | null; error: string | null }

export const wallNow = () => performance.timeOrigin + performance.now();

class Telemetry {
  firstTick = new Map<string, number>();
  firstPaint = new Map<string, PaintRec>();
  paints: PaintRec[] = [];
  edits: EditRec[] = [];
  joins: JoinRec[] = [];
  /** API failures: method, path (ids only), code, status. No bodies, no tokens. */
  apiErrors: { at: number; path: string; code: string; status: number }[] = [];
  stale: { round: string | null; from_ms: number; to_ms: number | null; state: string }[] = [];
  fps: number | null = null;
  private frames: number[] = [];

  tick(round: string, receivedMs: number) {
    if (!this.firstTick.has(round)) this.firstTick.set(round, receivedMs);
  }

  paint(r: PaintRec) {
    this.paints.push(r);
    if (this.paints.length > 5000) this.paints.splice(0, 1000);
    if (!this.firstPaint.has(r.round)) this.firstPaint.set(r.round, r);
    try {
      performance.mark("orbshot:paint", { detail: { round: r.round, seq: r.seq, epoch: r.epoch } });
      if (performance.getEntriesByName("orbshot:paint").length > 2000) performance.clearMarks("orbshot:paint");
    } catch {
      /* older browsers: the array is enough */
    }
  }

  edit(e: EditRec) {
    this.edits.push(e);
    if (this.edits.length > 2000) this.edits.splice(0, 500);
  }

  watch(state: string, round: string | null) {
    const now = wallNow();
    const open = this.stale[this.stale.length - 1];
    if (open && open.to_ms === null) open.to_ms = now;
    if (state !== "OK") this.stale.push({ round, from_ms: now, to_ms: null, state });
  }

  frame(t: number) {
    this.frames.push(t);
    while (this.frames.length && t - this.frames[0]! > 1000) this.frames.shift();
    this.fps = this.frames.length;
  }

  snapshot() {
    return {
      first_tick: Object.fromEntries(this.firstTick),
      first_paint: Object.fromEntries(this.firstPaint),
      paints: this.paints.length,
      edits: this.edits.slice(-200),
      joins: this.joins.slice(-50),
      api_errors: this.apiErrors.slice(-100),
      stale: this.stale.slice(-50),
      fps: this.fps,
    };
  }
}

export const telemetry = new Telemetry();

declare global {
  interface Window {
    __orbshot?: { paints: PaintRec[]; edits: EditRec[]; snapshot: () => unknown };
  }
}
if (typeof window !== "undefined") {
  window.__orbshot = { paints: telemetry.paints, edits: telemetry.edits, snapshot: () => telemetry.snapshot() };
}

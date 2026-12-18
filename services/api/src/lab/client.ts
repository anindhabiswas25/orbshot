// Browser entry for /lab/orb (bundled by page.ts). Read-only observer.
// Exposes window.__lab with every received tick (receipt and paint times on
// the page's wall clock) for the headless measurement harness.
import { MarketStreamClient, type TickEvent } from "@orbshot/sdk/v2/market-client";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";

type Rec = { seq: string; epoch: string; round: string; via: string; verdict: string; received_ms: number; painted_ms: number | null; phase: string; quality: string; baseline: string; x: string | null; y: string | null; px: string | null; py: string | null; server_time_ms: number };
const lab = ((window as any).__lab = { ticks: [] as Rec[], dropped: 0, watchdog: [] as { state: string; at_ms: number; round: string | null; silent_ms: number }[], reconnects: 0, errors: [] as string[], api: location.origin });
const $ = (id: string) => document.getElementById(id)!;
const set = (id: string, v: unknown) => ($(id).textContent = v === null || v === undefined ? "–" : String(v));
const canvas = $("grid") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const trail: { x: number; y: number }[] = [];
let current: MarketTickV2 | null = null;

// micro-cells -> canvas px. Cell 40 is the centre; X right, Y up; 9 cells across.
const S = canvas.width / 9;
const toPx = (cx: number, cy: number) => ({ x: canvas.width / 2 + (cx / 1e6) * S, y: canvas.height / 2 - (cy / 1e6) * S });

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#223040";
  for (let i = 0; i <= 9; i++) {
    ctx.beginPath(); ctx.moveTo(i * S, 0); ctx.lineTo(i * S, canvas.height); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i * S); ctx.lineTo(canvas.width, i * S); ctx.stroke();
  }
  ctx.fillStyle = "#1a2633";
  ctx.fillRect(4 * S + 1, 4 * S + 1, S - 2, S - 2); // centre cell 40
  if ((($("trace") as HTMLInputElement).checked) && trail.length > 1) {
    ctx.strokeStyle = "rgba(122,167,255,0.6)"; ctx.lineWidth = 2; ctx.beginPath();
    trail.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke(); ctx.lineWidth = 1;
  }
  const t = current;
  if (t && watch !== "UNAVAILABLE" && t.x.coordinate !== null && t.y.coordinate !== null) {
    const p = toPx(Number(t.x.coordinate), Number(t.y.coordinate));
    ctx.fillStyle = watch === "STALE" ? "#f2c14e" : t.quality === "LIVE" ? "#38d39f" : t.quality === "VERIFIED_CLOSE" ? "#7aa7ff" : "#f2c14e";
    ctx.beginPath(); ctx.arc(p.x, p.y, 10, 0, Math.PI * 2); ctx.fill();
  }
}

// Client-side watchdog: when ticks stop arriving at all (gateway or socket
// down) the page itself goes STALE after 1.5 s and UNAVAILABLE (no orb) after
// 5 s, matching the gateway's own feed limits; the round clock keeps running.
let lastTickAt = 0;
let watch: "OK" | "STALE" | "UNAVAILABLE" = "OK";
const SETTLED = new Set(["CLOSED", "CANCELLED", "FINALIZED"]);
setInterval(() => {
  const t = current;
  if (t) {
    const now = Date.now() / 1000;
    const t0 = Number(t.timing.t0), tl = Number(t.timing.t_lock), te = Number(t.timing.t_end);
    set("clock", now < t0 ? `t0 in ${(t0 - now).toFixed(1)} s` : now < tl ? `lock in ${(tl - now).toFixed(1)} s` : now < te ? `close in ${(te - now).toFixed(1)} s` : `t_end +${(now - te).toFixed(1)} s`);
  }
  const silent = lastTickAt ? Date.now() - lastTickAt : 0;
  const next = !t || SETTLED.has(t.phase) || !lastTickAt ? "OK" : silent > 5_000 ? "UNAVAILABLE" : silent > 1_500 ? "STALE" : "OK";
  if (next !== watch) {
    watch = next;
    lab.watchdog.push({ state: next, at_ms: Date.now(), round: t?.round_id ?? null, silent_ms: silent });
    if (next !== "OK") {
      const q = $("quality");
      q.textContent = `${next} · no tick for ${(silent / 1000).toFixed(1)} s`;
      q.className = next;
    } else if (t) render(t);
    log(`watchdog ${next} (silent ${silent} ms)`);
    draw();
  }
}, 250);

function render(t: MarketTickV2) {
  current = t;
  lastTickAt = Date.now();
  set("round", t.round_id); set("phase", t.phase); set("seq", t.sequence); set("epoch", t.epoch.slice(0, 8));
  const q = $("quality"); q.textContent = t.quality + (t.baseline.status === "provisional" ? " · provisional baseline" : ""); q.className = t.quality;
  for (const [k, a] of [["x", t.x], ["y", t.y]] as const) {
    set(`${k}_asset`, `${a.ticker} (#${a.asset_id})`); set(`${k}_feed`, `${a.feed_id} / ${a.exponent}`); set(`${k}_open`, a.open_price);
    set(`${k}_price`, a.price); set(`${k}_ret`, a.return_ppb); set(`${k}_coord`, a.coordinate); set(`${k}_age`, a.age_ms); set(`${k}_ts`, a.source_timestamp_us); set(`${k}_step`, a.step_ppb);
  }
  set("times", `${t.timing.t0} / ${t.timing.t_lock} / ${t.timing.t_end} (${t.timing.unit})`);
  set("srv", new Date(t.timing.server_time_ms).toISOString());
  set("reasons", `${t.source ?? "none"} · ${t.quality_reasons.join(", ") || "–"}`);
  set("fresh", `max age ${t.freshness.max_age_ms ?? "–"} ms · skew ${t.freshness.pair_skew_ms ?? "–"} ms${t.freshness.stale ? " · STALE" : ""}`);
  set("baseline", `${t.baseline.status}${t.baseline.payload_sha256 ? " · sha " + t.baseline.payload_sha256.slice(0, 16) + "…" : ""}${t.baseline.confirmed_slot ? " · slot " + t.baseline.confirmed_slot : ""}`);
  set("close", t.close ? `${t.close.status} · slot ${t.close.confirmed_slot} · sha ${t.close.payload_sha256.slice(0, 16)}…` : "–");
  const ex = (k: string | null) => (k ? `<a target="_blank" rel="noopener" href="https://explorer.solana.com/address/${k}?cluster=devnet">${k.slice(0, 8)}…</a>` : "–");
  $("proof").innerHTML = `<a target="_blank" href="/v2/rounds/${t.round_id}/proof">/v2/rounds/${t.round_id}/proof</a> · round ${ex(t.round_pubkey)} · open ${ex(t.baseline.evidence_pubkey)} · close ${ex(t.close?.evidence_pubkey ?? null)}`;
  if (t.x.coordinate !== null && t.y.coordinate !== null) {
    const p = toPx(Number(t.x.coordinate), Number(t.y.coordinate));
    const last = trail[trail.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) trail.push(p);
  }
  draw();
}

function log(s: string) {
  const el = $("log");
  el.textContent = `${new Date().toISOString().slice(11, 23)} ${s}\n` + (el.textContent ?? "").slice(0, 4000);
}

const client = new MarketStreamClient({
  api: location.origin,
  onTick: (e: TickEvent) => {
    const rec: Rec = {
      seq: e.tick.sequence, epoch: e.tick.epoch, round: e.tick.round_id, via: e.via, verdict: e.verdict, received_ms: e.receivedMs, painted_ms: null,
      phase: e.tick.phase, quality: e.tick.quality, baseline: e.tick.baseline.status, x: e.tick.x.coordinate, y: e.tick.y.coordinate,
      px: e.tick.x.price, py: e.tick.y.price, server_time_ms: e.tick.timing.server_time_ms,
    };
    lab.ticks.push(rec);
    if (lab.ticks.length > 20000) {
      // Bounded buffer; `dropped` keeps absolute indices stable for readers.
      lab.ticks.splice(0, 5000);
      lab.dropped += 5000;
    }
    if (e.verdict !== "accepted" && e.verdict !== "epoch_reset") return;
    if (trail.length && current && current.round_id !== e.tick.round_id) trail.length = 0;
    render(e.tick);
    // Paint time: the frame after the DOM/canvas update.
    requestAnimationFrame(() => (rec.painted_ms = performance.timeOrigin + performance.now()));
  },
  onStatus: (s) => {
    lab.reconnects = s.reconnects;
    set("reconnects", s.reconnects); set("socket", s.state);
    if (s.roundId) set("round", s.roundId);
    if (s.lastError) lab.errors.push(s.lastError);
    log(`socket ${s.state} round ${s.roundId ?? "–"}`);
  },
});
(window as any).__labClient = client;
client.start();
draw();

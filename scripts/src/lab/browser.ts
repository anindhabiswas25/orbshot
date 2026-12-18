// Headless browser capture of the lab observer page (ORB-LAB-001 §C, gate L1).
//
//   tsx src/lab/browser.ts --out DIR [--minutes 90] [--api http://127.0.0.1:8090]
//
// Starts headless Chrome (CDP over a local debugging port), opens /lab/orb in
// a desktop and a mobile viewport, and every second appends the page's new
// tick records (window.__lab.ticks: receipt time, requestAnimationFrame paint
// time, phase, quality, coordinates) to ticks-browser-<view>.jsonl. Takes
// screenshots of live play (first LIVE tick with a coordinate per round, up to
// a few rounds) and of a verified close. Stops after --minutes or when
// DIR/stop exists. Read-only: no wallet, no token.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const OUT = resolve(arg("--out", "var/lab/browser"));
const API = arg("--api", process.env.ORB_LAB_API ?? "http://127.0.0.1:8090").replace(/\/$/, "");
const MINUTES = Number(arg("--minutes", "90"));
const PORT = Number(arg("--port", "9333"));
const CHROME = arg("--chrome", "/usr/bin/google-chrome");
mkdirSync(join(OUT, "screenshots"), { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "orb-lab-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows", "about:blank",
], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));

class Cdp {
  private id = 0;
  private wait = new Map<number, (v: any) => void>();
  constructor(private ws: WebSocket) {
    ws.on("message", (m) => {
      const j = JSON.parse(String(m));
      if (j.id && this.wait.has(j.id)) {
        this.wait.get(j.id)!(j);
        this.wait.delete(j.id);
      }
    });
  }
  static async open(url: string) {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
    return new Cdp(ws);
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => this.wait.set(id, (j) => r(j.result ?? { error: j.error })));
  }
  async eval<T>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    return r?.result?.value as T;
  }
  close() {
    this.ws.close();
  }
}

let browserCdp: Cdp | null = null;
/** Each page in its own window: a background tab gets no animation frames, so no paint times. */
async function newPage(): Promise<Cdp> {
  for (let i = 0; i < 50 && !browserCdp; i++) {
    try {
      const v: any = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      browserCdp = await Cdp.open(v.webSocketDebuggerUrl);
    } catch {
      await sleep(200);
    }
  }
  if (!browserCdp) throw new Error("chrome debugging port not reachable");
  const { targetId } = await browserCdp.send("Target.createTarget", { url: "about:blank", newWindow: true });
  const page = await Cdp.open(`ws://127.0.0.1:${PORT}/devtools/page/${targetId}`);
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return page;
}

const views = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
} as const;
const pages: Record<string, { cdp: Cdp; seen: number; shots: Set<string>; closeShot: Set<string>; degradedShots: Set<string> }> = {};
for (const [name, m] of Object.entries(views)) {
  const cdp = await newPage();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", m);
  if (m.mobile) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp.send("Page.navigate", { url: `${API}/lab/orb` });
  pages[name] = { cdp, seen: 0, shots: new Set(), closeShot: new Set(), degradedShots: new Set<string>() };
}
const ua = await pages.desktop!.cdp.eval<string>("navigator.userAgent");
writeFileSync(join(OUT, "browser-meta.json"), JSON.stringify({ chrome: CHROME, user_agent: ua, views, url: `${API}/lab/orb`, started_at: new Date().toISOString() }, null, 2));
log({ step: "browser_started", ua, url: `${API}/lab/orb` });

async function shot(name: string, file: string) {
  const r = await pages[name]!.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  if (r?.data) writeFileSync(join(OUT, "screenshots", file), Buffer.from(r.data, "base64"));
}

const end = Date.now() + MINUTES * 60_000;
let liveShots = 0;
while (Date.now() < end && !existsSync(join(OUT, "stop"))) {
  for (const [name, p] of Object.entries(pages)) {
    const recs = await p.cdp.eval<any[]>(`(window.__lab ? window.__lab.ticks.slice(Math.max(0, ${p.seen} - (window.__lab.dropped || 0))) : [])`).catch(() => []);
    // painted_ms is filled on the next animation frame: keep the last record back until it is painted.
    const ready = (recs ?? []).filter((r, i, a) => r.painted_ms !== null || i < a.length - 1);
    for (const r of ready) appendFileSync(join(OUT, `ticks-browser-${name}.jsonl`), JSON.stringify(r) + "\n");
    p.seen += ready.length;
    const meta = await p.cdp.eval<{ reconnects: number; errors: string[]; watchdog: { state: string; at_ms: number; round: string | null; silent_ms: number }[] }>("window.__lab ? { reconnects: window.__lab.reconnects, errors: window.__lab.errors.slice(-5), watchdog: window.__lab.watchdog || [] } : null").catch(() => null);
    // Degraded states: the gateway's own STALE/UNAVAILABLE ticks and the page
    // watchdog (no ticks at all). One screenshot per kind per round, at most 4.
    const degraded = ready.find((r) => r.quality === "STALE" || r.quality === "UNAVAILABLE");
    const wd = meta?.watchdog?.[meta.watchdog.length - 1];
    for (const [kind, round] of [[degraded ? `tick-${degraded.quality}` : null, degraded?.round], [wd && wd.state !== "OK" ? `watchdog-${wd.state}` : null, wd?.round]] as const) {
      if (!kind || p.degradedShots.has(`${kind}:${round}`) || p.degradedShots.size >= 4) continue;
      p.degradedShots.add(`${kind}:${round}`);
      await shot(name, `${name}-${kind}-round${round}.png`);
      log({ step: "screenshot", view: name, kind, round });
    }
    if (meta?.watchdog?.length) writeFileSync(join(OUT, `watchdog-${name}.json`), JSON.stringify(meta.watchdog));
    const last = ready[ready.length - 1];
    if (last && last.x !== null && last.quality === "LIVE" && !p.shots.has(last.round) && liveShots < 6) {
      p.shots.add(last.round);
      liveShots++;
      await shot(name, `${name}-live-round${last.round}-seq${last.seq}.png`);
      log({ step: "screenshot", view: name, kind: "live", round: last.round, seq: last.seq });
    }
    if (last && last.quality === "VERIFIED_CLOSE" && !p.closeShot.has(last.round) && p.closeShot.size < 2) {
      p.closeShot.add(last.round);
      await shot(name, `${name}-verified-close-round${last.round}.png`);
      log({ step: "screenshot", view: name, kind: "verified_close", round: last.round });
    }
    if (meta) writeFileSync(join(OUT, `browser-status-${name}.json`), JSON.stringify(meta));
  }
  await sleep(1000);
}
for (const p of Object.values(pages)) p.cdp.close();
(browserCdp as Cdp | null)?.close();
chrome.kill("SIGTERM");
await sleep(500);
rmSync(profile, { recursive: true, force: true });
log({ step: "browser_stopped" });
process.exit(0);

// Prometheus metrics for the market gateway (PRD §14.4): tick rate, displayed
// tick age, feed quality, resubscribes and publish staleness. Loopback only.
import { createServer, type Server } from "node:http";
import { Counter, Gauge, Registry, collectDefaultMetrics } from "prom-client";

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "orbshot_gateway_" });
const registers = [registry];

const QUALITIES = ["BASELINE_PENDING", "LIVE", "INDICATIVE", "STALE", "VERIFYING_RESULT", "VERIFIED_CLOSE", "UNAVAILABLE"] as const;
const SOURCES = ["pyth_pro", "magicblock_er", "signed_close"] as const;
const PHASES = ["pre_start", "active", "locked", "ended"] as const;

export const ticksPublished = new Counter({ name: "orbshot_market_ticks_published_total", help: "Market ticks published", registers });
export const resubscribes = new Counter({ name: "orbshot_market_resubscribes_total", help: "ER feed resubscribes by the watchdog", registers });
export const publishFailures = new Counter({ name: "orbshot_market_publish_failures_total", help: "Failed publishes", registers });
export const pythMessages = new Counter({ name: "orbshot_market_pyth_stream_messages_total", help: "Pyth Pro stream updates received for the followed round", registers });
const sourceAge = new Gauge({
  name: "orbshot_market_source_age_ms",
  help: "Source age (now - feedUpdateTimestamp) of each axis in the last published tick; absent when the source has no timestamp",
  labelNames: ["axis"],
  registers,
});
const sourceG = new Gauge({ name: "orbshot_market_source", help: "Source of the last published tick (one-hot)", labelNames: ["source"], registers });
const pairSkew = new Gauge({ name: "orbshot_market_pair_skew_ms", help: "Source-time skew between the two axes of the last tick", registers });
const tickAge = new Gauge({ name: "orbshot_market_tick_age_ms", help: "Age of each axis in the last published tick", labelNames: ["axis"], registers });
const qualityG = new Gauge({ name: "orbshot_market_quality", help: "Current feed quality (one-hot)", labelNames: ["quality"], registers });
const phaseG = new Gauge({ name: "orbshot_market_phase", help: "Current orb phase (one-hot; none while idle)", labelNames: ["phase"], registers });

let lastPublishMs = 0;
let following = false;
type TickLike = {
  x: { age_ms: number; source_age_ms: number | null };
  y: { age_ms: number; source_age_ms: number | null };
  source: string;
  pair_skew_ms: number | null;
};
export function published(t: TickLike, now = Date.now()) {
  ticksPublished.inc();
  tickAge.set({ axis: "x" }, t.x.age_ms);
  tickAge.set({ axis: "y" }, t.y.age_ms);
  for (const [axis, a] of [["x", t.x], ["y", t.y]] as const) {
    if (a.source_age_ms === null) sourceAge.remove({ axis });
    else sourceAge.set({ axis }, a.source_age_ms);
  }
  for (const s of SOURCES) sourceG.set({ source: s }, t.source === s ? 1 : 0);
  if (t.pair_skew_ms === null) pairSkew.reset();
  else pairSkew.set(t.pair_skew_ms);
  lastPublishMs = now;
}
export function status(s: { quality: string; phase: string } | null) {
  following = s !== null;
  for (const q of QUALITIES) qualityG.set({ quality: q }, s?.quality === q ? 1 : 0);
  for (const p of PHASES) phaseG.set({ phase: p }, s?.phase === p ? 1 : 0);
}
new Gauge({
  name: "orbshot_market_seconds_since_publish",
  help: "Seconds since the last published tick (0 while not following a round)",
  registers,
  collect() {
    this.set(following && lastPublishMs ? (Date.now() - lastPublishMs) / 1000 : 0);
  },
});

export function serveMetrics(port: number, host = "127.0.0.1"): Server {
  const server = createServer(async (req, res) => {
    if (req.url !== "/metrics") {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("content-type", registry.contentType);
    res.end(await registry.metrics());
  });
  server.on("error", (e) => console.error(JSON.stringify({ step: "metrics_unavailable", port, error: (e as Error).message })));
  return server.listen(port, host);
}

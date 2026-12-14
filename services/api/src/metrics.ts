// Prometheus metrics for the API (PRD §14.4): request rate/latency by route
// template, WebSocket connections, queue depth and forced closes. Served on a
// separate loopback port, never on the public listener. Labels are route
// templates and close codes only: no wallets, IPs or round contents.
import { createServer, type Server } from "node:http";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "orbshot_api_" });
const registers = [registry];

export const httpRequests = new Counter({
  name: "orbshot_http_requests_total",
  help: "HTTP requests by route template, method and status",
  labelNames: ["route", "method", "status"],
  registers,
});
export const httpSeconds = new Histogram({
  name: "orbshot_http_request_seconds",
  help: "HTTP request latency by route template",
  labelNames: ["route"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers,
});
export const wsForcedCloses = new Counter({
  name: "orbshot_ws_forced_closes_total",
  help: "Server-initiated WebSocket closes by code (1008 limits/protocol, 1013 slow consumer, 1001 heartbeat/shutdown)",
  labelNames: ["code"],
  registers,
});
export const wsRefused = new Counter({ name: "orbshot_ws_refused_total", help: "Connections refused by the per-IP limit", registers });
export const wsDroppedTicks = new Counter({
  name: "orbshot_ws_superseded_ticks_total",
  help: "Queued market ticks replaced by a newer tick for a slow client",
  registers,
});

/** What the hub exposes to scrape-time gauges (one hub per process). */
export interface HubStats {
  clientCount: number;
  queueDepths(): number[];
}
let hub: HubStats | null = null;
export const observeHub = (h: HubStats) => (hub = h);

new Gauge({
  name: "orbshot_ws_clients",
  help: "Connected WebSocket clients",
  registers,
  collect() {
    this.set(hub?.clientCount ?? 0);
  },
});
new Gauge({
  name: "orbshot_ws_queue_depth_max",
  help: "Deepest per-client send queue",
  registers,
  collect() {
    this.set(Math.max(0, ...(hub?.queueDepths() ?? [])));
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

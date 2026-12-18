// Lab-only fault injection for ORB-LAB-001 §B/L5 "a feed stops": a local
// WebSocket relay between the market gateway and Pyth Pro. Frames pass
// through unchanged in both directions; GET /pause?ms=N drops every
// upstream→gateway frame for N ms while both connections stay open, so the
// running gateway sees its feeds stop (STALE, then UNAVAILABLE) and recover,
// with no fault hook in production code.
//
//   tsx src/lab/pyth-relay.ts [--port 9478]
//   PYTH_STREAM_URLS=ws://127.0.0.1:9478/v1/stream/0,ws://127.0.0.1:9478/v1/stream/1 scripts/lab/lab-local.sh restart-gateway
//
// The Authorization header is forwarded to the upstream and never logged.
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 9478);
const UPSTREAM = ["wss://pyth-lazer-0.dourolabs.app/v1/stream", "wss://pyth-lazer-1.dourolabs.app/v1/stream", "wss://pyth-lazer-2.dourolabs.app/v1/stream"];
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "pyth-relay", ...o }));

let pausedUntil = 0;
let dropped = 0;
let forwarded = 0;
let clients = 0;

const server = createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://relay");
  if (u.pathname === "/pause") {
    const ms = Math.max(0, Math.min(60_000, Number(u.searchParams.get("ms") ?? 0)));
    pausedUntil = Date.now() + ms;
    log({ step: "pause", ms, until: new Date(pausedUntil).toISOString() });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ paused_ms: ms, until_ms: pausedUntil }));
    return;
  }
  if (u.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ clients, forwarded, dropped, paused: Date.now() < pausedUntil }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const m = /^\/v1\/stream\/(\d)$/.exec(req.url ?? "");
  const target = m ? UPSTREAM[Number(m[1])] : undefined;
  const auth = req.headers.authorization;
  if (!target || !auth) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (down) => {
    clients++;
    const up = new WebSocket(target, { headers: { Authorization: auth }, handshakeTimeout: 10_000 });
    const pending: (Buffer | string)[] = [];
    up.on("open", () => {
      for (const f of pending.splice(0)) up.send(f);
      log({ step: "upstream_open", upstream: target });
    });
    down.on("message", (data, isBinary) => {
      const f = isBinary ? (data as Buffer) : data.toString();
      if (up.readyState === WebSocket.OPEN) up.send(f);
      else pending.push(f);
    });
    up.on("message", (data, isBinary) => {
      if (Date.now() < pausedUntil) {
        dropped++;
        return;
      }
      forwarded++;
      if (down.readyState === WebSocket.OPEN) down.send(isBinary ? data : data.toString());
    });
    const close = () => {
      if (up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING) up.terminate();
      if (down.readyState === WebSocket.OPEN) down.close();
    };
    up.on("close", close);
    up.on("error", (e) => {
      log({ step: "upstream_error", message: e.message });
      close();
    });
    down.on("close", () => {
      clients--;
      close();
    });
  });
});

server.listen(port, "127.0.0.1", () => log({ step: "listening", port }));

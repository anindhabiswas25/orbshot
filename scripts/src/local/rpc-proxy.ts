// JSON-RPC pass-through in front of the local base validator, for the
// "unavailable RPC" drill (ORB-QA-003 §2). Loopback only.
//
//   tsx src/local/rpc-proxy.ts [--port 8898] [--upstream http://127.0.0.1:8899]
//   POST /__fault?ms=20000   every request fails (connection reset) for ms
//   GET  /__status           counters
import { createServer, request } from "node:http";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const PORT = Number(arg("--port", "8898"));
const UP = new URL(arg("--upstream", "http://127.0.0.1:8899"));
let downUntil = 0;
const stats = { forwarded: 0, refused: 0, faults: [] as { at: string; ms: number }[] };

createServer((req, res) => {
  const host = (req.headers.host ?? "").split(":")[0];
  if (host !== "127.0.0.1" && host !== "localhost") return res.writeHead(403).end();
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname === "/__fault" && req.method === "POST") {
    const ms = Number(u.searchParams.get("ms") ?? "0");
    downUntil = Date.now() + ms;
    stats.faults.push({ at: new Date().toISOString(), ms });
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ down_until: downUntil }));
  }
  if (u.pathname === "/__status") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...stats, down: Date.now() < downUntil }));
  if (Date.now() < downUntil) {
    stats.refused++;
    req.socket.destroy(); // as an unreachable provider: the connection drops
    return;
  }
  stats.forwarded++;
  const up = request({ host: UP.hostname, port: UP.port, path: req.url, method: req.method, headers: { ...req.headers, host: UP.host } }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", () => res.writeHead(502).end());
  req.pipe(up);
}).listen(PORT, "127.0.0.1", () => console.log(JSON.stringify({ svc: "rpc-proxy", port: PORT, upstream: UP.href })));

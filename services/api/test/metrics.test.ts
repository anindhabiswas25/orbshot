// /metrics: route templates (never raw paths), WebSocket gauges, loopback only.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Keypair } from "@solana/web3.js";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { serveMetrics } from "../src/metrics.ts";
import { config, FakeChain, hasDb, testDb } from "./helpers.ts";

let db: Db;
let app: FastifyInstance;
before(async () => {
  if (!hasDb) return;
  db = await testDb();
  ({ app } = await buildApp(db, new FakeChain(), config()));
});
after(async () => {
  await app?.close();
  await db?.end();
});

test("request metrics by route template; ws gauges; no raw paths or wallets", { skip: !hasDb }, async () => {
  const wallet = Keypair.generate().publicKey.toBase58();
  await app.inject({ method: "GET", url: "/v1/config" });
  await app.inject({ method: "GET", url: `/v1/wallets/${wallet}/entries` });
  await app.inject({ method: "GET", url: "/no/such/route" });

  const server = serveMetrics(0);
  await new Promise((r) => server.once("listening", r));
  const { address, port } = server.address() as AddressInfo;
  assert.equal(address, "127.0.0.1");
  const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  server.close();

  assert.match(text, /orbshot_http_requests_total\{route="\/v1\/config",method="GET",status="200"\} 1/);
  assert.match(text, /orbshot_http_requests_total\{route="\/v1\/wallets\/:wallet\/entries",method="GET",status="\d+"\} 1/);
  assert.match(text, /orbshot_http_requests_total\{route="unmatched",method="GET",status="404"\} 1/);
  assert.match(text, /^orbshot_ws_clients 0$/m);
  assert.match(text, /^orbshot_ws_queue_depth_max 0$/m);
  assert.ok(!text.includes(wallet), "raw path with a wallet leaked into labels");
});

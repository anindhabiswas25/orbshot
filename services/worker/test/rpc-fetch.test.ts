// A hung RPC request must fail within the deadline instead of stalling a tick.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { Connection } from "@solana/web3.js";

test("worker RPC requests time out (hung server)", async () => {
  process.env.RPC_TIMEOUT_MS = "300";
  const { timedFetch } = await import("../src/rpc-fetch.ts");
  const server = createServer(() => undefined); // accepts, never answers
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const conn = new Connection(`http://127.0.0.1:${port}`, { commitment: "confirmed", fetch: timedFetch, disableRetryOnRateLimit: true });
  const t = Date.now();
  await assert.rejects(conn.getSignatureStatuses(["1111111111111111111111111111111111111111111111111111111111111111"]));
  assert.ok(Date.now() - t < 3_000, `rejected after ${Date.now() - t} ms`);
  server.closeAllConnections();
  server.close();
});

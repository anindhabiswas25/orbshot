// DEVNET LAB ONLY (ORB-LAB-001 §B): read-only observer page at /lab/orb.
// Registered only when the API resolved the lab profile (chain-pinned);
// excluded from production images. No wallet, no token, no private topic:
// it reads the same public market stream the UI will use (SDK
// MarketStreamClient) and draws only what the ticks carry.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";

let bundle: string | null = null;
async function build(): Promise<string> {
  if (bundle) return bundle;
  // esbuild ships with tsx (the services' runtime); bundle the browser entry on first request.
  const esbuild = createRequire(createRequire(import.meta.url).resolve("tsx/package.json"))("esbuild") as { build(o: Record<string, unknown>): Promise<{ outputFiles: { text: string }[] }> };
  const out = await esbuild.build({
    entryPoints: [new URL("./client.ts", import.meta.url).pathname],
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, minify: false, sourcemap: false,
  });
  const text = out.outputFiles[0]!.text;
  bundle = text;
  return text;
}

export async function registerLabPage(app: FastifyInstance, o: { key: { cluster: string; programId: string }; deployment: { name: string; elfSha256: string } }) {
  const html = readFileSync(new URL("./orb.html", import.meta.url), "utf8")
    .replace("%DEPLOYMENT%", o.deployment.name)
    .replace("%PROGRAM%", o.key.programId)
    .replace("%CLUSTER%", o.key.cluster)
    .replace("%ELF%", o.deployment.elfSha256.slice(0, 16));
  app.get("/lab/orb", async (_req, reply) => reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(html));
  app.get("/lab/orb.js", async (_req, reply) => reply.type("text/javascript; charset=utf-8").header("cache-control", "no-store").send(await build()));
}

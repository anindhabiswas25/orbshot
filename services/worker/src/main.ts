// Worker process: coordinator, evidence, indexer and reconciler loops.
// Safe to run several copies (job leases + on-chain idempotency) and safe to
// kill at any instant (state is rebuilt from chain and tx_attempts).
import { PublicKey } from "@solana/web3.js";
import { randomUUID } from "node:crypto";
import { Chain, loadConfig } from "./chain.ts";
import { Coordinator } from "./coordinator.ts";
import { connect, migrate } from "./db.ts";
import { Indexer } from "./indexer.ts";
import { Per } from "./per.ts";
import { Reconciler } from "./reconciler.ts";
import { logLine } from "./redact.ts";
import { registerStateMetrics, serveMetrics } from "./metrics.ts";

const log = (o: Record<string, unknown>) => console.log(logLine(o));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cfg = loadConfig();
const chain = new Chain(cfg);
// Cluster, programs and keys first: nothing touches the DB on a wrong cluster.
log({ step: "preflight", ...(await chain.preflight()), autoCreate: cfg.autoCreate, autoClaim: cfg.autoClaim, execute: cfg.execute });
const db = connect();
await migrate(db);

const owner = `${process.pid}-${randomUUID().slice(0, 8)}`;
const per = new Per(cfg.teeUrl, cfg.keeper, cfg.permissionProgram);
const coordinator = new Coordinator(db, chain, per, owner);
const indexer = new Indexer(db, chain);
const reconciler = new Reconciler(db, chain);
registerStateMetrics(db, chain);
const metricsPort = Number(process.env.WORKER_METRICS_PORT ?? 9464);
const metricsServer = metricsPort ? serveMetrics(metricsPort, process.env.WORKER_METRICS_HOST || "127.0.0.1") : null;
await coordinator.rescan();
// Touched-round sets live in memory, so (re)project every round from its
// accounts at startup and periodically (PRD §11.3): a crash between event
// ingestion and projection can't leave a stale row behind.
// It runs in its own loop so the keeper never waits on it after a restart.
const projectAll = async () => indexer.projectTouched((await chain.allRounds()).map((r) => r.pubkey.toBase58()));

let stopping = false;
let wake: () => void = () => {};
const stopped = new Promise<void>((r) => (wake = r));
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    stopping = true;
    wake(); // interrupt every loop's sleep
    log({ step: "stopping", signal: sig });
  });
/** Sleep that ends early on shutdown. */
const pause = (ms: number) => Promise.race([sleep(ms), stopped]);

async function loop(
  name: string,
  everyMs: number | (() => number),
  fn: () => Promise<unknown>,
  sleepFor: (ms: number) => Promise<unknown> = pause,
) {
  while (!stopping) {
    const start = Date.now();
    try {
      await fn();
    } catch (e) {
      log({ step: "loop_error", loop: name, error: String((e as Error).message ?? e).slice(0, 300) });
    }
    const ms = typeof everyMs === "function" ? everyMs() : everyMs;
    await sleepFor(Math.max(0, ms - (Date.now() - start)));
  }
}

let ticks = 0;
await Promise.all([
  loop(
    "coordinator",
    () => coordinator.nextDelayMs(Number(process.env.KEEPER_TICK_MS ?? 750)),
    async () => {
      await coordinator.tick();
      if (++ticks % 80 === 0) await coordinator.rescan();
    },
    (ms) => coordinator.sleep(ms, stopped),
  ),
  loop("indexer", 3000, async () => {
    const n = await indexer.backfill();
    const projected = await indexer.projectTouched(coordinator.tracked);
    if (n) log({ step: "indexed", events: n, projected });
  }),
  loop("finality", 20_000, async () => {
    const r = await indexer.finality();
    if (r.finalized || r.rolledBack) log({ step: "finality", ...r });
  }),
  loop("full_projection", 300_000, async () => log({ step: "projected_all", rounds: await projectAll() })),
  loop("reconciler", 30_000, async () => {
    const now = coordinator.lastClocks.base || Math.floor(Date.now() / 1000);
    for (const k of coordinator.tracked) await reconciler.checkRound(new PublicKey(k), now);
    await reconciler.checkBalances();
  }),
]);
metricsServer?.close();
await db.end();
log({ step: "stopped" });
// Losing sleep timers and RPC sockets would otherwise hold the process open.
process.exit(0);

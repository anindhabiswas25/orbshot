// orbshot-core worker entry point (ORB-ENG-004). Separate from the v1
// Anchor coordinator so the legacy devnet stays untouched.
//
//   ORBSHOT_V2_PROGRAM_ID   orbshot-core program id
//   SOLANA_RPC_URL          base RPC
//   KEEPER_KEYPAIR          fee payer / keeper (JSON secret key file)
//   ADMISSION_KEYPAIR       admission grant signer (separate identity, §9)
//   WORKER_ID               leader identity (default host:pid)
//   PYTH_API_KEY            Pyth Pro token (required: boundary price proofs)
//   PYTH_SIGNED_PRICE_URL   Pyth Pro price endpoint (default: public Lazer URL)
//   PYTH_SIGNER_REGISTRY    Pyth storage account (trusted signers, treasury)
//   PROOF_DIR               content-addressed proof archive root
//   MAGIC_TEE_RPC_URL       MagicBlock TEE (PER) endpoint (required: sealing private records)
//   MAGIC_PERMISSION_PROGRAM_ID  MagicBlock ACL program
//   WORKER_METRICS_PORT     Prometheus /metrics (default 9466; 0 disables), WORKER_METRICS_HOST
//
// Both external paths are required: a worker without them could not finish
// a round, so it refuses to start rather than leave rounds to time out.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { assertProductionTarget, CoreReader, requestedProfile, type PlanPolicy } from "@orbshot/sdk/v2";
import { connect, migrate } from "../db.ts";
import { timedFetch } from "../rpc-fetch.ts";
import { ProofArchive } from "../archive.ts";
import { serveMetrics } from "../metrics.ts";
import { releaseLease } from "./arena.ts";
import { Keeper } from "./keeper.ts";
import { registerV2Metrics, ticks } from "./metrics.ts";
import { oracleRoute, perNet, permissionRoute } from "./routes.ts";
import { schedulerTick } from "./scheduler.ts";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`${k} is required`);
  return v;
};
const kp = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));

const programId = new PublicKey(env("ORBSHOT_V2_PROGRAM_ID"));
const rpc = env("SOLANA_RPC_URL");
const conn = new Connection(rpc, { commitment: "confirmed", fetch: timedFetch });
const fin = new Connection(rpc, { commitment: "finalized", fetch: timedFetch });
const db = connect();
await migrate(db);
const cluster = await conn.getGenesisHash();
// ORB-LAB-001 §A.4: exactly one profile, verified against the chain before any signing.
let policy: PlanPolicy = {};
let lab: { officialRoundFor(hw: bigint): bigint } | undefined;
let profileLabel = "production";
if (requestedProfile(process.env) === "lab") {
  const labMod = await import("@orbshot/sdk/v2/lab"); // absent from production images
  const p = await labMod.resolveLabProfile(process.env, labMod.connectionProbe(conn), programId.toBase58());
  policy = p.policy;
  lab = p;
  profileLabel = `lab:${p.deployment.name}`;
} else assertProductionTarget(cluster, programId.toBase58(), process.env.ORB_NETWORK);
console.log(JSON.stringify({ step: "worker_v2_profile", profile: profileLabel, cluster, program: programId.toBase58() }));
const reader = new CoreReader(conn, programId);
const payer = kp(env("KEEPER_KEYPAIR"));
const oracle = oracleRoute({
  conn, db, cluster, programId,
  pyth: { cfg: { pythUrl: env("PYTH_SIGNED_PRICE_URL", "https://pyth-lazer.dourolabs.app/v1/price"), pythKey: env("PYTH_API_KEY") } },
  pythStorage: new PublicKey(env("PYTH_SIGNER_REGISTRY", "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL")),
  archive: new ProofArchive(env("PROOF_DIR")),
});
const acl = new PublicKey(env("MAGIC_PERMISSION_PROGRAM_ID", "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1"));
const per = perNet(env("MAGIC_TEE_RPC_URL"), payer, acl);
const keeper = new Keeper(db, reader, conn, { cluster, programId, payer, policy }, { oracle, perNet: per, permissions: permissionRoute(per, acl) });
// Paid offers only while the V2 market gateway is ready (fresh status row).
const marketReady = async () => {
  const r = (await db.query(`select ready, reasons, extract(epoch from (now() - updated_at)) * 1000 as age_ms from market_gateway_status where cluster=$1 and program_id=$2`, [cluster, programId.toBase58()])).rows[0];
  if (!r) return { ready: false, reason: "gateway status missing" };
  if (Number(r.age_ms) > Number(env("MARKET_READY_MAX_AGE_MS", "5000"))) return { ready: false, reason: "gateway status stale" };
  return r.ready ? { ready: true, reason: null } : { ready: false, reason: (r.reasons as string[]).join(",") };
};
const deps = {
  db, key: { cluster, programId: programId.toBase58() }, leader: env("WORKER_ID", `${hostname()}:${process.pid}`), reader, leaseMs: Number(env("WORKER_LEASE_MS", "60000")),
  finalizedReader: new CoreReader(fin, programId), keeper, admission: kp(env("ADMISSION_KEYPAIR")),
  // Defaults are the measured p99 stage times (scripts/src/timing-budget.ts,
  // devnet lab keeper attempts, 2026-12-18) and the fastest mainnet slot
  // sample (0.211 s). Summed sequentially they need ~684 slots against a
  // 300-slot ORE board, so a production worker admits nothing until the
  // critical path is shortened: it fails closed (ORE_WINDOW_UNSAFE).
  budget: {
    sealS: Number(env("BUDGET_SEAL_S", "3.57")),
    preparationS: Number(env("BUDGET_PREP_S", "36.3")), marketFinalizeS: Number(env("BUDGET_FINALIZE_S", "48.8")), mappingReadyS: Number(env("BUDGET_MAPPING_S", "11.2")),
    deployBatchS: Number(env("BUDGET_DEPLOY_S", "4.7")), retryAllowanceS: Number(env("BUDGET_RETRY_S", "5.3")), fastSlotS: Number(env("FAST_SLOT_S", "0.211")),
    contentionPerWalletS: Number(env("BUDGET_CONTENTION_S", "0")),
    guardSlots: BigInt(env("GUARD_SLOTS", "8")),
  },
  lab,
  marketReady: env("REQUIRE_MARKET_READY", "true") === "true" ? marketReady : undefined,
  seats: process.env.ARENA_SEATS ? Number(process.env.ARENA_SEATS) : undefined,
};

registerV2Metrics(db, deps.key);
// 9466: distinct from the v1 worker (9464) and API (9465), which may run on the same host.
const metricsPort = Number(process.env.WORKER_METRICS_PORT ?? 9466);
const metricsServer = metricsPort ? serveMetrics(metricsPort, process.env.WORKER_METRICS_HOST || "127.0.0.1") : null;

let stop = false;
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => (stop = true));
while (!stop) {
  try {
    const out = await schedulerTick(deps);
    ticks.inc({ outcome: out.kind });
    console.log(JSON.stringify({ at: new Date().toISOString(), ...out }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  } catch (e) {
    ticks.inc({ outcome: "error" });
    console.error(JSON.stringify({ error: (e as Error).message.slice(0, 300) }));
  }
  await new Promise((r) => setTimeout(r, 1000));
}
// Hand the lease back on a clean stop so a restarted worker leads at once
// (the lease is long enough to cover a slow confirmation).
await releaseLease(db, deps.key, deps.leader).catch(() => undefined);
metricsServer?.close();
await db.end();

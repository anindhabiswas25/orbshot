// market-gateway process (PRD §11.4): follows the active round on base,
// subscribes to its two ER price accounts, and publishes contract MarketTicks
// to Postgres (market_latest for REST/resync) and NOTIFY orb_market (the API
// fans out to WebSocket clients). It never determines a winner.
import { Connection, PublicKey } from "@solana/web3.js";
import type { ChainPhase } from "@orbshot/sdk";
import { getConfigPda, getRoundPda, getRulesPda, orbshotProgram } from "@orbshot/sdk/client";
import { connect } from "./db.ts";
import { ChainClock } from "./clock.ts";
import { Orb, type AxisConfig, type RoundView } from "./orb.ts";
import { Publisher } from "./publish.ts";
import * as metrics from "./metrics.ts";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const env = (k: string, d?: string) => {
  const v = process.env[k] || d;
  if (v === undefined) throw new Error(`${k} is required`);
  return v;
};
if ((process.env.ORB_NETWORK ?? "devnet") !== "devnet") throw new Error("ORB_NETWORK must be devnet");
const rpcUrl = env("SOLANA_RPC_URL");
if (/mainnet/i.test(rpcUrl)) throw new Error("refusing a mainnet RPC URL");
const ROUND_POLL_MS = Number(env("GATEWAY_ROUND_POLL_MS", "1000"));
const PUBLISH_MS = Number(env("GATEWAY_PUBLISH_MS", "100"));
/** No update on either axis for this long: drop the ER connection and resubscribe. */
const WATCHDOG_MS = Number(env("GATEWAY_WATCHDOG_MS", "5000"));

const base = new Connection(rpcUrl, "confirmed");
if ((await base.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("SOLANA_RPC_URL is not devnet");
const program = orbshotProgram(base);
const clock = new ChainClock(base);
const db = connect();
const pub = new Publisher(db);
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));

const erHttp = env("MAGIC_ER_RPC_URL", "https://devnet.magicblock.app");
const erWs = env("MAGIC_ER_WS_URL", "wss://devnet.magicblock.app");

const statusName = (s: Record<string, unknown>) => Object.keys(s)[0]!.toLowerCase() as ChainPhase;
const rulesCache = new Map<number, any>();

async function rulesFor(version: number) {
  let r = rulesCache.get(version);
  if (!r) {
    r = (await program.account.rules.fetch(getRulesPda(version))).rules;
    rulesCache.set(version, r); // immutable once published
  }
  return r;
}

function axisConfig(rules: any, assetId: number): AxisConfig {
  const a = rules.assets.find((x: any) => x.assetId === assetId);
  if (!a) throw new Error(`asset ${assetId} not in rules v${rules.version}`);
  return {
    assetId,
    exponent: a.exponent,
    cellStepPpb: BigInt(a.cellStepPpb.toString()),
    erFeed: a.erFeed.toBase58(),
    erFeedOwner: a.erFeedOwner.toBase58(),
  };
}

/** The round the orb should follow, or null (no active round or no pair yet). */
async function activeRound(): Promise<{ view: RoundView; rulesVersion: number } | null> {
  const cfg = await program.account.config.fetch(getConfigPda());
  const active = cfg.activeRound as PublicKey;
  if (active.equals(PublicKey.default)) return null;
  const r = await program.account.round.fetch(active);
  if (!r.pairSelected) return null;
  if (!getRoundPda(BigInt(r.roundId.toString())).equals(active)) throw new Error("active round is not a canonical round PDA");
  const proven = BigInt(r.openTimestampUs.toString()) > 0n;
  return {
    rulesVersion: r.rulesVersion,
    view: {
      pubkey: active.toBase58(),
      roundId: BigInt(r.roundId.toString()),
      status: statusName(r.status),
      assetX: r.assetX,
      assetY: r.assetY,
      t0: Number(r.t0),
      tLock: Number(r.tLock),
      tEnd: Number(r.tEnd),
      openPrices: proven ? [BigInt(r.openPrices[0].toString()), BigInt(r.openPrices[1].toString())] : null,
    },
  };
}

// ---------------------------------------------------------------- feeds

let orb: Orb | null = null;
let er: Connection | null = null;
let subs: number[] = [];
let lastUpdateMs = 0;

async function unsubscribe() {
  const c = er;
  const ids = subs;
  er = null;
  subs = [];
  if (c) for (const id of ids) await c.removeAccountChangeListener(id).catch(() => {});
}

async function subscribe(o: Orb) {
  await unsubscribe();
  const c = new Connection(erHttp, { wsEndpoint: erWs, commitment: "processed" });
  er = c;
  lastUpdateMs = Date.now();
  const on = (i: 0 | 1) => (info: { owner: PublicKey; data: Buffer }) => {
    if (orb !== o) return;
    const now = Date.now();
    if (o.onAccount(i, o.cfg[i].erFeed, info.owner.toBase58(), info.data, now, clock.nowMs()) === null) lastUpdateMs = now;
  };
  subs = o.cfg.map((a, i) => c.onAccountChange(new PublicKey(a.erFeed), on(i as 0 | 1), { commitment: "processed" }));
  // Backfill the latest value of each feed so the orb is not empty until the next update.
  const infos = await c.getMultipleAccountsInfo(o.cfg.map((a) => new PublicKey(a.erFeed)), "processed");
  infos.forEach((info, i) => info && on(i as 0 | 1)(info));
}

// ------------------------------------------------------------ main loop

async function followRound() {
  const next = await activeRound();
  if (!next) {
    if (orb && orb.phase(clock.nowMs()) === "ended") {
      log({ step: "round_done", round: orb.round.roundId.toString(), accepted: orb.accepted, rejected: orb.rejected });
      orb = null;
      metrics.status(null);
      await unsubscribe();
    }
    return;
  }
  if (orb && orb.round.pubkey === next.view.pubkey) {
    orb.update(next.view);
    return;
  }
  const rules = await rulesFor(next.rulesVersion);
  if (orb) log({ step: "round_done", round: orb.round.roundId.toString(), accepted: orb.accepted, rejected: orb.rejected });
  orb = new Orb(next.view, [axisConfig(rules, next.view.assetX), axisConfig(rules, next.view.assetY)]);
  await subscribe(orb);
  log({ step: "following", round: next.view.roundId.toString(), x: orb.cfg[0].erFeed, y: orb.cfg[1].erFeed });
}

let busy = false;
async function publishTick() {
  const o = orb;
  if (!o || busy) return;
  const now = Date.now();
  if (o.phase(clock.nowMs()) !== "ended" && er && now - lastUpdateMs > WATCHDOG_MS) {
    metrics.resubscribes.inc();
    log({ step: "resubscribe", round: o.round.roundId.toString(), silent_ms: now - lastUpdateMs });
    await subscribe(o).catch((e) => log({ step: "resubscribe_failed", error: String(e?.message ?? e) }));
  }
  const t = o.tick(now, clock.nowMs());
  busy = true;
  try {
    const st = o.status(now, clock.nowMs());
    metrics.status(st);
    await pub.health(o.round.pubkey, st, now);
    if (!t) return;
    await pub.publish(o.round.pubkey, o.round.roundId.toString(), t.tick);
    o.published(t.key, now);
    metrics.published(t.tick.x.age_ms, t.tick.y.age_ms, now);
  } catch (e: any) {
    metrics.publishFailures.inc();
    log({ step: "publish_failed", error: String(e?.message ?? e) });
  } finally {
    busy = false;
  }
}

const loop = (fn: () => Promise<void>, ms: number, name: string) => {
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    try {
      await fn();
    } catch (e: any) {
      log({ step: `${name}_error`, error: String(e?.message ?? e) });
    }
    setTimeout(run, ms);
  };
  void run();
  return () => (stopped = true);
};

await clock.sync();
const metricsPort = Number(process.env.GATEWAY_METRICS_PORT ?? 9466);
const metricsServer = metricsPort ? metrics.serveMetrics(metricsPort, process.env.GATEWAY_METRICS_HOST || "127.0.0.1") : null;
const stops = [loop(() => clock.sync(), 5000, "clock"), loop(followRound, ROUND_POLL_MS, "round"), loop(publishTick, PUBLISH_MS, "publish")];
log({ step: "gateway_started", epoch: pub.epoch, er: erHttp });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stops.forEach((s) => s());
    metricsServer?.close();
    await unsubscribe();
    await db.end();
    process.exit(0);
  });

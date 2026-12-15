// market-gateway process (PRD §11.4, ORB-ENG-002 §6): follows the active
// round on base, takes its two assets from the Pyth Pro stream (LIVE, with
// source timestamps) and from the two ER price accounts (INDICATIVE
// fallback), and publishes contract MarketTicks to Postgres (market_latest
// for REST/resync) and NOTIFY orb_market (the API fans out to WebSocket
// clients). It never determines a winner.
import { Connection, PublicKey } from "@solana/web3.js";
import type { ChainPhase } from "@orbshot/sdk";
import { getConfigPda, getEvidencePda, getRoundPda, getRulesPda, orbshotProgram } from "@orbshot/sdk/client";
import { PythStream } from "./pyth.ts";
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

const ticker = (b: number[]) => String.fromCharCode(...b.filter((c) => c !== 0));

function axisConfig(rules: any, assetId: number): AxisConfig {
  const a = rules.assets.find((x: any) => x.assetId === assetId);
  if (!a) throw new Error(`asset ${assetId} not in rules v${rules.version}`);
  return {
    assetId,
    symbol: ticker(a.ticker),
    lazerFeedId: a.lazerFeedId,
    exponent: a.exponent,
    cellStepPpb: BigInt(a.cellStepPpb.toString()),
    erFeed: a.erFeed.toBase58(),
    erFeedOwner: a.erFeedOwner.toBase58(),
  };
}

/** RoundView from a decoded Round account (no RPC). */
function viewOf(active: PublicKey, r: any, openHash: string | null): RoundView {
  const proven = BigInt(r.openTimestampUs.toString()) > 0n;
  const closed = BigInt(r.closeTimestampUs.toString()) > 0n;
  const pair = (v: any[]): [bigint, bigint] => [BigInt(v[0].toString()), BigInt(v[1].toString())];
  return {
    pubkey: active.toBase58(),
    roundId: BigInt(r.roundId.toString()),
    status: statusName(r.status),
    assetX: r.assetX,
    assetY: r.assetY,
    t0: Number(r.t0),
    tLock: Number(r.tLock),
    tEnd: Number(r.tEnd),
    openPrices: proven ? pair(r.openPrices) : null,
    openEvidenceHash: proven ? openHash : null,
    closePrices: proven && closed ? pair(r.closePrices) : null,
    finalXY: proven && closed ? [BigInt(r.x.toString()), BigInt(r.y.toString())] : null,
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
  return { rulesVersion: r.rulesVersion, view: viewOf(active, r, proven ? await openEvidenceHash(active) : null) };
}

const evidenceHashes = new Map<string, string>();
async function openEvidenceHash(round: PublicKey): Promise<string | null> {
  const k = round.toBase58();
  const cached = evidenceHashes.get(k);
  if (cached) return cached;
  const ev = await program.account.evidence.fetchNullable(getEvidencePda(round, 0));
  if (!ev) return null;
  const h = Buffer.from(ev.payloadHash as number[]).toString("hex");
  evidenceHashes.set(k, h); // write-once on chain
  return h;
}

// ---------------------------------------------------------------- feeds

let orb: Orb | null = null;
let er: Connection | null = null;
let subs: number[] = [];
let lastUpdateMs = 0;

// Pyth Pro stream: one shared connection; feeds follow the round being shown.
const pythKey = process.env.PYTH_API_KEY ?? "";
const pythUrls = (process.env.PYTH_STREAM_URLS ?? "wss://pyth-lazer-0.dourolabs.app/v1/stream,wss://pyth-lazer-1.dourolabs.app/v1/stream,wss://pyth-lazer-2.dourolabs.app/v1/stream")
  .split(",").map((u) => u.trim()).filter(Boolean);
const pyth =
  pythKey && process.env.GATEWAY_PYTH_STREAM !== "off"
    ? new PythStream({
        urls: pythUrls,
        apiKey: pythKey,
        onFeeds: (feeds, receivedMs) => {
          const o = orb;
          if (!o) return;
          metrics.pythMessages.inc();
          const before = o.accepted;
          o.onPyth(feeds, receivedMs, clock.nowMs());
          if (o.accepted > before) lastUpdateMs = receivedMs;
        },
        onEvent: (e) => log(e),
      })
    : null;
if (!pyth) log({ step: "pyth_stream_off", reason: pythKey ? "GATEWAY_PYTH_STREAM=off" : "no PYTH_API_KEY", effect: "INDICATIVE at best" });

// Base round account: refresh the moment the opening or closing evidence lands.
let roundSub: { conn: Connection; id: number } | null = null;
async function watchRound(pubkey: string | null) {
  if (roundSub) await roundSub.conn.removeAccountChangeListener(roundSub.id).catch(() => {});
  roundSub = null;
  if (!pubkey) return;
  const key = new PublicKey(pubkey);
  const onChange = (info: { owner: PublicKey; data: Buffer }) => {
    // Apply the notified state at once (no refetch round trip): the orb gets
    // the verified opening the moment it is confirmed. The full refresh then
    // fills in the evidence hash.
    try {
      if (orb && orb.round.pubkey === pubkey && info.owner.equals(program.programId)) {
        const r = program.coder.accounts.decode("round", info.data);
        orb.update(viewOf(key, r, evidenceHashes.get(pubkey) ?? null));
      }
    } catch (e: any) {
      log({ step: "round_notification_ignored", error: String(e?.message ?? e).slice(0, 120) });
    }
    void followRound().catch(() => {});
  };
  roundSub = { conn: base, id: base.onAccountChange(key, onChange, { commitment: "confirmed" }) };
}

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
      pyth?.setFeeds([]);
      await watchRound(null);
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
  pyth?.setFeeds(orb.cfg.map((c) => c.lazerFeedId));
  await watchRound(next.view.pubkey);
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
    o.published(t.key, now, t.tick);
    metrics.published(t.tick, now);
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
log({ step: "gateway_started", epoch: pub.epoch, er: erHttp, pyth_stream: pyth ? "on" : "off" });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stops.forEach((s) => s());
    pyth?.stop();
    await watchRound(null);
    metricsServer?.close();
    await unsubscribe();
    await db.end();
    process.exit(0);
  });

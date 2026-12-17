// V2 market gateway (ORB-LAB-001 §B): live orb ticks for orbshot-core.
//
//   ORBSHOT_V2_PROGRAM_ID  orbshot-core program (lab: the allowlisted harness)
//   ORB_PROFILE            production (default) | lab
//   ORB_NETWORK            devnet | mainnet (must match the RPC genesis)
//   SOLANA_RPC_URL         base RPC (HTTP + WS)
//   DATABASE_URL           Postgres (market_latest_v2, status, incidents, NOTIFY orb_market_v2)
//   PYTH_API_KEY           Pyth Pro token (stream + signed boundary updates)
//   PYTH_STREAM_URLS, PYTH_SIGNED_PRICE_URL, PYTH_STORAGE
//   GATEWAY_V2_PORT        health/latest HTTP (default 9470), GATEWAY_V2_HOST (127.0.0.1)
//
// Reads chain state with CoreReader / v2 decoders only (never the legacy
// Anchor round PDA). Streams all six certified assets from start so a
// round's pair is warm at t0. Publishes each tick to: an in-memory latest,
// NOTIFY orb_market_v2 (API fan-out on /v2/stream topic market:<round_id>),
// and market_latest_v2 (REST snapshot). Never writes ticks to the durable
// outbox. Never decides an outcome.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  assertProductionTarget, CoreReader, decodeEvidence, decodeRound, decodeRulesAccount, hex, requestedProfile, resolvePair,
  type RoundAccount, type RulesV2,
} from "@orbshot/sdk/v2";
import { connect } from "../db.ts";
import { PythStream } from "../pyth.ts";
import { verifyBoundary, fetchBoundary, streamBoundary, trustedSigners } from "./baseline.ts";
import { exponentsOf, FeedBook, parseStream, RoundOrb } from "./orb.ts";

const env = (k: string, d?: string) => {
  const v = process.env[k] || d;
  if (v === undefined) throw new Error(`${k} is required`);
  return v;
};
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "market-gateway-v2", ...o }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

const programIdStr = env("ORBSHOT_V2_PROGRAM_ID");
const programId = new PublicKey(programIdStr);
const rpcUrl = env("SOLANA_RPC_URL");
const conn = new Connection(rpcUrl, { commitment: "confirmed" });
const genesis = await conn.getGenesisHash();
const profileName = requestedProfile(process.env);
let profile: { kind: "production" } | { kind: "lab"; deployment: { name: string; elfSha256: string } };
if (profileName === "lab") {
  // Absent from production images: the import itself fails closed there.
  const lab = await import("@orbshot/sdk/v2/lab");
  profile = await lab.resolveLabProfile(process.env, lab.connectionProbe(conn), programIdStr);
} else {
  assertProductionTarget(genesis, programIdStr, process.env.ORB_NETWORK);
  profile = { kind: "production" };
}
const reader = new CoreReader(conn, programId);
const db = connect();
const REQUIRED_MIGRATION = "0009_market_v2.sql";
const epoch = randomUUID().replace(/-/g, "").slice(0, 16);
const gatewayId = `${process.env.HOSTNAME ?? "local"}:${process.pid}:${epoch.slice(0, 6)}`;
log({ step: "boot", profile: profile.kind, deployment: profile.kind === "lab" ? profile.deployment.name : null, genesis, program: programIdStr, epoch });

// ------------------------------------------------------------ rules and feeds

const rulesCache = new Map<string, RulesV2>();
async function rulesByHash(h: Uint8Array): Promise<RulesV2> {
  const k = hex(h);
  let r = rulesCache.get(k);
  if (!r) {
    const [acc] = await reader.many([reader.ix.pdas.rules(h)]);
    if (!acc) throw new Error(`rules ${k} missing`);
    r = decodeRulesAccount(acc.data).rules;
    rulesCache.set(k, r); // immutable once published
  }
  return r;
}
const active = await reader.activeRules();
const book = new FeedBook(exponentsOf(active));
const allFeeds = active.assets.map((a) => a.lazerFeedId);
const pythKey = env("PYTH_API_KEY");
const signedSrc = { url: env("PYTH_SIGNED_PRICE_URL", "https://pyth-lazer.dourolabs.app/v1/price"), key: pythKey };
const pythStorage = new PublicKey(env("PYTH_STORAGE", "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"));
let trusted = { at: 0, v: new Map<string, bigint>() };
const signers = async () => {
  if (Date.now() - trusted.at > 60_000) trusted = { at: Date.now(), v: await trustedSigners(conn, pythStorage) };
  return trusted.v;
};
const stats = { pythMessages: 0, published: 0, notifyFailures: 0, lastPublishMs: 0 };

const orbs = new Map<string, RoundOrb>(); // round id -> orb
const seq = new Map<string, bigint>();
const latest = new Map<string, unknown>();

const streamUrls = env("PYTH_STREAM_URLS", "wss://pyth-lazer-0.dourolabs.app/v1/stream,wss://pyth-lazer-1.dourolabs.app/v1/stream,wss://pyth-lazer-2.dourolabs.app/v1/stream")
  .split(",").map((u) => u.trim()).filter(Boolean);
const stream = new PythStream({
  urls: streamUrls,
  apiKey: pythKey,
  properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
  onFeeds: () => {},
  onMessage: (msg, receivedMs) => {
    stats.pythMessages++;
    const obs = parseStream(msg, receivedMs);
    const touched = new Set<string>();
    for (const o of obs) {
      // Freeze any round whose t_end this update crosses before it enters the book.
      for (const [id, orb] of orbs) {
        if (!orb.isFrozen && orb.feeds.includes(o.feedId) && o.sourceUs >= orb.meta.tEnd * 1_000_000n) orb.freeze(book);
        if (orb.feeds.includes(o.feedId)) touched.add(id);
      }
      book.offer(o);
    }
    for (const id of touched) void publish(id, "feed");
  },
  onEvent: (e) => log(e),
});
stream.setFeeds(allFeeds);

// ------------------------------------------------------------ publication

let notifyBusy = false;
const pendingNotify = new Map<string, string>();
async function flushNotify() {
  if (notifyBusy) return;
  notifyBusy = true;
  try {
    while (pendingNotify.size) {
      const [id, payload] = pendingNotify.entries().next().value as [string, string];
      pendingNotify.delete(id);
      await db.query("select pg_notify('orb_market_v2', $1)", [payload]).catch(() => stats.notifyFailures++);
    }
  } finally {
    notifyBusy = false;
  }
}
const lastPersist = new Map<string, { at: number; key: string }>();

async function publish(roundId: string, why: string) {
  const orb = orbs.get(roundId);
  if (!orb) return;
  const now = Date.now();
  const n = (seq.get(roundId) ?? 0n) + 1n;
  seq.set(roundId, n);
  const t = orb.tick(book, now, epoch, n);
  latest.set(roundId, t);
  stats.published++;
  stats.lastPublishMs = now;
  const payload = JSON.stringify(t);
  // Latest-only: a newer tick replaces an unsent one for the same round.
  pendingNotify.set(roundId, payload);
  void flushNotify();
  const key = `${t.phase}:${t.quality}:${t.baseline.status}`;
  const prev = lastPersist.get(roundId);
  if (!prev || prev.key !== key || now - prev.at >= 500) {
    lastPersist.set(roundId, { at: now, key });
    void db.query(
      `insert into market_latest_v2 (cluster, program_id, round_id, epoch, sequence, tick, updated_at) values ($1,$2,$3,$4,$5,$6,now())
       on conflict (cluster, program_id, round_id) do update set epoch=excluded.epoch, sequence=excluded.sequence, tick=excluded.tick, updated_at=now()
       where market_latest_v2.epoch <> excluded.epoch or market_latest_v2.sequence < excluded.sequence`,
      [genesis, programIdStr, roundId, epoch, n.toString(), payload],
    ).catch((e) => log({ step: "persist_failed", error: String(e?.message ?? e).slice(0, 120) }));
  }
  if (why !== "feed" && why !== "heartbeat") log({ step: "tick", round: roundId, why, seq: n, phase: t.phase, quality: t.quality, baseline: t.baseline.status, x: t.x.coordinate, y: t.y.coordinate });
}

// ------------------------------------------------------------ chain follow

const marks = new Map<string, Record<string, number>>();
const mark = (id: string, k: string, v = Date.now()) => {
  const m = marks.get(id) ?? {};
  if (m[k] === undefined) m[k] = v;
  marks.set(id, m);
};

async function incident(roundId: bigint | null, kind: string, detail: Record<string, unknown>) {
  log({ step: "incident", kind, round: roundId, ...detail });
  await db.query(`insert into market_incidents (cluster, program_id, round_id, kind, detail) values ($1,$2,$3,$4,$5)`, [genesis, programIdStr, roundId?.toString() ?? null, kind, JSON.stringify(detail)]);
}

async function applyRound(r: RoundAccount, slot: number | null) {
  const id = r.roundId.toString();
  let orb = orbs.get(id);
  if (!orb) {
    // A round dropped after its final tick is never followed again (its account may outlive the orb).
    if (dropped.has(id)) return;
    if (!(r.status === "SCHEDULED" || r.status === "SETTLING" || r.status === "FINALIZED" || r.status === "CANCELLED")) return;
    if (!r.has("PAIR_SELECTED") || r.t0 === 0n) return;
    const rules = await rulesByHash(r.rulesHash);
    const pair = resolvePair(rules, r.assetX, r.assetY); // throws on identical / unknown assets
    if (rules.assets.some((a) => !allFeeds.includes(a.lazerFeedId))) throw new Error("round rules carry a feed outside the warmed set");
    orb = new RoundOrb({
      cluster: genesis, programId: programIdStr, roundId: r.roundId, roundPubkey: reader.ix.pdas.round(r.roundId).toBase58(), rulesHash: hex(r.rulesHash),
      status: r.status, t0: r.t0, tLock: r.tLock, tEnd: r.tEnd, assets: pair,
    }, { ...(await import("./orb.ts")).LIMITS, maxConfBps: rules.maxConfBps });
    orbs.set(id, orb);
    (orb as any).rules = rules;
    mark(id, "followed");
    log({ step: "following", round: id, pair: [pair[0].ticker, pair[1].ticker], feeds: orb.feeds, t0: r.t0, t_lock: r.tLock, t_end: r.tEnd });
    if (Date.now() >= Number(r.tEnd) * 1000) {
      orb.followedLate();
      log({ step: "followed_after_t_end", round: id, note: "no coordinate until the verified close" });
    }
    watchEvidence(orb);
    scheduleBaseline(orb);
  }
  const before = orb.meta.status;
  orb.meta = { ...orb.meta, status: r.status };
  // Close: the program has both boundaries and computed x, y (SETTLING onward).
  if (!orb.close && (r.status === "SETTLING" || r.status === "FINALIZED") && r.aux & 32) await loadEvidence(orb, 1);
  if (before !== r.status) {
    mark(id, `status_${r.status}`);
    void publish(id, `status ${r.status}${slot ? ` @${slot}` : ""}`);
  }
}

const evSubs = new Map<string, number[]>();
function watchEvidence(orb: RoundOrb) {
  const id = orb.meta.roundId.toString();
  const rk = new PublicKey(orb.meta.roundPubkey);
  const subs = ([0, 1] as const).map((k) =>
    conn.onAccountChange(reader.ix.pdas.evidence(rk, k), (info, ctx) => void onEvidence(orb, k, info.data, BigInt(ctx.slot)).catch((e) => log({ step: "evidence_error", error: String(e) })), { commitment: "confirmed" }),
  );
  evSubs.set(id, subs);
}

async function loadEvidence(orb: RoundOrb, k: 0 | 1) {
  const key = reader.ix.pdas.evidence(new PublicKey(orb.meta.roundPubkey), k);
  const res = await conn.getAccountInfoAndContext(key, "confirmed");
  if (res.value) await onEvidence(orb, k, res.value.data, BigInt(res.context.slot));
}

async function onEvidence(orb: RoundOrb, k: 0 | 1, data: Uint8Array, slot: bigint) {
  if (!data.length) return;
  const id = orb.meta.roundId.toString();
  const e = decodeEvidence(data);
  const sha = hex(e.payloadHash);
  const pubkey = reader.ix.pdas.evidence(new PublicKey(orb.meta.roundPubkey), k).toBase58();
  if (k === 0) {
    if (orb.baseline.status === "chain_confirmed" || orb.baseline.status === "mismatch") return;
    mark(id, "baseline_chain");
    const prov = orb.baseline;
    if (prov.status === "provisional" && prov.payloadSha256 !== sha) {
      orb.baseline = { ...prov, status: "mismatch", evidencePubkey: pubkey, confirmedSlot: slot };
      await incident(orb.meta.roundId, "baseline_mismatch", { provisional_sha256: prov.payloadSha256, chain_sha256: sha, slot: slot.toString() });
    } else {
      orb.baseline = { status: "chain_confirmed", prices: [e.prices[0]!, e.prices[1]!], payloadSha256: sha, evidencePubkey: pubkey, confirmedSlot: slot };
    }
    log({ step: "baseline_chain", round: id, sha256: sha, slot, provisional_matched: prov.status === "provisional" ? prov.payloadSha256 === sha : null, ms_after_t0: Date.now() - Number(orb.meta.t0) * 1000 });
    void publish(id, "baseline chain");
  } else {
    // Close prices are final; x, y appear on the round with SETTLING.
    const [ra] = await reader.many([new PublicKey(orb.meta.roundPubkey)]);
    if (!ra) return;
    const r = decodeRound(ra.data);
    if (!(r.status === "SETTLING" || r.status === "FINALIZED")) {
      if (r.status === "CANCELLED") orb.meta = { ...orb.meta, status: "CANCELLED" };
      return;
    }
    orb.meta = { ...orb.meta, status: r.status };
    orb.setClose({ prices: [e.prices[0]!, e.prices[1]!], xy: [r.x, r.y], payloadSha256: sha, evidencePubkey: pubkey, slot });
    mark(id, "close_chain");
    log({ step: "close_chain", round: id, xy: [r.x, r.y], close_check: orb.closeCheck });
    if (orb.closeCheck && !orb.closeCheck.equal) await incident(orb.meta.roundId, "close_recompute_mismatch", orb.closeCheck);
    void publish(id, "close chain");
  }
}

function scheduleBaseline(orb: RoundOrb) {
  const id = orb.meta.roundId.toString();
  const t0ms = Number(orb.meta.t0) * 1000;
  const tsUs = orb.meta.t0 * 1_000_000n;
  void signers().catch(() => undefined); // warm the trusted-signer cache before t0
  // Two sources for the same signed boundary: the stream (arrives ~200 ms
  // after t0) and, as a fallback, the HTTP endpoint the keeper uses.
  const sub = streamBoundary({ urls: streamUrls, apiKey: pythKey, feeds: orb.feeds, timestampUs: tsUs, deadlineMs: t0ms + 5_000 });
  const accept = async (message: Uint8Array, source: string, attempts: number, started: number, fetched: number) => {
    if (orb.baseline.status !== "pending") return;
    const rules = (orb as any).rules as RulesV2;
    const v = verifyBoundary(message, await signers(), Math.floor(Date.now() / 1000), rules, orb.meta.t0, orb.meta.assets[0].assetId, orb.meta.assets[1].assetId);
    if (orb.baseline.status !== "pending") return; // another source or the chain got there first
    orb.baseline = { status: "provisional", prices: v.prices, payloadSha256: v.payloadSha256, evidencePubkey: null, confirmedSlot: null };
    mark(id, "baseline_provisional");
    log({ step: "baseline_provisional", round: id, source, sha256: v.payloadSha256, signer: v.signer, attempts, fetch_ms: fetched - started, verify_ms: Date.now() - fetched, ms_after_t0: Date.now() - t0ms });
    void publish(id, "baseline provisional");
  };
  sub.done.then(
    (r) => accept(r.message, "stream", 1, t0ms, r.receivedMs).catch((e) => log({ step: "baseline_stream_rejected", round: id, error: String((e as Error).message).slice(0, 160) })),
    (e) => log({ step: "baseline_stream_unavailable", round: id, error: String((e as Error).message).slice(0, 160), ms_after_t0: Date.now() - t0ms }),
  );
  const http = async () => {
    if (orb.baseline.status !== "pending") return;
    const started = Date.now();
    try {
      const { message, attempts } = await fetchBoundary(signedSrc, tsUs, orb.feeds, t0ms + 20_000);
      await accept(message, "http", attempts, started, Date.now());
    } catch (e) {
      log({ step: "baseline_provisional_failed", round: id, error: String((e as Error).message).slice(0, 160), ms_after_t0: Date.now() - t0ms });
    }
  };
  setTimeout(() => void http(), Math.max(0, t0ms + 700 - Date.now()));
  setTimeout(() => sub.close(), Math.max(0, t0ms + 6_000 - Date.now()));
}

let arenaBusy = false;
let lastArenaOk = 0;
async function followArena() {
  if (arenaBusy) return;
  arenaBusy = true;
  try {
    const g = await reader.global();
    lastArenaOk = Date.now();
    const ids = new Set<bigint>();
    if (g.arena.hasActive) ids.add(g.arena.activeRound);
    for (const [id] of orbs) ids.add(BigInt(id));
    const keys = [...ids].map((id) => reader.ix.pdas.round(id));
    const accs = await reader.many(keys);
    for (let i = 0; i < keys.length; i++) {
      const a = accs[i];
      const id = [...ids][i]!.toString();
      if (!a) {
        // Round closed on chain: drop after its final tick.
        const orb = orbs.get(id);
        if (orb) dropRound(id);
        continue;
      }
      await applyRound(decodeRound(a.data), null);
    }
  } catch (e) {
    log({ step: "arena_error", error: String((e as Error).message).slice(0, 160) });
  } finally {
    arenaBusy = false;
  }
}
const dropped = new Set<string>();
const roundSubs = new Map<string, number>();
function dropRound(id: string) {
  dropped.add(id);
  const rs = roundSubs.get(id);
  if (rs !== undefined) (void conn.removeAccountChangeListener(rs).catch(() => {}), roundSubs.delete(id));
  const subs = evSubs.get(id) ?? [];
  for (const s of subs) void conn.removeAccountChangeListener(s).catch(() => {});
  evSubs.delete(id);
  log({ step: "round_dropped", round: id, marks: marks.get(id), last_seq: seq.get(id) });
  orbs.delete(id);
}
// Arena account notification: react to a new active round without waiting for the poll.
conn.onAccountChange(reader.ix.pdas.arena(), () => void followArena(), { commitment: "confirmed" });
setInterval(() => {
  for (const [id, orb] of orbs) {
    if (!roundSubs.has(id)) {
      roundSubs.set(id, conn.onAccountChange(new PublicKey(orb.meta.roundPubkey), (info, ctx) => {
        try {
          void applyRound(decodeRound(info.data), ctx.slot);
        } catch {
          /* closed or resized: the poll handles it */
        }
      }, { commitment: "confirmed" }));
    }
  }
  for (const [id, sub] of roundSubs) if (!orbs.has(id)) (void conn.removeAccountChangeListener(sub).catch(() => {}), roundSubs.delete(id));
}, 250);

// Final rounds stay published for a while (replay, late viewers), then drop.
setInterval(() => {
  for (const [id, orb] of orbs) {
    const end = Number(orb.meta.tEnd) * 1000;
    if ((orb.meta.status === "FINALIZED" || orb.meta.status === "CANCELLED") && Date.now() - end > 90_000) dropRound(id);
  }
}, 5_000);

// Heartbeat: phase/staleness changes surface even without feed updates.
setInterval(() => {
  for (const id of orbs.keys()) void publish(id, "heartbeat");
}, 250);

// ------------------------------------------------------------ readiness

async function readiness() {
  const reasons: string[] = [];
  const now = Date.now();
  if (!stream.connected) reasons.push("pyth_stream_disconnected");
  const feedAge = book.ageMs(allFeeds, now);
  if (!(feedAge <= 3_000)) reasons.push(`feeds_cold(${Number.isFinite(feedAge) ? Math.round(feedAge) : "missing"})`);
  if (now - lastArenaOk > 5_000) reasons.push("chain_unreachable");
  for (const [id, orb] of orbs) {
    const t = latest.get(id) as { phase: string } | undefined;
    if (t && (t.phase === "PICKING" || t.phase === "LOCKED") && now - stats.lastPublishMs > 1_500) reasons.push(`tick_age(${id})`);
    if (orb.baseline.status === "mismatch") reasons.push(`baseline_mismatch(${id})`);
  }
  const mig = await db.query("select 1 from schema_migrations where version = $1", [REQUIRED_MIGRATION]).catch(() => ({ rowCount: 0 }));
  if (!mig.rowCount) reasons.push(`schema_missing(${REQUIRED_MIGRATION})`);
  const inc = await db.query("select count(*)::int n from market_incidents where cluster=$1 and program_id=$2 and resolved_at is null", [genesis, programIdStr]).catch(() => ({ rows: [{ n: -1 }] }));
  if (inc.rows[0].n !== 0) reasons.push(`open_incidents(${inc.rows[0].n})`);
  return {
    ready: reasons.length === 0, reasons,
    detail: {
      gateway_id: gatewayId, epoch, profile: profile.kind, deployment: profile.kind === "lab" ? profile.deployment.name : null,
      elf_sha256: profile.kind === "lab" ? profile.deployment.elfSha256 : null, genesis, program_id: programIdStr, schema: REQUIRED_MIGRATION,
      pyth: { connected: stream.connected, messages: stats.pythMessages, feed_age_ms: Number.isFinite(feedAge) ? Math.round(feedAge) : null, accepted: book.accepted, dropped: book.dropped },
      published: stats.published, notify_failures: stats.notifyFailures, rounds: [...orbs.keys()],
    },
  };
}
let lastReady: Awaited<ReturnType<typeof readiness>> | null = null;
setInterval(async () => {
  lastReady = await readiness();
  await db.query(
    `insert into market_gateway_status (cluster, program_id, gateway_id, ready, reasons, detail, updated_at) values ($1,$2,$3,$4,$5,$6,now())
     on conflict (cluster, program_id) do update set gateway_id=excluded.gateway_id, ready=excluded.ready, reasons=excluded.reasons, detail=excluded.detail, updated_at=now()`,
    [genesis, programIdStr, gatewayId, lastReady.ready, JSON.stringify(lastReady.reasons), JSON.stringify(lastReady.detail)],
  ).catch(() => {});
}, 1_000);

const port = Number(env("GATEWAY_V2_PORT", "9470"));
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/health/live") return send(200, { ok: true });
  if (url.pathname === "/health/ready") {
    const r = lastReady ?? (await readiness());
    return send(r.ready ? 200 : 503, r);
  }
  if (url.pathname === "/v2/market/latest") {
    const id = url.searchParams.get("round_id") ?? "";
    const t = latest.get(id);
    return t ? send(200, t) : send(404, { error: "no tick" });
  }
  if (url.pathname === "/v2/market/marks") return send(200, Object.fromEntries(marks));
  send(404, { error: "not found" });
});
server.listen(port, env("GATEWAY_V2_HOST", "127.0.0.1"));
await followArena();
setInterval(() => void followArena(), 500);
log({ step: "gateway_v2_started", port, feeds: allFeeds });

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    stream.stop();
    server.close();
    await db.end().catch(() => {});
    process.exit(0);
  });

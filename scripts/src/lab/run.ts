// Orb lab live acceptance driver (ORB-LAB-001 §C). DEVNET ONLY.
//
//   tsx --env-file=../.env src/lab/run.ts --plan two,tie,five6,noshot3,... [--out DIR]
//
// Runs consecutive market-only windows against the running lab stack
// (scripts/lab/lab-local.sh start) through the ordinary service path, with a
// read-only observer that never predicts. Writes raw evidence (window records,
// public tick traces per client, signatures) to var/lab/runs/<utc>/; the
// report is computed from it by src/lab/analyze.ts. Picks never leave memory
// before reveal; only revealed cells (from /v2/rounds/:id/entries) are stored.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
// Service restarts run asynchronously: a synchronous child process blocked the
// event loop shared by every simulated player for the whole restart.
const run = promisify(execFile);
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { SystemProgram, type Keypair } from "@solana/web3.js";
import { MarketStreamClient, type TickEvent } from "@orbshot/sdk/v2/market-client";
import { API, Api, conn, harnessKey, LOCAL, now, preflight, ROOT, sendBase, sleep, STACK } from "./common.ts";
import { Player, type PlayResult } from "./player.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const PLAN = arg("--plan", "two")!.split(",").filter(Boolean);
const OUT = resolve(arg("--out", resolve(ROOT, `var/${LOCAL ? "local" : "lab"}/runs/${new Date().toISOString().replace(/[:.]/g, "-")}`))!);
mkdirSync(OUT, { recursive: true });
const jl = (f: string, o: unknown) => appendFileSync(resolve(OUT, f), JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
const log = (o: Record<string, unknown>) => {
  console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
  jl("log.jsonl", { t: new Date().toISOString(), ...o });
};

const pf = await preflight();
log({ step: "preflight", ...pf, plan: PLAN, out: OUT });
const api = new Api();
const cfg = await api.call("GET", "/v2/config");
const ready = await api.call("GET", "/v2/health/ready");
if (!ready.ready || ready.profile !== (LOCAL ? "production" : "lab")) throw new Error(`lab stack not ready: ${JSON.stringify(ready.reasons)}`);
const rulesHash: string = cfg.rules_hash;

// ------------------------------------------------------------------ clients
const keys = [0, 1, 2, 3, 4, 5].map((i) => harnessKey(`player${i}`));
const players = keys.map((k, i) => new Player(`player${i}`, k));
const observerKey = harnessKey("observer");
const keeperKey = harnessKey("keeper");
for (const p of players) {
  await p.login();
  p.watchMarket();
}
const obsTicks: { round: string; epoch: string; seq: string; receivedMs: number; via: string; verdict: string; tick: TickEvent["tick"] }[] = [];
let obsReconnects = 0;
const observer = new MarketStreamClient({
  api: api.base,
  onTick: (e) => {
    obsTicks.push({ round: e.tick.round_id, epoch: e.tick.epoch, seq: e.tick.sequence, receivedMs: e.receivedMs, via: e.via, verdict: e.verdict, tick: e.tick });
    jl("observer-ticks.jsonl", { received_ms: e.receivedMs, via: e.via, verdict: e.verdict, tick: e.tick });
  },
  onStatus: (s) => {
    obsReconnects = s.reconnects;
    jl("observer-status.jsonl", { at: now(), ...s });
  },
});
observer.start();

// ------------------------------------------------------------------ funding
/** Move valueless test SOL between the lab players so every participant can fund an entry. */
async function rebalance(idx: number[], need = 118_000_000) {
  const bal = await Promise.all(keys.map((k) => conn.getBalance(k.publicKey, "confirmed")));
  for (const i of idx) {
    let short = need - bal[i]!;
    for (let j = 0; j < keys.length && short > 0; j++) {
      const spare = bal[j]! - (idx.includes(j) ? need : 20_000_000) - 10_000;
      if (j === i || spare <= 0) continue;
      const amt = Math.min(spare, short);
      const r = await sendBase([SystemProgram.transfer({ fromPubkey: keys[j]!.publicKey, toPubkey: keys[i]!.publicKey, lamports: amt })], [keys[j]!]);
      jl("signatures.jsonl", { kind: "rebalance", from: keys[j]!.publicKey.toBase58(), to: keys[i]!.publicKey.toBase58(), lamports: amt, sig: r.sig });
      bal[j]! -= amt + 5000;
      bal[i]! += amt;
      short -= amt;
    }
    if (short > 0) throw new Error(`cannot fund player${i}: short ${short} lamports (top up with src/lab/setup.ts --fund-from)`);
  }
}

// ------------------------------------------------------------------ scenarios
type Role = { p: number; cells: "random" | "tie" | "none"; extras?: number; ignoreOffer?: boolean; lockProbe?: boolean; dropAt?: number };
interface Scenario { name: string; roles: Role[]; waiting?: number[]; adapterFault?: { name: string; ms: number; when: "offered" | "sealed" | "pair" }; killWorkerAt?: "published"; restartApiAt?: number; observerDropAt?: number; sourceLossAt?: [number, number]; gateMs?: number; feedPause?: [number, number] }
const rnd = (n: number) => Array.from({ length: n }, () => {
  const a = Math.floor(Math.random() * 81);
  if (Math.random() < 0.5) return [a];
  let b = Math.floor(Math.random() * 81);
  while (b === a) b = Math.floor(Math.random() * 81);
  return [a, b];
});
/** Two market cells then `k` extra cells, all distinct (the whole set is replaced on every edit). */
const rndExtras = (n: number, k: number) => Array.from({ length: n }, () => {
  const s = new Set<number>();
  while (s.size < 2 + k) s.add(Math.floor(Math.random() * 81));
  return [...s];
});
const TIE = [[40], [31, 49], [40, 41], [30], [40]]; // shared by both tie players; final edit lands on the same cell set
let rot = 0;
function scenario(name: string): Scenario {
  const pair = () => {
    const a = rot % 5, b = (rot + 1) % 5;
    rot++;
    return [a, b];
  };
  switch (name) {
    // Combined games (Track B): every seat buys 1..3 extras, so the round mines ORE.
    case "mine2": case "mine3": case "mine4": case "mine5": {
      const n = Number(name.slice(4));
      return { name, roles: Array.from({ length: n }, (_, i) => ({ p: i, cells: "random" as const, extras: (i % 3) + 1, lockProbe: i === 0 })) };
    }
    case "two": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", lockProbe: true }, { p: b!, cells: "random" }] }; }
    case "tie": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "tie" }, { p: b!, cells: "tie" }] }; }
    case "noshot2": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random" }, { p: b!, cells: "none" }] }; }
    case "noshot3": return { name, roles: [{ p: 0, cells: "random" }, { p: 1, cells: "random" }, { p: 2, cells: "none" }] };
    case "five6": return { name, roles: [0, 1, 2, 3, 4].map((p) => ({ p, cells: "random" as const, lockProbe: p === 0 })), waiting: [5] };
    case "drop": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", dropAt: 4000 }, { p: b!, cells: "random" }], observerDropAt: 5000 }; }
    case "apirestart": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random" }, { p: b!, cells: "random" }], restartApiAt: 3000 }; }
    case "sourceloss": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random" }, { p: b!, cells: "random" }], sourceLossAt: [3000, 9000] }; }
    // Readiness gating: the market gateway is down while the roster queues; no offer may appear until it is back.
    case "gating": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random" }, { p: b!, cells: "random" }], gateMs: 25_000 }; }
    // Feed stop inside a running gateway (needs scripts/src/lab/pyth-relay.ts in front of Pyth).
    case "feedstop": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random" }, { p: b!, cells: "random" }], feedPause: [3000, 7000] }; }
    // Cancellation cycles (ORB-QA-003 §2, local combined only): a controlled
    // input fails in one preparation phase; the round must cancel and refund.
    //   cxl_offer   OPEN: one seat signs, the other lets consent expire
    //   cxl_pair    PREPARING, pair VRF requested: the oracle stalls
    //   cxl_per     PREPARING, pair selected: the PER is unavailable (delegation, permissions)
    //   cxl_pyth    PREPARING, pair selected: signed Pyth prices unavailable (baseline)
    //   pubrestart  a normal mining game; the worker is SIGKILLed right after the result is published
    case "cxl_offer": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", extras: 1 }, { p: b!, cells: "random", ignoreOffer: true }] }; }
    case "cxl_pair": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", extras: 2 }, { p: b!, cells: "random", extras: 1 }], adapterFault: { name: "vrf_stall", ms: 150_000, when: "sealed" } }; }
    case "cxl_per": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", extras: 1 }, { p: b!, cells: "random" }], adapterFault: { name: "per_unavailable", ms: 150_000, when: "pair" } }; }
    case "cxl_pyth": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", extras: 3 }, { p: b!, cells: "random", extras: 1 }], adapterFault: { name: "pyth_unavailable", ms: 150_000, when: "pair" } }; }
    case "pubrestart": { const [a, b] = pair(); return { name, roles: [{ p: a!, cells: "random", extras: 2 }, { p: b!, cells: "random", extras: 1 }], killWorkerAt: "published" }; }
    case "expire": return { name, roles: [{ p: 3, cells: "random" }, { p: 4, cells: "random" }, { p: 5, cells: "random", ignoreOffer: true }] };
    default: throw new Error(`unknown scenario ${name}`);
  }
}

// ------------------------------------------------------------------ one window
let lastParticipants = new Set<number>();
let currentRound: string | null = null;
let lastFinalAt: number | null = null;
async function window(idx: number, sc: Scenario) {
  const W: Record<string, any> = { window: idx, scenario: sc.name, started_at: new Date().toISOString(), roles: sc.roles.map((r) => ({ player: `player${r.p}`, cells: r.cells, ignore_offer: !!r.ignoreOffer })) };
  const active = sc.roles.filter((r) => !r.ignoreOffer).map((r) => r.p);
  await rebalance(active);
  for (const r of sc.roles) players[r.p]!.extras = r.extras ?? 0;
  const balBefore = Object.fromEntries(await Promise.all(players.map(async (p) => [p.name, await conn.getBalance(p.pk, "confirmed")])));
  if (sc.gateMs) {
    const lab = STACK;
    await run(lab, ["stop-gateway"]);
    log({ step: "fault", kind: "market_gateway_stopped", window: idx });
    let ready: any = null;
    for (let i = 0; i < 60; i++) {
      ready = await fetch(`${API}/v2/health/ready`).then((r) => r.json()).catch(() => null);
      if (ready && ready.data?.ready === false) break;
      await sleep(500);
    }
    W.gating = { api_ready_while_down: ready?.data?.ready ?? null, reasons: ready?.data?.reasons ?? null };
    await Promise.all(sc.roles.map((r) => players[r.p]!.queue(lastParticipants.has(r.p))));
    const gateStart = now();
    const seen: Record<string, string[]> = {};
    while (now() - gateStart < sc.gateMs) {
      for (const r of sc.roles) {
        const t: any = await players[r.p]!.ticket().catch(() => null);
        (seen[players[r.p]!.name] ??= []).push(t?.offer?.state === "offered" ? "offered" : (t?.ticket?.state ?? t?.state ?? "unknown"));
      }
      await sleep(2000);
    }
    W.gating.ticket_states_while_down = Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...new Set(v)]]));
    W.gating.offered_while_down = Object.values(seen).some((v) => v.includes("offered"));
    await run(lab, ["start-gateway"]);
    log({ step: "fault", kind: "market_gateway_started", window: idx, held_ms: Math.round(now() - gateStart), offered_while_down: W.gating.offered_while_down });
  }
  // The roster queues together (the worker admits as soon as two wallets
  // wait, so a sequential queue split the first five-seat window into a
  // two-seat round); the waiting wallet joins after them.
  await Promise.all(sc.roles.map((r) => players[r.p]!.queue(lastParticipants.has(r.p))));
  for (const w of sc.waiting ?? []) {
    await sleep(150);
    await players[w]!.queue(false);
  }
  W.queued_at = now();
  // Offers. Every queued wallet (roster and waiting) is a candidate: the
  // scheduler decides who is seated (a wallet that waited last round comes
  // first), so each joins the moment its own offer appears. Once one offer
  // is seen the others have the offer window (15 s) to appear.
  const cands: Role[] = [...sc.roles, ...(sc.waiting ?? []).map((p) => ({ p, cells: "random" as const }))];
  let firstSeen: number | null = null;
  const joined = await Promise.all(cands.map(async (r) => {
    const p = players[r.p]!;
    const t = now();
    let offer: any = null;
    while (!offer && now() - t < 240_000 && !(firstSeen !== null && now() - firstSeen > 15_000)) {
      offer = await p.waitOffer(300);
    }
    if (offer) firstSeen ??= now();
    if (!offer || r.ignoreOffer) return { r, p, offer, j: null as any, err: offer ? "ignored (consent expires)" : "no offer" };
    try {
      return { r, p, offer, j: await p.join(offer, rulesHash), err: null };
    } catch (e) {
      return { r, p, offer, j: null, err: (e as Error).message.slice(0, 200) };
    }
  }));
  const offers = joined.filter((x) => x.offer);
  const roundId = offers[0]?.offer?.round_id;
  if (!roundId) {
    W.error = "no offer within 240 s";
    for (const r of cands) await players[r.p]!.leave();
    jl("windows.jsonl", W);
    log({ step: "window_failed", window: idx, scenario: sc.name, error: W.error });
    return null;
  }
  W.round_id = roundId;
  currentRound = roundId;
  W.next_offer_ms = lastFinalAt ? Math.min(...offers.map((o) => o.offer.seen_ms)) - lastFinalAt : null;
  W.seated = offers.map((o) => ({ player: o.p.name, seat: o.offer.seat }));
  log({ step: "offered", window: idx, scenario: sc.name, round: roundId, seats: offers.map((o) => `${o.p.name}:${o.offer.seat}`) });
  for (const x of joined) if (x.j) jl("signatures.jsonl", { kind: "join_round", round: roundId, player: x.p.name, wallet: x.p.pk.toBase58(), sig: x.j.sig });
  log({ step: "joined", window: idx, round: roundId, joins: joined.map((x) => ({ p: x.p.name, ok: !!x.j, err: x.err })) });
  // Waiting wallets (no offer this round): must have no offer and no debit while the round runs.
  W.waiting = await Promise.all(joined.filter((x) => !x.offer).map(async (x) => ({ player: x.p.name, ticket: await x.p.ticket().catch(() => null) })));

  // Play
  let restart: Promise<unknown> | null = null;
  const plays = await Promise.all(joined.map(async (x) => {
    if (!x.j) return null;
    const cells = x.r.cells === "none" ? null : x.r.cells === "tie" ? TIE : x.r.extras ? rndExtras(40, x.r.extras) : rnd(40);
    const opp = joined.find((y) => y.j && y !== x);
    const readers = x === joined.find((y) => y.j && y.r.cells !== "none")
      ? [{ label: "owner-wallet", key: x.p.wallet }, { label: "owner-session", key: x.j.session }, ...(opp ? [{ label: `opponent:${opp.p.name}`, key: opp.p.wallet }, { label: `opponent-session:${opp.p.name}`, key: opp.j.session }] : []), { label: "observer", key: observerKey }, { label: "operator:keeper", key: keeperKey }, { label: "anonymous", key: null }]
      : undefined;
    const res = await x.p.play({
      roundId, seat: x.offer!.seat, session: x.j.session, sessionTee: x.j.sessionTee, cells, intervalMs: 450, lockProbe: !!x.r.lockProbe, readbackEvery: 4, dropMarketAtMs: x.r.dropAt, privacyReaders: readers, finalCells: x.r.cells === "tie" ? [40] : undefined,
    });
    return { x, res };
  }));
  void restart;
  // Faults scheduled relative to t0 happen inside the window (see below); record.
  const t0 = plays.find((p) => p?.res.t0)?.res.t0 ?? null;
  W.t0 = t0;
  W.t_lock = plays.find((p) => p?.res.t_lock)?.res.t_lock ?? null;

  // Privacy reads ran inside [t0, t_lock) on the first predictor's record (see Player.play).
  const priv = plays.flatMap((p) => p?.res.privacy ?? []);
  W.privacy = priv;

  // Settle
  const final = await players[active[0]!]!.waitFinal(roundId);
  lastFinalAt = now();
  W.final = final;
  W.result = await api.call("GET", `/v2/rounds/${roundId}/result`).catch((e) => ({ error: String(e.message) }));
  W.entries = await api.call("GET", `/v2/rounds/${roundId}/entries`).catch((e) => ({ error: String(e.message) }));
  W.market = await api.call("GET", `/v2/rounds/${roundId}/market`).catch((e) => ({ error: String(e.message) }));
  W.proof = await api.call("GET", `/v2/rounds/${roundId}/proof`).catch((e) => ({ error: String(e.message) }));
  // Give the keeper time to claim, then read receipts and balances.
  await sleep(8000);
  const results: PlayResult[] = [];
  for (const x of joined) {
    const pl = plays.find((p) => p?.x === x);
    const me = x.j ? await x.p.api.call("GET", `/v2/rounds/${roundId}/me`).catch((e) => ({ error: String(e.message) })) : null;
    const receipt = x.j ? await x.p.api.call("GET", `/v2/rounds/${roundId}/receipt`).catch((e) => ({ error: String(e.message) })) : null;
    results.push({
      name: x.p.name, wallet: x.p.pk.toBase58(), round_id: roundId, seat: x.offer?.seat ?? -1, plan: x.r.cells,
      timings: { offer_seen_ms: x.offer?.seen_ms ?? null, quote_ms: x.j?.quote_ms ?? null, template_ms: x.j?.template_ms ?? null, join_confirm_ms: x.j?.confirm_ms ?? null, per_token_ms: x.j?.per_token_ms ?? null, ...(pl?.res.timings ?? {}) },
      prompts: { wallet_tx_signatures: x.j ? 1 : 0, auth_signatures: x.p.authSignatures, per_auth_signatures: x.p.perAuthSignatures },
      join_sig: x.j?.sig ?? null, edits: pl?.res.edits ?? [], readback_ms: pl?.res.readback_ms ?? [], lock_probe: pl?.res.lock_probe ?? null,
      privacy: [], final_market: null, errors: [...(pl?.res.errors ?? []), ...(x.err ? [x.err] : []), ...x.p.apiErrors.splice(0).slice(0, 5)],
      ...({ me, receipt } as object),
    } as PlayResult);
  }
  W.players = results;
  W.balances_before = balBefore;
  W.balances_after = Object.fromEntries(await Promise.all(players.map(async (p) => [p.name, await conn.getBalance(p.pk, "confirmed")])));
  W.observer_reconnects = obsReconnects;
  W.player_reconnects = Object.fromEntries(players.map((p) => [p.name, p.reconnects]));
  for (const p of players) {
    const m = p.ticks.get(roundId);
    if (m) for (const [seq, v] of m) jl(`ticks-${p.name}.jsonl`, { round: roundId, seq, epoch: v.epoch, received_ms: v.receivedMs, tick: v.tick });
  }
  for (const w of sc.waiting ?? []) await players[w]!.leave();
  lastParticipants = new Set(joined.filter((x) => x.j).map((x) => x.r.p));
  for (const r of sc.roles) if (!lastParticipants.has(r.p)) await players[r.p]!.leave();
  W.ended_at = new Date().toISOString();
  jl("windows.jsonl", W);
  const accepted = results.reduce((n, r) => n + r.edits.filter((e) => e.ok).length, 0);
  log({ step: "window_done", window: idx, scenario: sc.name, round: roundId, status: final?.status, winners: final?.winners, accepted_edits: accepted, privacy: priv.map((p) => `${p.reader}:${p.visible}`) });
  return W;
}

// Faults timed against t0 run alongside the window.
async function withFaults(idx: number, sc: Scenario) {
  currentRound = null; // fault timers wait for this window's own round
  const faults: Promise<void>[] = [];
  if (sc.adapterFault || sc.killWorkerAt) {
    const control = process.env.LOCAL_CONTROL_URL ?? "http://127.0.0.1:7790";
    faults.push((async () => {
      const deadline = now() + 600_000;
      let faultDone = !sc.adapterFault;
      while (now() < deadline) {
        if (currentRound) {
          const r: any = await fetch(`${API}/v2/rounds/${currentRound}`).then((x) => x.json()).then((j) => j.data).catch(() => null);
          const f = sc.adapterFault;
          if (f && !faultDone && r) {
            const hit = f.when === "offered" || (f.when === "sealed" && r.status !== "OPEN") || (f.when === "pair" && r.asset_x !== null);
            if (hit) {
              const res = await fetch(`${control}/fault?name=${f.name}&ms=${f.ms}`, { method: "POST" }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
              log({ step: "fault", kind: f.name, window: idx, round: currentRound, at_status: r.status, pair_selected: r.asset_x !== null, ms: f.ms, control: res });
              faultDone = true;
            }
          }
          if (r && ["FINALIZED", "CANCELLED"].includes(r.status)) {
            if (sc.adapterFault && faultDone) {
              // Clear the fault as soon as the round has an outcome so the next window starts clean.
              await fetch(`${control}/fault?name=${sc.adapterFault.name}&ms=0`, { method: "POST" }).catch(() => {});
              log({ step: "fault_cleared", kind: sc.adapterFault.name, window: idx, round: currentRound, status: r.status, cancel_reason: r.cancel_reason });
            }
            if (sc.killWorkerAt === "published") {
              const res: any = await fetch(`${API}/v2/rounds/${currentRound}/result`).then((x) => x.json()).catch(() => null);
              if (!res?.data) { await sleep(150); continue; }
              const t = now();
              await run(STACK, ["stop-worker", "KILL"]);
              await run(STACK, ["start-worker"]);
              log({ step: "fault", kind: "worker_kill_after_publish", window: idx, round: currentRound, status: r.status, ms: Math.round(now() - t) });
            }
            return;
          }
        }
        await sleep(150);
      }
    })());
  }
  if (sc.feedPause) {
    const [at, ms] = sc.feedPause;
    const relay = process.env.ORB_LAB_RELAY ?? "http://127.0.0.1:9478";
    faults.push((async () => {
      for (let i = 0; i < 6000; i++) {
        const last = obsTicks[obsTicks.length - 1];
        const t0 = last && last.round === currentRound ? Number(last.tick.timing.t0) : 0;
        if (t0) {
          await sleep(Math.max(0, t0 * 1000 + at - now()));
          const r = await fetch(`${relay}/pause?ms=${ms}`).then((x) => x.json()).catch((e) => ({ error: String(e) }));
          log({ step: "fault", kind: "market_feed_paused", window: idx, rel_t0_ms: Math.round(now() - t0 * 1000), ms, relay: r });
          return;
        }
        await sleep(100);
      }
    })());
  }
  if (sc.sourceLossAt) {
    const [lose, restore] = sc.sourceLossAt;
    faults.push((async () => {
      for (let i = 0; i < 6000; i++) {
        const last = obsTicks[obsTicks.length - 1];
        const t0 = last && last.round === currentRound ? Number(last.tick.timing.t0) : 0;
        if (t0) {
          await sleep(Math.max(0, t0 * 1000 + lose - now()));
          // Market source loss: the gateway restarts against an unreachable Pyth stream.
          await run(STACK, ["restart-gateway"], { env: { ...process.env, PYTH_STREAM_URLS: "wss://127.0.0.1:9/v1/stream" } });
          log({ step: "fault", kind: "market_source_loss", window: idx, rel_t0_ms: Math.round(now() - t0 * 1000) });
          await sleep(Math.max(0, t0 * 1000 + restore - now()));
          await run(STACK, ["restart-gateway"]);
          log({ step: "fault", kind: "market_source_restored", window: idx, rel_t0_ms: Math.round(now() - t0 * 1000) });
          return;
        }
        await sleep(100);
      }
    })());
  }
  if (sc.restartApiAt !== undefined || sc.observerDropAt !== undefined) {
    faults.push((async () => {
      // Wait for the round's t0 via the observer's latest tick timing.
      for (let i = 0; i < 6000; i++) {
        // Only the window's own round (set once offered) can time its faults.
        const last = obsTicks[obsTicks.length - 1];
        const t0 = last && last.round === currentRound ? Number(last.tick.timing.t0) : 0;
        if (t0) {
          if (sc.observerDropAt !== undefined) {
            await sleep(Math.max(0, t0 * 1000 + sc.observerDropAt - now()));
            observer.drop();
            log({ step: "fault", kind: "observer_drop", window: idx });
          }
          if (sc.restartApiAt !== undefined) {
            await sleep(Math.max(0, t0 * 1000 + sc.restartApiAt - now()));
            const t = now();
            await run(STACK, ["restart-api"]);
            log({ step: "fault", kind: "api_restart", window: idx, ms: Math.round(now() - t) });
          }
          return;
        }
        await sleep(100);
      }
    })());
  }
  const W = await window(idx, sc);
  await Promise.all(faults);
  return W;
}

let i = Number(arg("--start-index", "0"));
for (const name of PLAN) {
  try {
    await withFaults(i, scenario(name));
  } catch (e) {
    log({ step: "window_error", window: i, scenario: name, error: (e as Error).stack?.slice(0, 600) });
    jl("windows.jsonl", { window: i, scenario: name, error: (e as Error).message });
  }
  i++;
}
writeFileSync(resolve(OUT, "done.json"), JSON.stringify({ finished_at: new Date().toISOString(), windows: i, observer_ticks: obsTicks.length }));
observer.stop();
players.forEach((p) => p.stop());
log({ step: "done", out: OUT });
process.exit(0);

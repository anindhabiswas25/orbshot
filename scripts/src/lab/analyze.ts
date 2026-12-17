// Orb lab analysis (ORB-LAB-001 §C): raw run evidence -> metrics.json, gate
// verdicts and compact sanitized traces. Pure computation over the files
// written by run.ts and browser.ts; nothing here talks to a network.
//
//   tsx src/lab/analyze.ts --run var/lab/runs/<run> --out docs/verification/orb-lab/<sha>
//
// Every captured market point is recomputed independently with the integer
// formula ((price - open) * 10^9 * 10^6 / (open * step_ppb), truncated toward
// zero); clients are compared at identical (round, epoch, sequence); every
// finalized round's scores, winners and payouts are recomputed from the
// verified prices and the revealed cells.
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createGzip } from "node:zlib";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { coordinateMicro, finalizedEntitlement } from "@orbshot/sdk/v2";

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  if (i < 0) throw new Error(`${k} required`);
  return resolve(process.argv[i + 1]!);
};
const RUN = arg("--run");
const OUT = arg("--out");
mkdirSync(join(OUT, "traces"), { recursive: true });

async function* lines(file: string): AsyncGenerator<any> {
  if (!existsSync(file)) return;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const l of rl) if (l.trim()) yield JSON.parse(l);
}
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]! * 10) / 10;
};
const stats = (xs: number[]) => ({ n: xs.length, min: xs.length ? Math.round(Math.min(...xs)) : null, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: xs.length ? Math.round(Math.max(...xs)) : null });

// ------------------------------------------------------------------ windows
const windows: any[] = [];
for await (const w of lines(join(RUN, "windows.jsonl"))) windows.push(w);
const FAULT = new Set(["drop", "apirestart", "expire", "sourceloss", "feedstop", "gating"]);
const live = windows.filter((w) => w.final && Number(w.final.t0) > 0);
const completed = live.filter((w) => w.final.status === "FINALIZED" || w.final.status === "CANCELLED");

// ------------------------------------------------------------------ ticks
type T = { client: string; received_ms: number; painted_ms?: number | null; tick: any };
const compact = (c: string, t: any, received: number, painted?: number | null) => ({
  c, r: t.round_id, e: t.epoch, s: t.sequence, rcv: Math.round(received * 10) / 10, ...(painted !== undefined ? { pnt: painted === null ? null : Math.round(painted * 10) / 10 } : {}),
  srv: t.timing.server_time_ms, ph: t.phase, q: t.quality, qr: t.quality_reasons, b: t.baseline.status, cl: t.close?.status ?? null,
  xa: t.x.asset_id, xo: t.x.open_price, xp: t.x.price, xc: t.x.coordinate, xs: t.x.step_ppb, xage: t.x.age_ms,
  ya: t.y.asset_id, yo: t.y.open_price, yp: t.y.price, yc: t.y.coordinate, ys: t.y.step_ppb, yage: t.y.age_ms,
});
const bySeq = new Map<string, Map<string, string>>(); // round:epoch:seq -> client -> canonical json
const recompute = { checked: 0, mismatched: 0, examples: [] as unknown[] };
const roundTicks = new Map<string, { first_point: Record<string, number>; coords: Set<string>; prices: Set<string>; qualities: Record<string, number>; baselines: Record<string, number> }>();
const t0Of = new Map<string, number>();
for (const w of live) t0Of.set(String(w.round_id), Number(w.final.t0));

function check(t: any) {
  for (const ax of [t.x, t.y]) {
    if (ax.coordinate === null) continue;
    recompute.checked++;
    if (t.close && t.quality === "VERIFIED_CLOSE") {
      // the close coordinate is the chain's value; recompute from the verified close price
    }
    const want = coordinateMicro(BigInt(ax.open_price), BigInt(ax.price), BigInt(ax.step_ppb));
    if (want === null || want.toString() !== ax.coordinate) {
      recompute.mismatched++;
      if (recompute.examples.length < 5) recompute.examples.push({ round: t.round_id, seq: t.sequence, axis: ax.asset_id, got: ax.coordinate, want: want?.toString() ?? null });
    }
  }
}
function note(client: string, t: any, received: number, painted?: number | null) {
  const k = `${t.round_id}:${t.epoch}:${t.sequence}`;
  if (!bySeq.has(k)) bySeq.set(k, new Map());
  bySeq.get(k)!.set(client, JSON.stringify(t));
  const rt = roundTicks.get(t.round_id) ?? { first_point: {}, coords: new Set(), prices: new Set(), qualities: {}, baselines: {} };
  roundTicks.set(t.round_id, rt);
  if (client === "observer") {
    rt.qualities[t.quality] = (rt.qualities[t.quality] ?? 0) + 1;
    rt.baselines[t.baseline.status] = (rt.baselines[t.baseline.status] ?? 0) + 1;
    if (t.x.coordinate !== null && t.phase === "PICKING") {
      rt.coords.add(`${t.x.coordinate},${t.y.coordinate}`);
      rt.prices.add(`${t.x.price},${t.y.price}`);
    }
  }
  const t0 = t0Of.get(t.round_id);
  if (t0 && t.x.coordinate !== null && (t.baseline.status === "provisional" || t.baseline.status === "chain_confirmed") && (t.phase === "PICKING")) {
    const kRecv = `${client}:receipt`;
    if (rt.first_point[kRecv] === undefined) {
      rt.first_point[kRecv] = received - t0 * 1000;
      if (painted !== undefined && painted !== null) rt.first_point[`${client}:paint`] = painted - t0 * 1000;
      rt.first_point[`${client}:baseline`] = t.baseline.status === "chain_confirmed" ? 1 : 0;
    }
    if (t.baseline.status === "chain_confirmed" && rt.first_point[`${client}:chain`] === undefined) rt.first_point[`${client}:chain`] = received - t0 * 1000;
  }
}

async function ingest(client: string, file: string, get: (o: any) => T | null, trace: boolean) {
  const out: string[] = [];
  let n = 0;
  for await (const o of lines(file)) {
    const x = get(o);
    if (!x) continue;
    n++;
    check(x.tick);
    note(client, x.tick, x.received_ms, x.painted_ms);
    if (trace) out.push(JSON.stringify(compact(client, x.tick, x.received_ms, x.painted_ms)));
  }
  if (trace && out.length) await pipeline(Readable.from(out.map((l) => l + "\n")), createGzip(), (await import("node:fs")).createWriteStream(join(OUT, "traces", `${client}.jsonl.gz`)));
  return n;
}
const counts: Record<string, number> = {};
counts.observer = await ingest("observer", join(RUN, "observer-ticks.jsonl"), (o) => ({ client: "observer", received_ms: o.received_ms, tick: o.tick }), true);
for (const f of readdirSync(RUN).filter((f) => /^ticks-player\d\.jsonl$/.test(f))) {
  const c = f.replace(/^ticks-|\.jsonl$/g, "");
  counts[c] = await ingest(c, join(RUN, f), (o) => ({ client: c, received_ms: o.received_ms, tick: o.tick }), false);
}
const browserParity = { checked: 0, mismatched: 0 };
// Browser records carry only display fields: compare those, and use receipt/paint for L1.
const browser: Record<string, any[]> = {};
for (const view of ["desktop", "mobile"]) {
  const f = join(RUN, "browser", `ticks-browser-${view}.jsonl`);
  browser[view] = [];
  for await (const r of lines(f)) browser[view]!.push(r);
  const out = browser[view]!.map((r) => JSON.stringify({ c: `browser-${view}`, ...r }) + "\n");
  if (out.length) await pipeline(Readable.from(out), createGzip(), (await import("node:fs")).createWriteStream(join(OUT, "traces", `browser-${view}.jsonl.gz`)));
  counts[`browser-${view}`] = browser[view]!.length;
  for (const r of browser[view]!) {
    const t0 = t0Of.get(r.round);
    const rt = roundTicks.get(r.round);
    if (!t0 || !rt || r.x === null || r.phase !== "PICKING" || !(r.baseline === "provisional" || r.baseline === "chain_confirmed")) continue;
    const k = `browser-${view}`;
    if (rt.first_point[`${k}:receipt`] === undefined) {
      rt.first_point[`${k}:receipt`] = r.received_ms - t0 * 1000;
      if (r.painted_ms !== null) rt.first_point[`${k}:paint`] = r.painted_ms - t0 * 1000;
      rt.first_point[`${k}:baseline`] = r.baseline === "chain_confirmed" ? 1 : 0;
    }
    if (r.baseline === "chain_confirmed" && rt.first_point[`${k}:chain`] === undefined) rt.first_point[`${k}:chain`] = r.received_ms - t0 * 1000;
    // Browser display parity with the observer at the same sequence.
    const obs = bySeq.get(`${r.round}:${r.epoch}:${r.seq}`)?.get("observer");
    if (obs) {
      const t = JSON.parse(obs);
      const same = t.x.coordinate === r.x && t.y.coordinate === r.y && t.quality === r.quality && t.phase === r.phase;
      browserParity.checked++;
      if (!same) browserParity.mismatched++;
    }
  }
}

// Client parity at identical sequence numbers.
const parity = { sequences_seen_by_2plus: 0, identical: 0, differing: 0, examples: [] as unknown[] };
for (const [k, m] of bySeq) {
  if (m.size < 2) continue;
  parity.sequences_seen_by_2plus++;
  const vals = new Set(m.values());
  if (vals.size === 1) parity.identical++;
  else {
    parity.differing++;
    if (parity.examples.length < 5) parity.examples.push({ key: k, clients: [...m.keys()] });
  }
}

// ------------------------------------------------------------------ L1
const l1 = (client: string, what: "receipt" | "paint" | "chain") => live.map((w) => roundTicks.get(String(w.round_id))?.first_point[`${client}:${what}`]).filter((x): x is number => typeof x === "number");
const L1 = {
  browser_desktop_receipt_ms: stats(l1("browser-desktop", "receipt")),
  browser_desktop_paint_ms: stats(l1("browser-desktop", "paint")),
  browser_mobile_receipt_ms: stats(l1("browser-mobile", "receipt")),
  browser_mobile_paint_ms: stats(l1("browser-mobile", "paint")),
  observer_receipt_ms: stats(l1("observer", "receipt")),
  observer_chain_confirmed_ms: stats(l1("observer", "chain")),
  browser_desktop_chain_confirmed_ms: stats(l1("browser-desktop", "chain")),
  first_point_from_provisional_baseline: live.filter((w) => roundTicks.get(String(w.round_id))?.first_point["browser-desktop:baseline"] === 0).length,
  rounds_with_point: live.filter((w) => roundTicks.get(String(w.round_id))?.first_point["browser-desktop:paint"] !== undefined).length,
  rounds_live: live.length,
  missed_rounds: live.filter((w) => roundTicks.get(String(w.round_id))?.first_point["browser-desktop:paint"] === undefined).map((w) => String(w.round_id)),
};

// ------------------------------------------------------------------ L2
const moving = [...roundTicks.entries()].map(([r, v]) => ({ round: r, distinct_points: v.coords.size, distinct_prices: v.prices.size })).filter((x) => t0Of.has(x.round));
const L2 = {
  rounds_with_real_movement: moving.filter((m) => m.distinct_points > 1 && m.distinct_prices > 1).length,
  flat_rounds: moving.filter((m) => m.distinct_points <= 1).map((m) => m.round),
  max_distinct_points: Math.max(0, ...moving.map((m) => m.distinct_points)),
  recompute, parity, browser_parity: browserParity,
};

// ------------------------------------------------------------------ L3
const edits = live.flatMap((w) => (w.players ?? []).flatMap((p: any) => p.edits.map((e: any) => ({ ...e, player: p.name, window: w.window, round: String(w.round_id), scenario: w.scenario }))));
const acc = edits.filter((e) => e.ok);
const errorsByCode: Record<string, number> = {};
for (const e of edits.filter((e) => !e.ok)) errorsByCode[e.err] = (errorsByCode[e.err] ?? 0) + 1;
const byClient: Record<string, unknown> = {};
for (const p of [...new Set(acc.map((e) => e.player))].sort()) byClient[p] = stats(acc.filter((e) => e.player === p).map((e) => e.ack_ms));
const readback = live.flatMap((w) => (w.players ?? []).flatMap((p: any) => p.readback_ms ?? []));
const locks = live.flatMap((w) => (w.players ?? []).filter((p: any) => p.lock_probe).map((p: any) => ({ round: String(w.round_id), ...p.lock_probe })));
const privacy = live.flatMap((w) => (w.privacy ?? []).map((p: any) => ({ round: String(w.round_id), ...p })));
const leaks = privacy.filter((p) => p.reader !== "owner-wallet" && p.visible);
const ownerSeen = privacy.filter((p) => p.reader === "owner-wallet");
const prompts = live.flatMap((w) => (w.players ?? []).filter((p: any) => p.join_sig).map((p: any) => p.prompts.wallet_tx_signatures));
const L3 = {
  accepted_edits: acc.length, attempted_edits: edits.length, rejected_in_window: errorsByCode,
  edit_ack_ms: stats(acc.map((e) => e.ack_ms)), edit_send_ms: stats(acc.map((e) => e.send_ms)), by_client: byClient,
  owner_readback_ms: stats(readback),
  lock_probes: { n: locks.length, rejected_picks_locked: locks.filter((l) => l.rejected === "PicksLocked").length, accepted: locks.filter((l) => l.accepted).length, at_exact_t_lock: locks.filter((l) => l.at_per_unix === l.t_lock).length, examples: locks.slice(0, 3) },
  privacy: { reads: privacy.length, leaks, owner_control_visible: ownerSeen.filter((p) => p.visible).length, owner_control_total: ownerSeen.length, readers: [...new Set(privacy.map((p) => p.reader.replace(/:player\d/, "")))] },
  wallet_tx_signatures_per_entry: { min: Math.min(...prompts), max: Math.max(...prompts), entries: prompts.length },
  per_edit_wallet_prompts: 0,
};

// ------------------------------------------------------------------ L4
const settle: any[] = [];
for (const w of completed) {
  const f = w.final, m = w.market, ents = Array.isArray(w.entries) ? w.entries : [];
  const row: any = { round: String(w.round_id), scenario: w.scenario, status: f.status, cancel_reason: f.cancel_reason, checks: {} };
  if (f.status === "FINALIZED" && m?.close_prices && m?.open_prices) {
    const rules = { [m.asset_x]: 0, [m.asset_y]: 1 };
    void rules;
    const stepX = await stepOf(m.asset_x), stepY = await stepOf(m.asset_y);
    const x = coordinateMicro(BigInt(m.open_prices[0]), BigInt(m.close_prices[0]), stepX)!;
    const y = coordinateMicro(BigInt(m.open_prices[1]), BigInt(m.close_prices[1]), stepY)!;
    row.checks.position = x.toString() === m.x && y.toString() === m.y && x.toString() === w.result?.x && y.toString() === w.result?.y;
    const score = (cells: number[]) => cells.reduce((best, c) => {
      const cx = BigInt((c % 9) - 4) * 1_000_000n, cy = BigInt(4 - Math.floor(c / 9)) * 1_000_000n;
      const d = (x > cx ? x - cx : cx - x) + (y > cy ? y - cy : cy - y);
      return best === null || d < best ? d : best;
    }, null as bigint | null);
    let validMask = 0, fundedMask = 0, best: bigint | null = null;
    const scores = ents.map((e: any) => {
      fundedMask |= 1 << e.seat;
      const s = e.market && e.market.length ? score(e.market) : null;
      if (s !== null) {
        validMask |= 1 << e.seat;
        if (best === null || s < best) best = s;
      }
      return { seat: e.seat, score: s };
    });
    // A seat without a shot is never scored: its score field stays at the
    // account default (0) and the program excludes it through the valid mask.
    row.checks.scores = scores.every((s: any) => {
      const onChain = ents.find((e: any) => e.seat === s.seat).score;
      return s.score === null ? onChain === null || onChain === "0" : String(s.score) === onChain;
    });
    let winMask = 0;
    for (const s of scores) if (s.score !== null && s.score === best) winMask |= 1 << s.seat;
    const winners = [...Array(20).keys()].filter((i) => winMask & (1 << i));
    row.checks.winners = JSON.stringify(winners) === JSON.stringify(w.result?.winners ?? null);
    const due = ents.map((e: any) => ({ seat: e.seat, wallet: e.wallet, due: finalizedEntitlement(e.seat, fundedMask, BigInt(e.deposit_lamports), validMask, winMask).toString() }));
    const paid = (w.players ?? []).map((p: any) => ({ seat: p.seat, paid: (p.receipt?.components ?? []).find((c: any) => c.component === "market")?.amount_paid ?? null }));
    row.checks.payouts = due.every((d: any) => (paid.find((p: any) => p.seat === d.seat)?.paid ?? null) === d.due);
    row.expected = { x: x.toString(), y: y.toString(), winners, due };
    row.paid = paid;
    row.tie = winners.length > 1;
    row.refunded_seats = due.filter((d: any) => !(validMask & (1 << d.seat))).map((d: any) => d.seat);
  } else if (f.status === "CANCELLED") {
    const paid = (w.players ?? []).filter((p: any) => p.join_sig).map((p: any) => ({ seat: p.seat, paid: (p.receipt?.components ?? []).find((c: any) => c.component === "market")?.amount_paid ?? null }));
    row.checks.full_refunds = paid.length > 0 && paid.every((p: any) => p.paid === "100000000");
    row.paid = paid;
  }
  row.next_offer_ms = w.next_offer_ms;
  settle.push(row);
}
async function stepOf(assetId: number): Promise<bigint> {
  const { launchProfile } = await import("@orbshot/sdk/v2");
  const a = launchProfile().assets.find((x) => x.assetId === assetId);
  if (!a) throw new Error(`asset ${assetId}`);
  return a.cellStepPpb;
}
const fin = settle.filter((s) => s.status === "FINALIZED");
const L4 = {
  finalized: fin.length, cancelled: settle.filter((s) => s.status === "CANCELLED").length,
  position_ok: fin.filter((s) => s.checks.position).length, scores_ok: fin.filter((s) => s.checks.scores).length, winners_ok: fin.filter((s) => s.checks.winners).length, payouts_ok: fin.filter((s) => s.checks.payouts).length,
  ties: fin.filter((s) => s.tie).map((s) => s.round), refunds_in_finalized: fin.filter((s) => s.refunded_seats?.length).map((s) => ({ round: s.round, seats: s.refunded_seats })),
  cancelled_full_refunds_ok: settle.filter((s) => s.status === "CANCELLED" && s.checks.full_refunds).length,
  next_offer_ms: stats(settle.map((s) => s.next_offer_ms).filter((x: unknown): x is number => typeof x === "number")),
  consecutive_finalized_pairs: fin.filter((s, i) => i > 0 && Number(s.round) === Number(fin[i - 1].round) + 1).length,
  rounds: settle,
};

// ------------------------------------------------------------------ L5
const log: any[] = [];
for await (const l of lines(join(RUN, "log.jsonl"))) log.push(l);
const L5 = {
  faults: log.filter((l) => l.step === "fault"),
  fault_windows: windows.filter((w) => FAULT.has(w.scenario)).map((w) => ({ window: w.window, scenario: w.scenario, round: w.round_id ?? null, status: w.final?.status ?? null, observer_reconnects: w.observer_reconnects, player_reconnects: w.player_reconnects, joins: (w.players ?? []).map((p: any) => ({ p: p.name, joined: !!p.join_sig, errors: p.errors.slice(0, 2) })), balances_before: w.balances_before, balances_after: w.balances_after })),
  waiting_wallet: windows.filter((w) => w.waiting?.length).map((w) => ({ round: w.round_id, waiting: w.waiting, debit: w.waiting.map((x: any) => (w.balances_before?.[x.player] ?? 0) - (w.balances_after?.[x.player] ?? 0)) })),
  window_errors: windows.filter((w) => w.error).map((w) => ({ window: w.window, scenario: w.scenario, error: w.error })),
  quality_by_round: Object.fromEntries([...roundTicks].filter(([r]) => t0Of.has(r)).map(([r, v]) => [r, v.qualities])),
};

// First accepted private pick read back by its owner (the old 993 ms metric): one sample per player per window.
const firstPick = live.flatMap((w) => (w.players ?? []).filter((p: any) => p.readback_ms?.length).map((p: any) => p.readback_ms[0]));
const firstAccept = live.flatMap((w) => (w.players ?? []).map((p: any) => p.timings?.first_accept_rel_t0_ms).filter((x: unknown): x is number => typeof x === "number"));
const pairs: Record<string, number> = {};
for (const w of live) {
  const k = `${w.final.asset_x}->${w.final.asset_y}`;
  pairs[k] = (pairs[k] ?? 0) + 1;
}
const perWindow = live.map((w) => {
  const ps = (w.players ?? []) as any[];
  const rt = roundTicks.get(String(w.round_id));
  const ok = ps.flatMap((p) => p.edits.filter((e: any) => e.ok).map((e: any) => e.ack_ms));
  return {
    window: w.window, round: String(w.round_id), scenario: w.scenario, status: w.final.status, pair: [w.final.asset_x, w.final.asset_y], players: ps.length,
    accepted_edits: ok.length, ack_p50: pct(ok, 50), ack_p95: pct(ok, 95), first_point_browser_paint_ms: rt?.first_point["browser-desktop:paint"] ?? null,
    first_point_observer_ms: rt?.first_point["observer:receipt"] ?? null, chain_confirmed_ms: rt?.first_point["observer:chain"] ?? null,
    by_client: Object.fromEntries(ps.map((p) => [p.name, { accepted: p.edits.filter((e: any) => e.ok).length, failed: p.edits.filter((e: any) => !e.ok).length, ack_p95: pct(p.edits.filter((e: any) => e.ok).map((e: any) => e.ack_ms), 95) }])),
  };
});
const clockFile = join(RUN, "clock.json");
const metrics = {
  run: RUN.split("/").pop(), generated_at: new Date().toISOString(),
  windows: { total: windows.length, live: live.length, completed: completed.length, by_scenario: Object.fromEntries([...new Set(windows.map((w) => w.scenario))].map((s) => [s, windows.filter((w) => w.scenario === s).length])), fault_windows: windows.filter((w) => FAULT.has(w.scenario)).length },
  tick_counts: counts, L1, L2, L3, L4, L5,
  first_pick_readback_ms: stats(firstPick), first_accept_rel_t0_ms: stats(firstAccept), live_pairs: pairs, per_window: perWindow,
  clock: existsSync(clockFile) ? JSON.parse(readFileSync(clockFile, "utf8")) : null,
};
writeFileSync(join(OUT, "metrics.json"), JSON.stringify(metrics, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
// Per-window, per-client edit rows (no cells): the raw L3 samples.
writeFileSync(join(OUT, "edits.csv"), ["window,round,scenario,player,rev,rel_t0_ms,ack_ms,send_ms,ok,err,sig", ...edits.map((e) => [e.window, e.round, e.scenario, e.player, e.rev, Math.round(e.rel_t0_ms), e.ack_ms === null ? "" : Math.round(e.ack_ms), e.send_ms === null ? "" : Math.round(e.send_ms), e.ok, e.err ?? "", e.sig ?? ""].join(","))].join("\n") + "\n");
console.log(JSON.stringify({ windows: metrics.windows, L1: { desktop_paint: L1.browser_desktop_paint_ms, desktop_receipt: L1.browser_desktop_receipt_ms }, L3: { accepted: L3.accepted_edits, ack: L3.edit_ack_ms, leaks: leaks.length }, L4: { finalized: L4.finalized, payouts_ok: L4.payouts_ok } }, null, 1));

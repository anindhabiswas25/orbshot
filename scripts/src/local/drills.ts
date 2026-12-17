// Runtime drills on the local combined stack (ORB-QA-003 §2). Valueless
// local funds only. Each drill drives a real game through the lab runner
// (src/lab/run.ts) and breaks one runtime piece at a defined point:
//
//   cold_start      every service stopped, then started: time to ready through
//                   the web origin, then a full mining game
//   sigterm         worker SIGTERM while a round is preparing: the lease is
//                   handed back, the restarted worker finishes the round
//   lease_handover  a hot standby holds no lease; the leader is SIGKILLed
//                   mid-round; the standby takes over after the lease expires
//   stale_leader    the leader is frozen (SIGSTOP) past its lease; the other
//                   worker leads; the old one resumes and must be fenced
//   api_restart     the API restarts during picking (lab scenario apirestart)
//   db_restore      dump, drop, recreate and restore the database with the
//                   services stopped; the restored stack plays a game
//   rpc_unavailable worker and API reach the chain through a proxy that drops
//                   every connection for 20 s while a round prepares
//
// After every drill: no action key confirmed twice, the round reached an
// outcome (FINALIZED or CANCELLED with refunds), and its cleanup completed.
//
//   tsx --env-file=../.env src/local/drills.ts --out DIR [--only a,b]

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { ROOT } from "./env.ts";

const run = promisify(execFile);
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const OUT = resolve(arg("--out", resolve(ROOT, `var/local/drills/${new Date().toISOString().replace(/[:.]/g, "-")}`))!);
const ONLY = arg("--only")?.split(",");
mkdirSync(OUT, { recursive: true });
const STACK = resolve(ROOT, "scripts/local/local-combined.sh");
const TSX = resolve(ROOT, "scripts/node_modules/.bin/tsx");
const API = "http://127.0.0.1:8091";
const WEB = "http://127.0.0.1:5180";
const PROXY = "http://127.0.0.1:8898";
const DB_URL = (process.env.DATABASE_URL ?? "").replace(/\/[^/]+$/, "/orbshot_local");
const PG_CONTAINER = process.env.ORB_PG_CONTAINER ?? "orbshot-postgres-1";
const deployment = JSON.parse(readFileSync(resolve(ROOT, "var/local/deployment.json"), "utf8"));
const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (o: object) => {
  const line = JSON.stringify({ t: new Date().toISOString(), ...o });
  console.log(line);
  appendFileSync(resolve(OUT, "drills.log.jsonl"), line + "\n");
};

async function stack(...args: string[]) {
  const t = now();
  const { stdout } = await run(STACK, args, { env: { ...process.env }, timeout: 180_000 });
  return { out: stdout.trim(), ms: now() - t };
}
async function stackEnv(env: Record<string, string>, ...args: string[]) {
  const t = now();
  const { stdout } = await run(STACK, args, { env: { ...process.env, ...env }, timeout: 180_000 });
  return { out: stdout.trim(), ms: now() - t };
}
const json = async (url: string) => fetch(url, { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null) as Promise<any>;
const current = async () => (await json(`${API}/v2/rounds/current`))?.data ?? null;
async function lastRoundId() {
  const r = await current();
  return r ? BigInt(r.round_id) : 0n;
}
/** Wait for a round newer than `after` to satisfy `pred`. */
async function waitRound(after: bigint, pred: (r: any) => boolean, timeoutMs: number) {
  const t = now();
  while (now() - t < timeoutMs) {
    const r = await current();
    if (r && BigInt(r.round_id) > after && pred(r)) return r;
    await sleep(200);
  }
  throw new Error(`no round > ${after} matched within ${timeoutMs} ms`);
}
async function readyVia(base: string) {
  const r = await json(`${base}/v2/health/ready`);
  return r?.data ?? r;
}
async function waitReady(base: string, timeoutMs: number) {
  const t = now();
  while (now() - t < timeoutMs) {
    const r = await readyVia(base);
    if (r?.ready === true) return { ms: now() - t, detail: r };
    await sleep(250);
  }
  return { ms: null, detail: await readyVia(base) };
}
async function db<T = any>(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: DB_URL });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}
const arena = async () => (await db(`select leader, epoch::text, lease_until, lease_until > now() as live from arena_state where cluster=$1 and program_id=$2`, [deployment.genesis, deployment.program_id]))[0];
const childPid = async (name: string) => {
  const p = readFileSync(resolve(ROOT, `var/local/pids/${name}`), "utf8").trim();
  const { stdout } = await run("pgrep", ["-P", p]).catch(() => ({ stdout: "" }));
  return Number(stdout.trim().split("\n")[0] || p);
};

/** One game through the lab runner, in the background. */
function game(drill: string, plan = "mine2"): { proc: ChildProcess; done: Promise<any> } {
  const out = resolve(OUT, drill);
  mkdirSync(out, { recursive: true });
  const proc = spawn(TSX, ["src/lab/run.ts", "--plan", plan, "--out", out], { cwd: resolve(ROOT, "scripts"), env: { ...process.env, ORB_LAB_TARGET: "local" }, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout!.on("data", (b) => appendFileSync(resolve(out, "run.log"), b));
  proc.stderr!.on("data", (b) => appendFileSync(resolve(out, "run.log"), b));
  const done = new Promise<any>((res) => proc.on("exit", (code) => {
    let windows: any[] = [];
    try {
      windows = readFileSync(resolve(out, "windows.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { /* none */ }
    res({ code, windows: windows.map((w) => ({ round: w.round_id ?? null, status: w.final?.status ?? null, cancel_reason: w.final?.cancel_reason ?? w.result?.cancel_reason ?? null, error: w.error ?? null, seated: w.seated })) });
  }));
  return { proc, done };
}

/** Post-conditions for every round a drill touched. */
async function verify(rounds: string[]) {
  const out: any[] = [];
  for (const id of rounds) {
    // Cleanup may still be running; give it up to two minutes.
    let state: string | null = null;
    for (let i = 0; i < 120; i++) {
      state = (await db(`select state from round_cleanup where cluster=$1 and program_id=$2 and round_id=$3`, [deployment.genesis, deployment.program_id, id]))[0]?.state ?? null;
      if (state === "done") break;
      await sleep(1000);
    }
    const pubkey = (await json(`${API}/v2/rounds/${id}`))?.data ?? null;
    const dup = await db(`select action_key, count(*)::int as n from tx_attempts where cluster=$1 and program_id=$2 and action_key like $3 and status='confirmed' group by action_key having count(*) > 1`, [deployment.genesis, deployment.program_id, `%:${id}:%`]);
    const result = (await json(`${API}/v2/rounds/${id}/result`))?.data ?? null;
    out.push({ round: id, status: pubkey?.status ?? result?.kind ?? null, completed: result?.completed ?? null, cleanup: state, duplicate_confirmed_action_keys: dup, outstanding_seats: result?.outstanding_seats ?? null });
  }
  return out;
}

const results: any[] = [];
async function drill(name: string, fn: () => Promise<any>) {
  if (ONLY && !ONLY.includes(name)) return;
  const t = now();
  log({ drill: name, step: "start" });
  try {
    const r = await fn();
    const checks = r.rounds ? await verify(r.rounds) : [];
    const pass = (r.pass ?? true) && checks.every((c) => c.cleanup === "done" && c.duplicate_confirmed_action_keys.length === 0 && ["FINALIZED", "CANCELLED"].includes(c.status));
    results.push({ drill: name, verdict: pass ? "PASS" : "FAIL", ms: now() - t, ...r, checks });
    log({ drill: name, step: "end", verdict: pass ? "PASS" : "FAIL" });
  } catch (e) {
    results.push({ drill: name, verdict: "FAIL", ms: now() - t, error: (e as Error).stack?.slice(0, 800) });
    log({ drill: name, step: "error", error: (e as Error).message });
  }
  writeFileSync(resolve(OUT, "drills.json"), JSON.stringify(results, null, 1));
}

// ------------------------------------------------------------------ drills

await drill("cold_start", async () => {
  const stops = [await stack("stop-worker"), await stack("stop-api"), await stack("stop-gateway")];
  const downReady = await readyVia(WEB);
  const t = now();
  await stack("start-gateway");
  await stack("start-api");
  await stack("start-worker");
  const ready = await waitReady(WEB, 120_000);
  const startToReadyMs = now() - t;
  const g = game("cold_start");
  const res = await g.done;
  return { stops: stops.map((s) => s.out), ready_while_down: downReady?.ready ?? null, start_to_ready_ms: startToReadyMs, ready_detail: ready.detail?.reasons ?? null, game: res, rounds: res.windows.map((w: any) => w.round).filter(Boolean), pass: ready.ms !== null && res.windows.every((w: any) => w.status) };
});

await drill("sigterm", async () => {
  const before = await lastRoundId();
  const g = game("sigterm");
  const r = await waitRound(before, (x) => x.status === "PREPARING", 300_000);
  const a0 = await arena();
  const stop = await stack("stop-worker", "TERM");
  const a1 = await arena();
  await sleep(3000);
  const start = await stack("start-worker");
  await sleep(4000);
  const a2 = await arena();
  const res = await g.done;
  return { round: r.round_id, at_status: r.status, stop_ms: stop.ms, lease_before: a0, lease_after_stop: a1, lease_after_restart: a2, lease_released_on_term: a1 && !a1.live, game: res, rounds: [r.round_id], pass: !!a1 && !a1.live };
});

await drill("lease_handover", async () => {
  await stack("start-standby");
  await sleep(6000);
  const a0 = await arena();
  const before = await lastRoundId();
  const g = game("lease_handover");
  const r = await waitRound(before, (x) => x.status === "SCHEDULED" || x.status === "PREPARING", 300_000);
  const killedAt = now();
  await stack("stop-worker", "KILL");
  let a1 = await arena();
  while (now() - killedAt < 120_000 && !String(a1?.leader).startsWith("standby")) {
    await sleep(500);
    a1 = await arena();
  }
  const handoverMs = now() - killedAt;
  const res = await g.done;
  // Back to a primary + standby pair, the primary taking over on the next expiry.
  await stack("start-worker");
  return { round: r.round_id, killed_at_status: r.status, lease_before: a0, lease_after: a1, handover_ms: handoverMs, lease_ms: Number(process.env.WORKER_LEASE_MS ?? 60000), game: res, rounds: [r.round_id], pass: String(a1?.leader).startsWith("standby") };
});

await drill("stale_leader", async () => {
  // Whoever leads now is frozen past its lease; the other takes over; the frozen one resumes.
  const a0 = await arena();
  const frozen = String(a0?.leader).startsWith("standby") ? "worker2" : "worker";
  const pid = await childPid(frozen);
  const before = await lastRoundId();
  const g = game("stale_leader");
  const r = await waitRound(before, (x) => x.status === "PREPARING", 300_000);
  process.kill(pid, "SIGSTOP");
  const frozeAt = now();
  let a1 = await arena();
  while (now() - frozeAt < 120_000 && a1?.leader === a0?.leader && a1?.epoch === a0?.epoch) {
    await sleep(500);
    a1 = await arena();
  }
  const takeoverMs = now() - frozeAt;
  const logFile = resolve(ROOT, `var/local/logs/${frozen}.log`);
  const logLenBefore = readFileSync(logFile, "utf8").length;
  process.kill(pid, "SIGCONT");
  await sleep(15_000);
  const resumed = readFileSync(logFile, "utf8").slice(logLenBefore).split("\n").filter(Boolean).slice(0, 40);
  const fencedOrIdle = resumed.filter((l) => /"kind":"(fenced|not_leader)"/.test(l)).length;
  const actedAsLeader = resumed.filter((l) => /"kind":"(signing|progress)"/.test(l)).length;
  const res = await g.done;
  await stack("stop-standby");
  return { round: r.round_id, frozen, lease_before: a0, lease_after: a1, takeover_ms: takeoverMs, resumed_fenced_or_not_leader_ticks: fencedOrIdle, resumed_leader_ticks: actedAsLeader, resumed_log_sample: resumed.slice(0, 6), game: res, rounds: [r.round_id], pass: a1?.epoch !== a0?.epoch && fencedOrIdle > 0 };
});

await drill("api_restart", async () => {
  const g = game("api_restart", "apirestart");
  const res = await g.done;
  const ready = await waitReady(WEB, 30_000);
  return { game: res, ready_after_ms: ready.ms, rounds: res.windows.map((w: any) => w.round).filter(Boolean), pass: ready.ms !== null };
});

await drill("db_restore", async () => {
  const counts = async () => Object.fromEntries(await Promise.all(["round_cleanup", "settlement_components", "tx_attempts", "arena_queue", "round_archive"].map(async (t) => [t, Number((await db(`select count(*) from ${t}`).catch(() => [{ count: -1 }]))[0].count)] as const)));
  await stack("stop-worker");
  await stack("stop-api");
  await stack("stop-gateway");
  const before = await counts();
  const dump = resolve(OUT, "orbshot_local.pgdump");
  const d = await run("sh", ["-c", `docker exec ${PG_CONTAINER} pg_dump -U orbshot -d orbshot_local --format=custom --no-owner > '${dump}'`]);
  void d;
  const t = now();
  await run("docker", ["exec", PG_CONTAINER, "psql", "-U", "orbshot", "-d", "orbshot", "-c", "drop database orbshot_local with (force)"]);
  await run("docker", ["exec", PG_CONTAINER, "psql", "-U", "orbshot", "-d", "orbshot", "-c", "create database orbshot_local"]);
  await run("sh", ["-c", `docker exec -i ${PG_CONTAINER} pg_restore -U orbshot -d orbshot_local --no-owner < '${dump}'`]);
  const restoreMs = now() - t;
  const after = await counts();
  await stack("start-gateway");
  await stack("start-api");
  await stack("start-worker");
  const ready = await waitReady(WEB, 120_000);
  const g = game("db_restore");
  const res = await g.done;
  return { counts_before: before, counts_after_restore: after, identical: JSON.stringify(before) === JSON.stringify(after), restore_ms: restoreMs, ready_ms: ready.ms, game: res, rounds: res.windows.map((w: any) => w.round).filter(Boolean), pass: JSON.stringify(before) === JSON.stringify(after) && ready.ms !== null };
});

await drill("rpc_unavailable", async () => {
  const proxy = spawn(TSX, ["src/local/rpc-proxy.ts"], { cwd: resolve(ROOT, "scripts"), stdio: ["ignore", "pipe", "pipe"] });
  await sleep(2500);
  const via = { LOCAL_RPC_URL: PROXY };
  await stack("stop-worker");
  await stack("stop-api");
  await stackEnv(via, "start-api");
  await stackEnv(via, "start-worker");
  await waitReady(WEB, 60_000);
  const before = await lastRoundId();
  const g = game("rpc_unavailable");
  const r = await waitRound(before, (x) => x.status === "PREPARING", 300_000);
  await fetch(`${PROXY}/__fault?ms=20000`, { method: "POST" });
  const during: any[] = [];
  for (let i = 0; i < 8; i++) {
    await sleep(2000);
    const rd = await readyVia(WEB);
    during.push({ at_ms: (i + 1) * 2000, ready: rd?.ready ?? null, reasons: rd?.reasons ?? rd?.error ?? null });
  }
  const res = await g.done;
  const pstat = await json(`${PROXY}/__status`);
  await stack("stop-worker");
  await stack("stop-api");
  await stack("start-api");
  await stack("start-worker");
  proxy.kill("SIGTERM");
  const ready = await waitReady(WEB, 60_000);
  return { round: r.round_id, outage_ms: 20000, readiness_during_outage: during, proxy: { refused: pstat?.refused, forwarded: pstat?.forwarded }, ready_after_ms: ready.ms, game: res, rounds: [r.round_id], pass: ready.ms !== null };
});

writeFileSync(resolve(OUT, "drills.json"), JSON.stringify(results, null, 1));
log({ step: "done", out: OUT, verdicts: Object.fromEntries(results.map((r) => [r.drill, r.verdict])) });
process.exit(results.every((r) => r.verdict === "PASS") ? 0 : 1);

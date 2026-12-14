// Step 7 exit gate on devnet (T13, T22, PRD §15 "three wallets via CLI/SDK"):
//   api, market-gateway and worker run as real processes. The worker drives
//   the round but is told not to claim (KEEPER_AUTO_CLAIM=false).
//   Three wallets play one round only through the CLI (packages/cli):
//     join (API template, inspected, signed locally) -> private replacements
//     straight to the TEE (revisions 1..3, one clear) -> watch the public
//     stream -> verify the proof bundle -> claim (one with a separate fee payer).
//   A and B end on the same cells (multi-winner tie); C ends far away and
//   its claim must be refused. Then a second lobby is cancelled by timeout
//   from the CLI (worker observe-only) and the lone entrant is refunded.
// Checks: every stream message matches ws.schema.json; nothing about shots
// before close; the live orb used the round's certified feeds at >= 5 Hz with
// p95 age < 1 s; payouts exact; the worker sent no claim.
//
//   pnpm --filter @orbshot/scripts devnet-step7
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { coordinate } from "@orbshot/sdk";
import { getShotPda, getVaultPda } from "@orbshot/sdk/client";
import {
  assert, assertDevnet, balance, chainTime, clearEmptyLobby, closeVault, configPda, conn, accounts, log, players, recoverStuckRound, root, sleep, sweep,
  waitUntil, writeEvidence,
} from "./devnet.ts";
import { teeConnection } from "./per.ts";

const API_PORT = 18080;
const API = `http://127.0.0.1:${API_PORT}`;
const RPC = process.env.SOLANA_RPC_URL!;
const runDir = new URL("var/step7/", root);
mkdirSync(runDir, { recursive: true });

// ------------------------------------------------------------ schemas

const schemaDir = new URL("packages/contracts/schemas/", root);
const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const f of readdirSync(schemaDir)) ajv.addSchema(JSON.parse(readFileSync(new URL(f, schemaDir), "utf8")));
const serverEvent = ajv.getSchema("https://orbshot.dev/schemas/ws.schema.json#/$defs/ServerEvent")!;

// ----------------------------------------------------------- services

interface Service {
  name: string;
  child: ChildProcess;
  lines: any[];
  exited: Promise<void>;
}
const services: Service[] = [];

function start(name: string, dir: string, env: Record<string, string> = {}): Service {
  const out = createWriteStream(new URL(`${name}.log`, runDir), { flags: "a" });
  const child = spawn("npx", ["tsx", "--env-file=../../.env", "src/main.ts"], {
    cwd: new URL(dir, root),
    env: { ...process.env, ...env }, // set values win over --env-file
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const s: Service = { name, child, lines: [], exited: new Promise((r) => child.on("exit", () => r())) };
  let buf = "";
  child.stdout!.on("data", (d: Buffer) => {
    out.write(d);
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        s.lines.push(JSON.parse(line));
      } catch {
        /* not JSON */
      }
    }
  });
  child.stderr!.on("data", (d: Buffer) => out.write(d));
  services.push(s);
  log("service_started", { name, env });
  return s;
}

async function stop(s: Service) {
  try {
    process.kill(-s.child.pid!, "SIGTERM");
  } catch {
    /* gone */
  }
  await Promise.race([s.exited, sleep(15_000)]);
  try {
    process.kill(-s.child.pid!, "SIGKILL");
  } catch {
    /* gone */
  }
  services.splice(services.indexOf(s), 1);
}

// ---------------------------------------------------------------- CLI

const CLI = new URL("packages/cli/bin/orbshot", root).pathname;

/** One CLI invocation with --json; returns its JSON lines and exit code. */
function cli(args: string[], timeoutMs = 600_000): Promise<{ code: number; out: any[]; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(CLI, [...args, "--json", "--api", API, "--rpc", RPC], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`orbshot ${args[0]} timed out`))), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(t);
      const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      resolve({ code: code ?? -1, out: lines, err });
    });
  });
}
async function ok(args: string[]) {
  const r = await cli(args);
  if (r.code !== 0) throw new Error(`orbshot ${args.join(" ")} failed (${r.code}): ${JSON.stringify(r.out)} ${r.err}`);
  return r.out;
}

/** `orbshot watch` as a background process collecting every message. */
function watch(roundId: string) {
  const msgs: any[] = [];
  const child = spawn(CLI, ["watch", roundId, "--json", "--api", API], { stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      msgs.push({ at: Date.now(), m: JSON.parse(buf.slice(0, i)) });
      buf = buf.slice(i + 1);
    }
  });
  return { msgs, stop: () => child.kill("SIGTERM") };
}

function keyFile(name: string, k: Keypair) {
  const p = new URL(`${name}-keypair.json`, runDir);
  writeFileSync(p, JSON.stringify(Array.from(k.secretKey)), { mode: 0o600 });
  return p.pathname;
}

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 300_000, every = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}
const statusOf = async (ref: string) => (await ok(["status", ref]))[0];
const get = async (path: string) => (await (await fetch(API + path)).json()) as any;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;

// ---------------------------------------------------------------- main

async function main() {
  await assertDevnet();
  await recoverStuckRound();
  await clearEmptyLobby();
  const startNext = BigInt((await accounts.config.fetch(configPda)).nextRoundId.toString());
  log("start", { nextRoundId: startNext });

  let worker = start("worker", "services/worker/", { KEEPER_AUTO_CLAIM: "false", KEEPER_AUTO_CREATE: "true" });
  start("api", "services/api/", { API_PORT: String(API_PORT), API_PUBLIC_URL: API });
  start("gateway", "services/market-gateway/");
  await until("api ready", async () => (await fetch(`${API}/health/ready`)).ok, 120_000);

  // ---- lobby, wallets, joins (CLI)
  const lobby = await until("worker lobby", async () => {
    const s = await statusOf("current");
    return BigInt(s.round_id) >= startNext && s.status === "LOBBY" && s;
  });
  const id = lobby.round_id as string;
  const round = lobby.round as string;
  log("lobby", { round, id });
  const [A, B, C, D, E] = (await players(5)) as [Keypair, Keypair, Keypair, Keypair, Keypair];
  const kf = { A: keyFile("A", A), B: keyFile("B", B), C: keyFile("C", C), D: keyFile("D", D), E: keyFile("E", E) };
  const stream = watch(id);
  const joins = await Promise.all([kf.A, kf.B, kf.C].map((k) => ok(["join", id, "--keypair", k])));
  log("cli_join", { sigs: joins.map((j) => j[0].signature) });

  // ---- private replacements (CLI -> TEE only). A, B end tied; C clears once, ends far.
  const plan: [string, string[]][] = [
    [kf.A, ["40", "31,40"]],
    [kf.B, ["31", "31,40"]],
    [kf.C, ["40", "", "0,8"]],
  ];
  const shots = await Promise.all(plan.map(([k, sets]) => ok(["shoot", id, "--keypair", k, "--wait", ...sets.flatMap((c) => ["--cells", c])])));
  log("cli_shoot", { revisions: shots.map((s) => s.map((x: any) => ({ rev: x.revision, cells: x.cells, ack_ms: x.ack_ms }))) });
  assert(shots.every((s, i) => s.length === plan[i]![1].length && s.every((x: any, j: number) => x.revision === j + 1)), "every replacement accepted in order");
  const ackMs = shots.flat().map((x: any) => x.ack_ms as number);

  // While input is open: the owner reads their record; another wallet cannot; the API shows no cells.
  const mine = (await ok(["my-shot", id, "--keypair", kf.A]))[0];
  const erB: Connection = await teeConnection(B);
  const foreign = await erB.getAccountInfo(getShotPda(new PublicKey(round), A.publicKey)).then((i) => (i ? "visible" : "hidden"), (e) => `denied: ${String(e.message).slice(0, 80)}`);
  const entriesDuring = await get(`/v1/rounds/${round}/entries`);
  const statusDuring = (await statusOf(id)).status;
  log("privacy_during_input", { status: statusDuring, own_read: { revision: mine.revision, cells: mine.cells }, foreign_read: foreign, api_cells: entriesDuring.data.map((e: any) => e.cells) });
  assert(mine.revision === 2 && mine.cells.join() === "31,40", "owner reads own latest revision");
  assert(foreign !== "visible", "another wallet cannot read A's record");
  assert(entriesDuring.data.every((e: any) => e.cells === null), "T22: API serves no cells before close");

  // ---- settlement by the worker; outcome and proof via CLI
  await until("terminal", async () => ["FINALIZED", "CANCELLED"].includes((await statusOf(id)).status) && "done", 400_000, 3000);
  const result = (await ok(["result", id]))[0];
  assert(result.status === "FINALIZED", `round ${result.status} ${result.cancel_reason}`);
  const verified = (await ok(["verify", id]))[0];
  log("cli_result", { winners: result.winners, x: result.x, y: result.y, seats: result.seats.map((s: any) => [s.cells, s.entitlement_lamports]) });
  log("cli_verify", { ok: verified.ok, incomplete: verified.incomplete, checks: verified.checks.map((c: any) => `${c.status} ${c.name}`) });
  assert(verified.ok && verified.incomplete.length === 0 && verified.checks.every((c: any) => c.status === "pass"), "proof bundle verifies with nothing skipped");
  assert(result.winners.join() === "0,1", `A and B tie as winners (got ${result.winners})`);
  const owed = result.seats.map((s: any) => BigInt(s.entitlement_lamports));
  assert(owed[0] === 150_000_000n && owed[1] === 150_000_000n && owed[2] === 0n, "3 x 0.1 SOL split between the two winners");

  // ---- claims via CLI: A pays its own fee; C pays B's fee; C is owed nothing.
  const cA = (await ok(["claim", id, "--keypair", kf.A]))[0];
  const cB = (await ok(["claim", id, "--keypair", kf.B, "--payer", kf.C]))[0];
  const cC = await cli(["claim", id, "--keypair", kf.C]);
  log("cli_claim", { A: cA, B: cB, C: cC.out[0] });
  assert(BigInt(cA.balance_delta) === owed[0]! - 5000n, "A receives its share minus its own fee");
  assert(BigInt(cB.balance_delta) === owed[1], "B receives exactly its share (C paid the fee)");
  assert(cC.code !== 0 && cC.out[0]?.error?.code === "NoEntitlement", "C's claim is refused");
  // Nothing owed any more: the worker closes the vault (rent back to the sponsor).
  await until("vault closed", async () => (await conn.getAccountInfo(getVaultPda(new PublicKey(round)))) === null && "closed", 120_000);
  await until("claim events", async () => stream.msgs.filter((x) => x.m.type === "claim.updated").length >= 2, 60_000, 1000);
  stream.stop();
  const workerClaims = worker.lines.filter((l) => l.step === "sent" && l.action === "claim_for").length;
  assert(workerClaims === 0, "the worker sent no claim");

  // ---- stream checks (T22) and live orb (T13)
  const msgs = stream.msgs.map((x) => x.m);
  const invalid = msgs.filter((m) => !serverEvent(m));
  assert(invalid.length === 0, `stream messages not matching ws.schema.json: ${JSON.stringify(invalid.slice(0, 2))}`);
  const finIdx = msgs.findIndex((m) => m.type === "round.finalized");
  const leaks = msgs.slice(0, finIdx).filter((m) => /"(cells|revision|shots|shot_count|shot_counts)"/.test(JSON.stringify(m)));
  assert(finIdx > 0 && leaks.length === 0, "T22: nothing about shots on the stream before close");
  const types: Record<string, number> = {};
  for (const m of msgs) types[m.type] = (types[m.type] ?? 0) + 1;

  const summary = await statusOf(id);
  const ticks = msgs.filter((m) => m.type === "market.tick");
  const live = ticks.filter((m) => m.data.phase === "active" || m.data.phase === "locked");
  const spanS = live.length > 1 ? (Number(live[live.length - 1].server_time_ms) - Number(live[0].server_time_ms)) / 1000 : 0;
  const ages = live.map((m) => Math.max(m.data.x.age_ms, m.data.y.age_ms));
  const ended = ticks.find((m) => m.data.phase === "ended");
  const proof = (await get(`/v1/rounds/${round}/proof`)).data;
  const steps = [BigInt(summary.asset_x.cell_step_ppb), BigInt(summary.asset_y.cell_step_ppb)];
  const open = proof.snapshots.open.prices.map(BigInt);
  const close = proof.snapshots.close.prices.map(BigInt);
  const endDelta = ended
    ? [0, 1].map((i) => {
        const er = BigInt(ended.data[i ? "y" : "x"].mantissa);
        return {
          price_diff_ppb: (((er - close[i]) * 1_000_000_000n) / close[i]).toString(),
          coord_diff_microcells: (coordinate(open[i], er, steps[i]!) - BigInt(i ? result.y : result.x)).toString(),
        };
      })
    : null;
  const firstProven = live.find((m) => m.data.baseline_proven);
  const t13 = {
    mapping: { x: ticks[0]?.data.x.asset_id, y: ticks[0]?.data.y.asset_id, round: [summary.asset_x.asset_id, summary.asset_y.asset_id] },
    live_ticks: live.length,
    live_rate_hz: spanS ? +(live.length / spanS).toFixed(2) : 0,
    age_ms_p50: ages.length ? pct(ages, 0.5) : null,
    age_ms_p95: ages.length ? pct(ages, 0.95) : null,
    quality: Object.fromEntries([...new Set(live.map((m) => m.data.quality))].map((q) => [q, live.filter((m) => m.data.quality === q).length])),
    baseline_proven_after_t0_ms: firstProven ? Number(firstProven.server_time_ms) - Number(summary.t0_unix_s) * 1000 : null,
    ended_tick_vs_signed_close: endDelta,
    source_timestamp_us: "null on every tick (devnet ER publish_time not maintained)",
  };
  log("stream", { messages: msgs.length, types, schema_valid: true, shot_fields_before_close: 0 });
  log("t13_live_orb", t13);
  assert(t13.mapping.x === t13.mapping.round[0] && t13.mapping.y === t13.mapping.round[1], "orb axes are the round's pair");
  assert(ticks.every((m) => m.data.x.source_timestamp_us === null && m.data.y.source_timestamp_us === null), "no synthesized source timestamp");
  assert(t13.live_rate_hz >= 5, `stream >= 5 Hz while live (got ${t13.live_rate_hz})`);
  assert((t13.age_ms_p95 ?? 1e9) < 1000, `p95 tick age < 1 s (got ${t13.age_ms_p95})`);
  assert(!!firstProven, "baseline becomes proven during the round");

  // ---- timeout refund via CLI, worker observe-only (indexes, sends nothing)
  const next = await until("next lobby", async () => {
    const s = await statusOf("current");
    return BigInt(s.round_id) > BigInt(id) && s.status === "LOBBY" && s;
  });
  await stop(worker);
  worker = start("worker-observe", "services/worker/", { KEEPER_EXECUTE: "false", KEEPER_AUTO_CLAIM: "false" });
  const dj = (await ok(["join", next.round_id, "--keypair", kf.D]))[0];
  await until("D indexed", async () => (await get(`/v1/rounds/${next.round}/entries`)).data.length === 1, 60_000);
  const early = await cli(["cancel-timeout", next.round_id, "--keypair", kf.E]);
  assert(early.out[0]?.error?.code === "NotEligible", "cancel refused before the lobby deadline");
  await waitUntil(Number(next.lobby_deadline_unix_s), "lobby deadline");
  const cancel = (await ok(["cancel-timeout", next.round_id, "--keypair", kf.E]))[0];
  await until("cancelled indexed", async () => (await statusOf(next.round_id)).status === "CANCELLED", 60_000);
  const refund = (await ok(["claim", next.round_id, "--keypair", kf.D, "--payer", kf.E]))[0];
  const nextResult = (await ok(["result", next.round_id]))[0];
  log("cli_timeout_refund", { round: next.round_id, join: dj.signature, cancel: cancel.signature, reason: nextResult.cancel_reason, refund });
  assert(nextResult.cancel_reason === "InsufficientPlayers", "cancelled for too few players");
  assert(BigInt(refund.balance_delta) === BigInt(next.entry_lamports), "D refunded exactly the entry");
  log("close_vault", { round: next.round, sig: await closeVault(new PublicKey(next.round)) });

  const after = await chainTime();
  log("done", { chain_time: after, cli_ack_ms: { p50: pct(ackMs, 0.5), max: Math.max(...ackMs) } });
  for (const k of [A, B, C, D, E]) await sweep(k);
  log("swept", { left: await Promise.all([A, B, C, D, E].map((k) => balance(k.publicKey))) });
}

try {
  await main();
  writeEvidence("step7", "devnet-step7.json");
  console.log("STEP 7 GATE: PASS");
} catch (e) {
  log("gate_failed", { error: String((e as Error).stack ?? e) });
  writeEvidence("step7", "devnet-step7.json");
  console.log("STEP 7 GATE: FAIL");
  process.exitCode = 1;
} finally {
  for (const s of [...services]) await stop(s);
  process.exit();
}

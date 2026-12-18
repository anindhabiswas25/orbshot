// orbshot2: RPC-only recovery CLI for orbshot-core (ORB-ENG-004 §8).
// Needs no API, database or worker.
//
//   orbshot2 discover [--window N]
//   orbshot2 inspect <round>
//   orbshot2 verify-proof <round>
//   orbshot2 verify-archive <dir> [--round <round pda>]
//   orbshot2 watch-market [--api URL] [--round N] [--seconds S] [--json]
//     read-only market observer (ORB-LAB-001 §B): follows the arena's active
//     round on /v2/stream market:<round_id>, one line per accepted tick.
//   orbshot2 rescue-keeper --keypair RESCUE_PAYER [--interval S] [--grace S] [--urgent-grace S] [--once] [--archive DIR] [--tee URL]
//     independent rescue keeper (RPC only, its own key): sends payouts, refunds,
//     outcome capture and checkpoints the primary keeper left pending past the
//     grace period; prints deadline alerts as JSON lines.
//   orbshot2 <command> <round> --keypair PAYER [--wallet W] [--dry-run]
//     command: finish-round | cancel-timeout | register-reveal | score | finalize | claim
//              | release | checkpoint | settle-sol | claim-ore | close-eligible
//
// Recovery commands accept --archive <dir> (resubmit archived Pyth proofs) and
// --tee <url> (seal private records on the MagicBlock PER with the payer's token),
// so finish-round can complete any round from RPC alone.
// Env: SOLANA_RPC_URL, ORBSHOT_V2_PROGRAM_ID. --json for machine output.
// Recipients are always the wallets recorded on chain; the payer only pays fees.
import { parseArgs } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { CORE_PROGRAM_ID, CoreReader, type Submit } from "@orbshot/sdk/v2";
import { loadKeypair } from "./lib.ts";
import { archiveOracle, teeSubmit, verifyArchive } from "./archive.ts";
import { directSubmit, inspect, RECOVERY_COMMANDS, revealOrderFromHistory, runRecovery, verifyProof } from "./recover.ts";
import { rescuePass } from "./rescue.ts";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    keypair: { type: "string", short: "k" },
    wallet: { type: "string" },
    archive: { type: "string" },
    tee: { type: "string", default: process.env.MAGIC_TEE_RPC_URL },
    round: { type: "string", multiple: true },
    window: { type: "string", default: "20" },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    rpc: { type: "string", default: process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com" },
    program: { type: "string", default: process.env.ORBSHOT_V2_PROGRAM_ID ?? CORE_PROGRAM_ID.toBase58() },
    help: { type: "boolean", short: "h", default: false },
    api: { type: "string", default: process.env.ORB_API_URL ?? "http://127.0.0.1:8090" },
    seconds: { type: "string", default: "0" },
    interval: { type: "string", default: "5" },
    grace: { type: "string", default: "30" },
    "urgent-grace": { type: "string", default: "10" },
    once: { type: "boolean", default: false },
  },
});
const [cmd, arg] = positionals;
const out = (v: unknown) => console.log(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof PublicKey ? x.toBase58() : x), o.json ? 0 : 2));
const fail = (m: string): never => {
  console.error(m);
  process.exit(2);
};

if (!cmd || o.help) {
  console.log("orbshot2 watch-market [--api URL] [--round N] [--seconds S] | discover | inspect <round> | verify-proof <round> | verify-archive <dir> | <" + Object.keys(RECOVERY_COMMANDS).join("|") + "> <round> --keypair PAYER");
  process.exit(0);
}
if (cmd === "watch-market") {
  // Read-only: no RPC, keypair or token; ticks are public.
  const { MarketStreamClient } = await import("@orbshot/sdk/v2/market-client");
  const roundOpt = o.round?.[0];
  let n = 0;
  let firstPoint: number | null = null;
  const c = new MarketStreamClient({
    api: o.api!.replace(/\/$/, ""), roundId: roundOpt,
    onTick: ({ tick: t, verdict, receivedMs, via }) => {
      if (verdict !== "accepted") return;
      n++;
      const t0 = Number(t.timing.t0) * 1000;
      if (firstPoint === null && t.x.coordinate !== null && t.phase === "PICKING") firstPoint = receivedMs - t0;
      if (o.json) console.log(JSON.stringify({ received_ms: receivedMs, via, tick: t }));
      else console.log([
        new Date(receivedMs).toISOString().slice(11, 23), `r${t.round_id}`, `#${t.sequence}`, t.phase.padEnd(9), t.quality.padEnd(16), `base=${t.baseline.status}`,
        `${t.x.ticker}=${t.x.coordinate ?? "-"}`, `${t.y.ticker}=${t.y.coordinate ?? "-"}`, `age=${t.freshness.max_age_ms}ms`, t.quality_reasons.join(",") || "",
      ].join("  "));
    },
    onStatus: (st) => console.error(`[stream] ${st.state} round=${st.roundId ?? "-"} reconnects=${st.reconnects}${st.lastError ? ` err=${st.lastError}` : ""}`),
  });
  c.start();
  const stop = () => {
    c.stop();
    console.error(JSON.stringify({ ticks: n, reconnects: c.status.reconnects, first_point_ms_after_t0: firstPoint }));
    process.exit(0);
  };
  process.on("SIGINT", stop);
  if (Number(o.seconds) > 0) setTimeout(stop, Number(o.seconds) * 1000);
  await new Promise(() => undefined);
}
const conn = new Connection(o.rpc!, "confirmed");
const reader = new CoreReader(conn, new PublicKey(o.program!));
const roundId = () => (arg && /^\d+$/.test(arg) ? BigInt(arg) : fail("round id (u64) required"));

if (cmd === "discover") {
  out(await reader.discover(BigInt(o.window!)));
} else if (cmd === "inspect") {
  const s = await reader.snapshot(roundId());
  out(s ? inspect(s) : { round_id: arg, status: "CLOSED" });
} else if (cmd === "verify-proof") {
  const s = await reader.snapshot(roundId());
  if (!s) fail("round account closed; verify from the archived proof bundle");
  const order = await revealOrderFromHistory(conn, s!.roundKey, reader.programId).catch(() => undefined);
  const v = verifyProof(s!, order);
  out(v);
  process.exit(v.ok ? 0 : 1);
} else if (cmd === "verify-archive") {
  if (!arg) fail("archive directory required");
  const v = await verifyArchive(arg!, conn, { programId: reader.programId, rounds: o.round });
  out(v);
  process.exit(v.ok ? 0 : 1);
} else if (cmd === "rescue-keeper") {
  if (!o.keypair) fail("--keypair <rescue payer> is required");
  const payer = loadKeypair(o.keypair!);
  const cluster = await conn.getGenesisHash();
  const routes = {
    oracle: o.archive ? archiveOracle(o.archive, conn, { programId: reader.programId }) : undefined,
    per: o.tee ? await teeSubmit(o.tee, payer) : undefined,
  };
  const state = new Map<string, number>();
  const submit = directSubmit(conn, payer);
  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (stop = true));
  console.error(JSON.stringify({ rescue_keeper: "started", cluster, program: reader.programId.toBase58(), payer: payer.publicKey.toBase58() }));
  while (!stop) {
    try {
      const passes = await rescuePass(reader, conn, submit, state, {
        cluster, payer: payer.publicKey, routes, window: BigInt(o.window!), graceS: Number(o.grace), urgentGraceS: Number(o["urgent-grace"]),
      });
      for (const p of passes) {
        for (const a of p.alerts) console.log(JSON.stringify({ at: new Date().toISOString(), alert: a.kind, ...a }));
        if (p.ran.length) console.log(JSON.stringify({ at: new Date().toISOString(), rescue: p.round, status: p.status, ran: p.ran, results: p.results }));
      }
    } catch (e) {
      console.error(JSON.stringify({ at: new Date().toISOString(), error: (e as Error).message.slice(0, 200) }));
    }
    if (o.once) break;
    await new Promise((r) => setTimeout(r, Number(o.interval) * 1000));
  }
} else if (cmd in RECOVERY_COMMANDS) {
  if (!o.keypair) fail("--keypair <payer> is required");
  const payer = loadKeypair(o.keypair!);
  const dry: Submit = async (ixs, key, a) => {
    console.error(`[dry-run] ${a.kind} seat=${a.seat ?? "-"} key=${key} ixs=${ixs.length}`);
    return { signature: null, status: "skipped" };
  };
  const reports = await runRecovery(reader, roundId(), cmd, o["dry-run"] ? dry : directSubmit(conn, payer), {
    cluster: await conn.getGenesisHash(), payer: payer.publicKey, wallet: o.wallet ? new PublicKey(o.wallet) : undefined,
    routes: {
      oracle: o.archive ? archiveOracle(o.archive, conn, { programId: reader.programId }) : undefined,
      per: o.tee && !o["dry-run"] ? await teeSubmit(o.tee, payer) : undefined,
    },
  });
  out(reports.map((r) => ({ status: r.status, done: r.done, sent: r.results.map((x) => ({ action: x.action.kind, seat: x.action.seat, ...x.result })), external: r.external.map((a) => a.kind) })));
} else {
  fail(`unknown command ${cmd}`);
}

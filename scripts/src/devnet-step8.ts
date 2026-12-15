// Step 8 devnet gate: recovery, chaos and load (T17, T24; G5).
//
//   pnpm --filter @orbshot/scripts devnet-step8 -- <recovery|prep|oracle|load>
//
// recovery  Players shoot into the PER; then the worker is SIGKILLed and the
//           API stopped. Using only the SDK and a base RPC (no API, no TEE),
//           a player cancels at the settlement deadline and every original
//           wallet claims its exact refund. A restarted worker then returns
//           the delegated records and reclaims their rent (close_shot).
// prep      The worker dies right after sealing the lobby (no VRF request:
//           the pair never arrives). Users cancel at the prep deadline
//           (PrepExpired) and claim refunds directly.
// oracle    The worker runs without a Pyth token: the opening evidence is
//           withheld. Expect an alert and the soft pause on new rounds, a
//           stream stuck at BASELINE_PENDING, and the worker's own
//           SettlementExpired cancel with refunds.
// live      ORB-ENG-002 live checks, 3 wallets on the active rules: opening
//           baseline latency vs t0, stream quality (LIVE with source ages,
//           BASELINE_PENDING without coordinates, VERIFYING_RESULT then
//           VERIFIED_CLOSE equal to the program's coordinate), PER ack via
//           the SDK record-read path, and on the live TEE: a session token
//           outliving the round is refused, a round-scoped one works, and a
//           revoked one cannot write again. GATE_EXTERNAL=1 runs it against
//           an already running stack (docker compose) at GATE_API_URL.
// load      20 CLI wallets with rapid replacements (4 revisions each), 100
//           WebSocket spectators, two workers at once (duplicate jobs), API
//           and gateway restarted mid-round. Reports latency, error rates,
//           compute units and transaction sizes; every effect exactly once.
//
// Devnet only. Evidence: docs/step8/<scenario>.json.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { Keypair, PublicKey, type Transaction } from "@solana/web3.js";
import WebSocket from "ws";
import { cancelTimeoutReason, decodeProgramEvents, publicStatus } from "@orbshot/sdk";
import {
  buildCancelTimeout, buildClaimFor, buildReplaceShots, getEvidencePda, getMyShot, getShotPda, getVaultPda, inspectTemplate, perConnection,
  sendShotAndAck, signTemplate,
} from "@orbshot/sdk/client";
import { createHash } from "node:crypto";
import nacl from "tweetnacl";
import { Connection, SystemProgram, Transaction as Tx, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { errorName } from "@orbshot/sdk";
import { connect as workerDb, setPause } from "../../services/worker/src/db.ts";
import {
  accounts, assert, assertDevnet, balance, chainTime, clearEmptyLobby, configPda, conn, evidence, fetchRound, log, players as fundPlayers, program,
  recoverStuckRound, root, sleep, sweep, waitUntil, writeEvidence,
} from "./devnet.ts";
import { Harness, pct, serverEvent, until } from "./harness.ts";

const scenario = process.argv[process.argv.length - 1] ?? "";
const h = new Harness(`step8-${scenario}`);
const ENTRY = 100_000_000n;
const funded: Keypair[] = [];
async function players(n: number) {
  const ks = await fundPlayers(n);
  funded.push(...ks);
  return ks;
}
const FEE = 5000n;

// ------------------------------------------------- direct (no API, no TEE)

async function send(tx: Transaction, lastValid: number) {
  const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  const res = await conn.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight: lastValid }, "confirmed");
  if (res.value.err) throw new Error(`${sig} failed: ${JSON.stringify(res.value.err)}`);
  return sig;
}

/** cancel_timeout built with the SDK against base only, inspected, signed by `payer`. */
async function directCancel(round: PublicKey, payer: Keypair) {
  const t = await buildCancelTimeout({ connection: conn, network: "devnet", round, feePayer: payer.publicKey });
  inspectTemplate(t, { feePayer: payer.publicKey, instruction: "cancel_timeout", round });
  return send(signTemplate(t, [payer]), Number(t.last_valid_block_height));
}

/** claim_for by the wallet itself; returns its balance change. */
async function directClaim(round: PublicKey, k: Keypair) {
  const t = await buildClaimFor({ connection: conn, network: "devnet", round, wallet: k.publicKey, feePayer: k.publicKey });
  inspectTemplate(t, { feePayer: k.publicKey, instruction: "claim_for", round, wallet: k.publicKey });
  const before = BigInt(await balance(k.publicKey));
  const sig = await send(signTemplate(t, [k]), Number(t.last_valid_block_height));
  return { sig, delta: BigInt(await balance(k.publicKey)) - before };
}

const errName = (e: unknown) => String((e as Error).message).match(/"Custom":(\d+)/)?.[1] ?? String((e as Error).message).slice(0, 120);
const phaseOf = (r: any) => Object.keys(r.status)[0]!;

// ---------------------------------------------------------------- common

async function prologue() {
  await assertDevnet();
  // With an already running stack its worker owns lobby housekeeping;
  // doing it here too would race it (WrongPhase).
  if (!h.external) {
    await recoverStuckRound();
    await clearEmptyLobby();
  }
  // Refunds of an interrupted run land after its sweep: sweep its wallets again.
  for (const dir of readdirSync(new URL("var/", root)).filter((d) => d.startsWith("step8-"))) {
    for (const f of readdirSync(new URL(`var/${dir}/`, root)).filter((f) => /^p\d+-keypair\.json$/.test(f))) {
      const k = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL(`var/${dir}/${f}`, root), "utf8"))));
      await sweep(k);
      rmSync(new URL(`var/${dir}/${f}`, root));
    }
  }
  const c = await accounts.config.fetch(configPda);
  log("start", { scenario, nextRoundId: c.nextRoundId.toString(), rulesVersion: c.activeRulesVersion });
  return BigInt(c.nextRoundId.toString());
}

async function lobbyFrom(start: bigint) {
  const lobby = await until("lobby", async () => {
    const c = await accounts.config.fetch(configPda);
    if (c.activeRound.equals(PublicKey.default)) return null;
    const r = await fetchRound(c.activeRound);
    return BigInt(r.roundId.toString()) >= start && "open" in r.status && { round: c.activeRound as PublicKey, id: r.roundId.toString() as string };
  }, 180_000);
  // The CLI resolves rounds through the API: wait for its indexer.
  await until("api indexed lobby", async () => (await fetch(`${h.api}/v1/rounds/${lobby.round.toBase58()}`)).ok && "yes", 120_000, 1000);
  return lobby;
}

/** Joins and shoots via the CLI; returns the per-revision CLI outputs. */
async function playViaCli(id: string, ks: Keypair[], sets: (i: number) => string[], concurrency = 20) {
  const files = ks.map((k, i) => h.keyFile(`p${i}`, k));
  const queue = files.map((f, i) => [f, i] as const);
  const joins: any[] = [];
  const workers = Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) joins[job[1]] = (await h.ok(["join", id, "--keypair", job[0]]))[0];
  });
  await Promise.all(workers);
  log("cli_join", { n: joins.length });
  const shots = await Promise.all(
    files.map((f, i) => h.cli(["shoot", id, "--keypair", f, "--wait", ...sets(i).flatMap((c) => ["--cells", c])])),
  );
  return { files, joins, shots };
}

async function waitVaultAndShotsClosed(round: PublicKey, wallets: PublicKey[], ms = 300_000) {
  await until("vault and shot records closed", async () => {
    const infos = await conn.getMultipleAccountsInfo([getVaultPda(round), ...wallets.map((w) => getShotPda(round, w))]);
    return infos.every((i) => i === null) && "closed";
  }, ms, 3000);
}

/** Every Orbshot event of a round's base transactions, plus CU and size per instruction. */
async function roundTransactions(round: PublicKey) {
  const sigs: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(round, { before, limit: 1000 }, "confirmed");
    sigs.push(...page.filter((s) => !s.err).map((s) => s.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1]!.signature;
  }
  const events: Record<string, number> = {};
  const perSeat: Record<string, Record<string, number>> = {};
  const ix: Record<string, { n: number; maxCu: number; maxBytes: number }> = {};
  let finalizeTime: number | null = null;
  for (let i = 0; i < sigs.length; i += 25) {
    const batch = sigs.slice(i, i + 25);
    const res: any[] = await (conn as any)._rpcBatchRequest(
      batch.map((s) => ({ methodName: "getTransaction", args: [s, { encoding: "base64", commitment: "confirmed", maxSupportedTransactionVersion: 0 }] })),
    );
    for (const r of res) {
      const t = r.result;
      if (!t) continue;
      const logs: string[] = t.meta?.logMessages ?? [];
      const name = logs.map((l) => l.match(/^Program log: Instruction: (\w+)/)?.[1]).find(Boolean) ?? "other";
      const bytes = Buffer.from(t.transaction[0], "base64").length;
      const cu = t.meta?.computeUnitsConsumed ?? 0;
      const e = (ix[name] ??= { n: 0, maxCu: 0, maxBytes: 0 });
      e.n++;
      e.maxCu = Math.max(e.maxCu, cu);
      e.maxBytes = Math.max(e.maxBytes, bytes);
      for (const ev of decodeProgramEvents(logs, program.programId.toBase58(), (b: string) => (program.coder as any).events.decode(b))) {
        events[ev.name] = (events[ev.name] ?? 0) + 1;
        if (ev.data?.seat !== undefined) ((perSeat[ev.name] ??= {})[String(ev.data.seat)] = (perSeat[ev.name]![String(ev.data.seat)] ?? 0) + 1);
        if (ev.name === "roundFinalized" || ev.name === "RoundFinalized") finalizeTime = t.blockTime;
      }
    }
  }
  return { txs: sigs.length, events, perSeat, ix, finalizeTime };
}

// ------------------------------------------------------------- scenarios

async function recovery() {
  const start = await prologue();
  let worker = h.worker("worker", { KEEPER_AUTO_CREATE: "true" });
  const api = h.apiService();
  await h.apiReady();
  const { round, id } = await lobbyFrom(start);
  const ks = await players(3);
  const { shots } = await playViaCli(id, ks, (i) => [["40"], ["31"], ["0,80"]][i]!);
  assert(shots.every((s) => s.code === 0), `shots accepted: ${JSON.stringify(shots.map((s) => s.out))}`);
  let r = await fetchRound(round);
  log("shots_in_per", { round: id, ready: r.ready, phase: phaseOf(r), t0: Number(r.t0), tEnd: Number(r.tEnd), settleDeadline: Number(r.settleDeadline) });

  // Everything off: worker killed mid-round, API stopped; the TEE is not used from here on.
  await h.stop(worker, "SIGKILL");
  await h.stop(api);
  const early = await directCancel(round, ks[2]!).then(() => "accepted", errName);
  log("everything_stopped", { worker: "SIGKILL", api: "stopped", per: "not used", early_cancel: early, chain_time: await chainTime() });
  assert(early !== "accepted", "cancel refused before the settlement deadline");

  await waitUntil(Number(r.settleDeadline), "settlement deadline");
  r = await fetchRound(round);
  const reason = cancelTimeoutReason(
    { phase: phaseOf(r) as any, entryCount: r.entryCount, minPlayers: r.minPlayers, ready: r.ready, lobbyDeadline: Number(r.lobbyDeadline), prepDeadline: Number(r.prepDeadline), t0: Number(r.t0), settleDeadline: Number(r.settleDeadline) },
    await chainTime(),
  );
  const cancelSig = await directCancel(round, ks[2]!);
  r = await fetchRound(round);
  const refunds = [];
  for (const k of ks) refunds.push(await directClaim(round, k));
  log("direct_recovery", { sdk_reason: reason, cancel: cancelSig, cancel_reason: r.cancelReason, refunds });
  assert("cancelled" in r.status && reason === "SettlementExpired", "cancelled for SettlementExpired");
  assert(refunds.every((x) => x.delta === ENTRY - FEE), "each original wallet refunded its exact entry (minus its own fee)");
  const shotOwners = await conn.getMultipleAccountsInfo(ks.map((k) => getShotPda(round, k.publicKey)));
  log("records_still_delegated", { owners: shotOwners.map((i) => i?.owner.toBase58() ?? null) });

  // Worker back: returns the delegated records, reclaims their rent, closes the vault.
  const sponsor = workerSponsor();
  const sponsorBefore = await balance(sponsor);
  worker = h.worker("worker-restart", { KEEPER_AUTO_CREATE: "false" });
  await waitVaultAndShotsClosed(round, ks.map((k) => k.publicKey));
  const sponsorAfter = await balance(sponsor);
  const tx = await roundTransactions(round);
  log("cleanup", { sponsor_rent_back: sponsorAfter - sponsorBefore, events: tx.events });
  assert((tx.events.shotClosed ?? tx.events.ShotClosed ?? 0) === 3, "three shot records closed once each");
  await h.stopAll();
}

function workerSponsor(): PublicKey {
  const path = new URL(process.env.SPONSOR_KEYPAIR_SECRET_REF ?? "keys/sponsor-keypair.json", root);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")))).publicKey;
}

async function prep() {
  const start = await prologue();
  rmSync(new URL("var/crash-seal_lobby.done", root), { force: true });
  const worker = h.worker("worker", { KEEPER_AUTO_CREATE: "true", WORKER_CRASH_AFTER_SEND: "seal_lobby" });
  h.apiService();
  await h.apiReady();
  const { round, id } = await lobbyFrom(start);
  const ks = await players(3);
  const files = ks.map((k, i) => h.keyFile(`p${i}`, k));
  for (const f of files) await h.ok(["join", id, "--keypair", f]);
  await Promise.race([worker.exited, sleep(180_000)]);
  await h.stopAll(); // API down too
  let r = await fetchRound(round);
  log("worker_died_after_seal", { phase: phaseOf(r), vrfRequested: r.vrfRequested, pairSelected: r.pairSelected, prepDeadline: Number(r.prepDeadline) });
  assert("preparing" in r.status && !r.pairSelected, "round stuck in PREPARING without a pair");
  const early = await directCancel(round, ks[0]!).then(() => "accepted", errName);
  assert(early !== "accepted", "cancel refused before the prep deadline");
  await waitUntil(Number(r.prepDeadline), "prep deadline");
  const cancel = await directCancel(round, ks[0]!);
  r = await fetchRound(round);
  const refunds = [];
  for (const k of ks) refunds.push(await directClaim(round, k));
  log("direct_recovery", { early_cancel: early, cancel, cancel_reason: r.cancelReason, refunds });
  assert(refunds.every((x) => x.delta === ENTRY - FEE), "exact refunds");
  // Clean up: worker (no new lobbies) closes the vault.
  h.worker("worker-restart", { KEEPER_AUTO_CREATE: "false" });
  await waitVaultAndShotsClosed(round, ks.map((k) => k.publicKey));
  await h.stopAll();
}

async function oracle() {
  const start = await prologue();
  const db = workerDb();
  await db.query("update alerts set resolved_at = now() where kind = 'pyth_auth' and resolved_at is null");
  const worker = h.worker("worker", { KEEPER_AUTO_CREATE: "true", PYTH_API_KEY: "" });
  h.apiService();
  h.gateway();
  await h.apiReady();
  const { round, id } = await lobbyFrom(start);
  const stream = h.watch(id);
  const ks = await players(3);
  const { shots } = await playViaCli(id, ks, (i) => [["40"], ["31"], ["0,80"]][i]!);
  assert(shots.every((s) => s.code === 0), "shots accepted");
  await until("cancelled", async () => "cancelled" in (await fetchRound(round)).status && "yes", 400_000, 3000);
  const r = await fetchRound(round);
  await waitVaultAndShotsClosed(round, ks.map((k) => k.publicKey));
  stream.stop();
  const alerts = (await db.query("select kind, severity, message from alerts where created_at > now() - interval '30 minutes' order by id")).rows;
  const paused = (await db.query("select value from system_state where key = 'pause_new_rounds'")).rows[0]?.value;
  const msgs = stream.msgs.map((x) => x.m);
  const qualities = msgs.filter((m) => m.type === "market.quality").map((m) => m.data.quality);
  const proven = msgs.some((m) => m.type === "market.tick" && m.data.baseline_proven);
  const claims = msgs.filter((m) => m.type === "claim.updated").length;
  const workerClaims = worker.lines.filter((l) => l.step === "sent" && l.action === "claim_for").length;
  log("oracle_withheld", {
    cancel_reason: r.cancelReason, open_snapshot: Number(r.openTimestampUs) > 0, alerts, soft_pause: paused, stream_qualities: qualities,
    baseline_ever_proven: proven, claim_events: claims, worker_claims: workerClaims, schema_valid: msgs.every((m) => serverEvent(m)),
  });
  assert("cancelled" in r.status && Number(r.openTimestampUs) === 0, "cancelled without an opening snapshot");
  assert(alerts.some((a: any) => /pyth/i.test(a.kind)), "Pyth auth alert raised");
  assert(paused?.paused === true, "soft pause on new rounds");
  assert(!proven && qualities.includes("BASELINE_PENDING"), "stream never claimed a proven baseline");
  assert(claims === 3, "all three refunds paid by the worker");
  await h.stopAll();
  await setPause(db, null);
  log("soft_pause_cleared", {});
  await db.end();
}

// ------------------------------------------------------------------ load

interface Spectator {
  msgs: any[];
  epochs: Set<string>;
  reconnects: number;
  done: boolean;
  close(): void;
}

function spectator(api: string, roundId: string): Spectator {
  const s: Spectator = { msgs: [], epochs: new Set(), reconnects: 0, done: false, close: () => {} };
  let epoch: string | undefined;
  let after: string | undefined;
  let ws: WebSocket;
  let stopped = false;
  const open = () => {
    ws = new WebSocket(api.replace(/^http/, "ws") + "/v1/stream");
    ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", round_id: roundId, ...(epoch && after ? { epoch, after_seq: after } : {}) })));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      s.msgs.push({ at: Date.now(), m });
      if (m.type === "heartbeat") return ws.send(JSON.stringify({ type: "pong" }));
      if (m.round_id === null || m.type === "error") return;
      s.epochs.add(m.epoch);
      if (m.epoch !== epoch) after = undefined;
      epoch = m.epoch;
      if (m.type !== "round.snapshot") after = m.seq;
      if (m.type === "round.finalized" || m.type === "round.cancelled") s.done = true;
      if (m.type === "round.snapshot" && (m.data.status === "FINALIZED" || m.data.status === "CANCELLED")) s.done = true;
      if (m.type === "round.phase" && (m.data.phase === "finalized" || m.data.phase === "cancelled")) s.done = true;
    });
    ws.on("close", () => {
      if (stopped) return;
      s.reconnects++;
      setTimeout(open, 500 + Math.random() * 1500);
    });
    ws.on("error", () => {});
  };
  open();
  s.close = () => {
    stopped = true;
    ws.close();
  };
  return s;
}

async function load() {
  const start = await prologue();
  const opBal = await balance(new PublicKey((await import("./devnet.ts")).operator.publicKey));
  assert(opBal > 3.5e9, `operator needs > 3.5 SOL for 20 wallets (has ${opBal / 1e9})`);
  // Fund first: the 60 s lobby clock starts when the worker creates the round.
  const ks = await players(20);
  const wa = h.worker("worker-a", { KEEPER_AUTO_CREATE: "true" });
  const wb = h.worker("worker-b", { KEEPER_AUTO_CREATE: "true" });
  // 20 wallets and 100 spectators share one IP here: raise the per-IP limits.
  const apiEnv = { API_PORT: String(h.apiPort), API_PUBLIC_URL: h.api, API_WS_MAX_PER_IP: "200", API_RATE_LIMITS: "6000,200,300" };
  let api = h.start("api", "services/api/", apiEnv);
  let gw = h.gateway();
  await h.apiReady();
  const { round, id } = await lobbyFrom(start);
  const specs = Array.from({ length: 100 }, () => spectator(h.api, id));
  const rand = () => Math.floor(Math.random() * 81);
  const pick = () => {
    const a = rand();
    let b = rand();
    while (b === a) b = rand();
    return Math.random() < 0.5 ? String(a) : `${Math.min(a, b)},${Math.max(a, b)}`;
  };
  const sets = ks.map(() => [pick(), pick(), pick(), pick()]);

  // Joins fill the lobby to 20 (sealed when full); shots go in once ready.
  const play = playViaCli(id, ks, (i) => sets[i]!, 5);
  // Chaos mid-round: restart the API at t0+4 and the gateway at t0+7.
  const chaos = (async () => {
    const r0 = await until("scheduled", async () => {
      const r = await fetchRound(round);
      return ("scheduled" in r.status || "cancelled" in r.status) && r;
    }, 400_000, 1000);
    if (!("scheduled" in r0.status)) return;
    await waitUntil(Number(r0.t0) + 4, "t0+4");
    await h.stop(api);
    api = h.start("api-restart", "services/api/", apiEnv);
    await sleep(3000);
    await h.stop(gw);
    gw = h.gateway("gateway-restart");
    log("chaos", { api: "restarted", gateway: "restarted", at: await chainTime() });
  })();
  const { shots } = await play;
  await chaos;
  const r = await until("terminal", async () => {
    const x = await fetchRound(round);
    return ("finalized" in x.status || "cancelled" in x.status) && x;
  }, 600_000, 3000);
  await waitVaultAndShotsClosed(round, ks.map((k) => k.publicKey), 600_000);
  await until("spectators done", async () => specs.every((s) => s.done) && "ok", 60_000, 1000).catch(() => null);
  for (const s of specs) s.close();

  // ---- measurements
  const acks = shots.flatMap((s) => s.out.filter((x: any) => x.ack_ms !== undefined).map((x: any) => x.ack_ms as number));
  const shotErrors = shots.filter((s) => s.code !== 0).map((s) => s.out[s.out.length - 1]?.error?.code ?? s.err.slice(0, 120));
  const accepted = shots.map((s) => s.out.filter((x: any) => x.revision).length);
  const tx = await roundTransactions(round);
  const allMsgs = specs.flatMap((s) => s.msgs.map((x) => x.m));
  const invalid = allMsgs.filter((m) => !serverEvent(m)).length;
  const ticks = specs[0]!.msgs.map((x) => x.m).filter((m) => m.type === "market.tick" && (m.data.phase === "active" || m.data.phase === "locked"));
  const ages = specs.flatMap((s) => s.msgs.map((x) => x.m)).filter((m) => m.type === "market.tick").map((m) => Math.max(m.data.x.age_ms, m.data.y.age_ms));
  const spanS = ticks.length > 1 ? (Number(ticks[ticks.length - 1].server_time_ms) - Number(ticks[0].server_time_ms)) / 1000 : 0;
  const leaks = specs.reduce((n, s) => {
    const ms = s.msgs.map((x) => x.m);
    const fin = ms.findIndex((m) => m.type === "round.finalized" || m.type === "round.cancelled");
    return n + ms.slice(0, fin < 0 ? ms.length : fin).filter((m) => /"(cells|revision|shots|shot_count|shot_counts)"/.test(JSON.stringify(m))).length;
  }, 0);
  const sent = (w: typeof wa) => w.lines.filter((l) => l.step === "sent").length;
  const dupSeat = Object.entries(tx.perSeat).filter(([, seats]) => Object.values(seats).some((n) => n > 1));
  const verify = (await h.ok(["verify", id]))[0];
  const status = publicStatus({ phase: phaseOf(r) as any, ready: r.ready, t0: Number(r.t0), tEnd: Number(r.tEnd) }, await chainTime());
  const report = {
    round: id,
    status,
    cancel_reason: r.cancelReason,
    players: r.entryCount,
    winners: r.winnerCount,
    per_ack_ms: acks.length ? { n: acks.length, p50: pct(acks, 0.5), p95: pct(acks, 0.95), max: Math.max(...acks) } : null,
    revisions_accepted: accepted,
    shot_errors: shotErrors,
    spectators: {
      n: specs.length,
      messages: allMsgs.length,
      schema_invalid: invalid,
      reconnected: specs.filter((s) => s.reconnects > 0).length,
      saw_epoch_change: specs.filter((s) => s.epochs.size > 1).length,
      got_terminal: specs.filter((s) => s.done).length,
      stuck: specs.filter((s) => !s.done).slice(0, 3).map((s) => ({ reconnects: s.reconnects, last: s.msgs.slice(-3).map((x) => [x.m.type, x.m.data?.status ?? x.m.data?.code ?? null]) })),
      shot_fields_before_close: leaks,
      tick_rate_hz_one_client: spanS ? +(ticks.length / spanS).toFixed(2) : 0,
      tick_age_ms: ages.length ? { p50: pct(ages, 0.5), p95: pct(ages, 0.95) } : null,
    },
    terminal_after_t_end_s: tx.finalizeTime ? tx.finalizeTime - Number(r.tEnd) : null,
    workers: { a_sent: sent(wa), b_sent: sent(wb) },
    events: tx.events,
    duplicate_effects: dupSeat,
    instructions: tx.ix,
    verify: { ok: verify.ok, incomplete: verify.incomplete },
  };
  log("t24_report", report);
  assert(r.entryCount === 20, "20 players");
  assert("finalized" in r.status, `finalized (got ${phaseOf(r)} ${r.cancelReason})`);
  assert(invalid === 0 && leaks === 0, "spectator streams valid, nothing about shots before close");
  assert(specs.every((s) => s.done), "every spectator got the result, across the API restart");
  assert(dupSeat.length === 0, "every per-seat effect exactly once despite two workers");
  assert(verify.ok && verify.incomplete.length === 0, "proof bundle verifies");
  await h.stopAll();
}


// ------------------------------------------------------------ live (E02-E07)

const SESSION_PROGRAM = new PublicKey("KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5");
const disc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const sessionPda = (signer: PublicKey, owner: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("session_token_v2"), program.programId.toBuffer(), signer.toBuffer(), owner.toBuffer()], SESSION_PROGRAM)[0];

async function createSession(owner: Keypair, signer: Keypair, validUntil: bigint) {
  const token = sessionPda(signer.publicKey, owner.publicKey);
  const until = Buffer.alloc(8);
  until.writeBigInt64LE(validUntil);
  const data = Buffer.concat([disc("create_session_v2"), Buffer.from([1, 0]), Buffer.from([1]), until, Buffer.from([0])]);
  const sig = await sendAndConfirmTransaction(conn, new Tx().add(new TransactionInstruction({
    programId: SESSION_PROGRAM,
    keys: [
      { pubkey: token, isSigner: false, isWritable: true },
      { pubkey: signer.publicKey, isSigner: true, isWritable: true },
      { pubkey: owner.publicKey, isSigner: true, isWritable: true },
      { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      { pubkey: program.programId, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  })), [owner, signer], { commitment: "confirmed" });
  return { token, sig };
}

async function revokeSession(owner: Keypair, token: PublicKey) {
  return sendAndConfirmTransaction(conn, new Tx().add(new TransactionInstruction({
    programId: SESSION_PROGRAM,
    keys: [
      { pubkey: token, isSigner: false, isWritable: true },
      { pubkey: owner.publicKey, isSigner: false, isWritable: true }, // fee_payer (rent back)
      { pubkey: owner.publicKey, isSigner: true, isWritable: false }, // authority
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: disc("revoke_session_v2"),
  })), [owner], { commitment: "confirmed" });
}

const perAs = (k: Keypair) =>
  perConnection({ publicKey: k.publicKey, signMessage: async (m) => nacl.sign.detached(m, k.secretKey) }, process.env.MAGIC_TEE_RPC_URL ?? "https://devnet-tee.magicblock.app");

/** A session-signed write through the signer's own TEE connection; the result is read back by the owner. */
async function sessionWrite(erS: Connection, erOwner: Connection, round: PublicKey, owner: Keypair, s: Keypair, token: PublicKey, cells: number[]) {
  const rec = await getMyShot(erOwner, round, owner.publicKey);
  if (!rec) throw new Error("record not visible to its owner");
  const revision = rec.revision + 1;
  const t = await buildReplaceShots({ per: erS, round, owner: owner.publicKey, signer: s.publicKey, revision, cells, sessionToken: token, network: "devnet" } as any);
  const sig = await erS.sendRawTransaction(signTemplate(t, [s]).serialize(), { skipPreflight: true });
  for (let i = 0; i < 100; i++) {
    const st = (await erS.getSignatureStatuses([sig])).value[0];
    if (st?.err) {
      const code = Number(JSON.stringify(st.err).match(/"Custom":(\d+)/)?.[1] ?? NaN);
      return { accepted: false, sig, error: Number.isNaN(code) ? JSON.stringify(st.err) : errorName(code) ?? `Custom ${code}` };
    }
    const after = await getMyShot(erOwner, round, owner.publicKey);
    if (after && after.revision === revision && after.cells.join() === [...cells].sort((a, b) => a - b).join()) return { accepted: true, sig, revision };
    await sleep(80);
  }
  return { accepted: false, sig, error: "no outcome within 8 s" };
}

async function live() {
  const start = await prologue();
  const ks = await players(3);
  const [A, B, C] = ks as [Keypair, Keypair, Keypair];
  const sOk = Keypair.generate();
  const sLong = Keypair.generate();
  await (await import("./devnet.ts")).transfer(A.publicKey, 20_000_000); // session token rent
  if (!h.external) {
    h.worker("worker", { KEEPER_AUTO_CREATE: "true" });
    h.apiService();
    h.gateway();
  }
  await h.apiReady();
  const ready = await h.get("/health/ready");
  log("health_ready", ready.data);
  const { round, id } = await lobbyFrom(start);
  const spec = spectator(h.api, id);
  const files = ks.map((k, i) => h.keyFile(`p${i}`, k));
  for (const f of files) await h.ok(["join", id, "--keypair", f]);
  const r0 = await until("scheduled", async () => {
    const r = await fetchRound(round);
    return ("scheduled" in r.status || "cancelled" in r.status) && r;
  }, 400_000, 1000);
  assert("scheduled" in r0.status, `round scheduled (got ${phaseOf(r0)} ${r0.cancelReason})`);
  const t0 = Number(r0.t0), tLock = Number(r0.tLock), tEnd = Number(r0.tEnd);
  const rules = await accounts.rules.fetch(r0.rules);
  const sym = (id: number) => {
    const a = rules.rules.assets.find((x: any) => x.assetId === id);
    return String.fromCharCode(...a.ticker.filter((c: number) => c));
  };
  log("scheduled", { round: id, rules_version: r0.rulesVersion, pair: [sym(r0.assetX), sym(r0.assetY)], t0, tLock, tEnd });

  // Round-scoped session (valid_until = t_end) and one that would outlive the round.
  const okTok = await createSession(A, sOk, BigInt(tEnd));
  const longTok = await createSession(A, sLong, BigInt(tEnd + 30));
  log("sessions", { round_scoped: okTok.sig, outliving: longTok.sig });
  const [erA, erOk, erLong] = await Promise.all([perAs(A), perAs(sOk), perAs(sLong)]);

  // B and C through the CLI (two revisions each: ack measured per revision).
  const cliShots = Promise.all([
    h.cli(["shoot", id, "--keypair", files[1]!, "--wait", "--cells", "30,50", "--cells", "40"]),
    h.cli(["shoot", id, "--keypair", files[2]!, "--wait", "--cells", "10", "--cells", "11,70"]),
  ]);
  // A: session checks on the live TEE inside the window.
  await waitUntil(t0, "t0");
  await until("A armed", async () => (await getMyShot(erA, round, A.publicKey))?.armed && "armed", 10_000, 200);
  // Owner write first (the window is 12 s), acknowledged by the SDK record-read path.
  const rec = (await getMyShot(erA, round, A.publicKey))!;
  const tpl = await buildReplaceShots({ per: erA, round, owner: A.publicKey, signer: A.publicKey, revision: rec.revision + 1, cells: [31, 49], network: "devnet" } as any);
  const ownerAck = await sendShotAndAck(erA, signTemplate(tpl, [A]), { round, owner: A.publicKey, revision: rec.revision + 1, cells: [31, 49] });
  log("owner_ack", { ack_ms: ownerAck.ackMs, send_ms: ownerAck.sendMs, revision: ownerAck.state.revision });
  // Then the session checks on the live TEE, still inside the window.
  const outliving = await sessionWrite(erLong, erA, round, A, sLong, longTok.token, [40]);
  log("session_outliving_round", outliving);
  const scoped = await sessionWrite(erOk, erA, round, A, sOk, okTok.token, [40, 41]);
  log("session_round_scoped", scoped);
  const revokeSig = await revokeSession(A, okTok.token);
  await sleep(1500);
  const revoked = await sessionWrite(erOk, erA, round, A, sOk, okTok.token, [42]);
  log("session_after_revoke", { revoke: revokeSig, ...revoked });
  const shots = await cliShots;

  const r = await until("terminal", async () => {
    const x = await fetchRound(round);
    return ("finalized" in x.status || "cancelled" in x.status) && x;
  }, 600_000, 2000);
  await waitVaultAndShotsClosed(round, ks.map((k) => k.publicKey), 600_000).catch((e) => log("cleanup_wait", { error: String(e) }));
  await until("spectator done", async () => spec.done && "ok", 60_000, 1000).catch(() => null);
  await sleep(2000);
  spec.close();

  // ---- measurements
  const msgs = spec.msgs.map((x) => x.m);
  const ticks = msgs.filter((m) => m.type === "market.tick");
  const invalid = msgs.filter((m) => !serverEvent(m)).length;
  const firstProven = ticks.find((m) => m.data.baseline_proven);
  const openEv = await accounts.evidence.fetch(getEvidencePda(round, 0));
  const closeEv = await accounts.evidence.fetchNullable(getEvidencePda(round, 1));
  const qualities: Record<string, number> = {};
  for (const t of ticks) qualities[t.data.quality] = (qualities[t.data.quality] ?? 0) + 1;
  const inWindow = ticks.filter((m) => m.data.phase === "active" || m.data.phase === "locked");
  const coordsBeforeProven = ticks.filter((m) => !m.data.baseline_proven && (m.data.x.coordinate !== null || m.data.y.coordinate !== null)).length;
  const liveTicks = ticks.filter((m) => m.data.quality === "LIVE");
  const srcAges = liveTicks.flatMap((m) => [m.data.x.source_age_ms, m.data.y.source_age_ms]).filter((v: any) => typeof v === "number");
  const verified = ticks.find((m) => m.data.quality === "VERIFIED_CLOSE");
  const spanS = inWindow.length > 1 ? (Number(inWindow[inWindow.length - 1].server_time_ms) - Number(inWindow[0].server_time_ms)) / 1000 : 0;
  const leaks = (() => {
    const fin = msgs.findIndex((m) => m.type === "round.finalized" || m.type === "round.cancelled");
    return msgs.slice(0, fin < 0 ? msgs.length : fin).filter((m) => /"(cells|revision|shots|shot_count|shot_counts)"/.test(JSON.stringify(m))).length;
  })();
  const cliAcks = shots.flatMap((s) => s.out.filter((x: any) => x.ack_ms !== undefined).map((x: any) => x.ack_ms as number));
  const acks = [...cliAcks, ownerAck.ackMs];
  const verify = (await h.ok(["verify", id]))[0];
  const tx = await roundTransactions(round);
  const report = {
    round: id,
    rules_version: r0.rulesVersion,
    pair: [sym(r0.assetX), sym(r0.assetY)],
    status: phaseOf(r),
    cancel_reason: r.cancelReason,
    opening: {
      evidence_submitted_at_minus_t0_s: Number(openEv.submittedAt) - t0,
      first_proven_tick_after_t0_ms: firstProven ? Number(firstProven.server_time_ms) - t0 * 1000 : null,
    },
    close: { evidence_submitted_at_minus_t_end_s: closeEv ? Number(closeEv.submittedAt) - tEnd : null },
    stream: {
      messages: msgs.length,
      schema_invalid: invalid,
      ticks: ticks.length,
      qualities,
      sources: [...new Set(ticks.map((m) => m.data.source))],
      coordinates_before_verified_baseline: coordsBeforeProven,
      live_source_age_ms: srcAges.length ? { n: srcAges.length, p50: pct(srcAges, 0.5), p95: pct(srcAges, 0.95), max: Math.max(...srcAges) } : null,
      window_tick_rate_hz: spanS ? +(inWindow.length / spanS).toFixed(2) : 0,
      verified_close: verified ? { x: verified.data.x.coordinate, y: verified.data.y.coordinate, chain_x: r.x.toString(), chain_y: r.y.toString() } : null,
      shot_fields_before_close: leaks,
    },
    per_ack_ms: { n: acks.length, values: acks, p50: pct(acks, 0.5), p95: pct(acks, 0.95), max: Math.max(...acks) },
    sessions: { outliving_round: outliving, round_scoped: scoped, after_revoke: revoked },
    cli_shot_exit_codes: shots.map((s) => s.code),
    events: tx.events,
    verify: { ok: verify.ok, incomplete: verify.incomplete },
  };
  log("live_report", report);
  assert("finalized" in r.status, `finalized (got ${phaseOf(r)} ${r.cancelReason})`);
  assert(invalid === 0 && leaks === 0, "stream schema-valid, nothing about shots before close");
  assert(coordsBeforeProven === 0, "no coordinate before the verified opening");
  assert(!!verified && verified.data.x.coordinate === r.x.toString() && verified.data.y.coordinate === r.y.toString(), "VERIFIED_CLOSE equals the program's coordinate");
  assert(!outliving.accepted && outliving.error === "UnauthorizedSession", "a session outliving the round is refused on the live TEE");
  assert(scoped.accepted, "a round-scoped session writes");
  assert(!revoked.accepted, "a revoked session cannot write again");
  assert(shots.every((s) => s.code === 0), "CLI shots accepted");
  assert(verify.ok && verify.incomplete.length === 0, "proof bundle verifies");
}

// ------------------------------------------------------------------ main

const run: Record<string, () => Promise<void>> = { recovery, prep, oracle, load, live };
if (!run[scenario]) {
  console.error("usage: devnet-step8 <recovery|prep|oracle|load|live>");
  process.exit(2);
}
try {
  await run[scenario]!();
  writeEvidence("step8", `${scenario}.json`);
  console.log(`STEP 8 ${scenario}: PASS`);
} catch (e) {
  log("gate_failed", { error: String((e as Error).stack ?? e) });
  writeEvidence("step8", `${scenario}.json`);
  console.log(`STEP 8 ${scenario}: FAIL`);
  process.exitCode = 1;
} finally {
  await h.stopAll();
  for (const k of funded) await sweep(k).catch((e) => log("sweep_failed", { wallet: k.publicKey.toBase58(), error: String(e) }));
  void evidence;
  process.exit();
}

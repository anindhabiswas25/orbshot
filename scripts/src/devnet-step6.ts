// Step 6 exit gate on devnet (build plan Step 6, T20, T21):
//   The real worker (services/worker) runs the round by itself: create, seal,
//   VRF, blank records, schedule, delegate, mark_ready, permissions, Pyth
//   evidence, seal+return, reveal, score, finalize, claims, close vault.
//   This driver only plays: 3 wallets join and write shots through the TEE.
//   The worker is killed three times mid-round:
//     1. SIGKILL right after sending request_pair (sent, not confirmed)
//     2. SIGKILL right after sending register_reveal
//     3. external kill -9 the moment a claim_for is sent
//   and restarted each time. Then: chain shows every effect exactly once and
//   payouts are exact; indexer replay equals the live projection and chain.
// Devnet only. Needs DATABASE_URL, PYTH_API_KEY, keeper/sponsor keys.
//
//   pnpm --filter @orbshot/scripts devnet-step6
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { permissionPdaFromAccount } from "@magicblock-labs/ephemeral-rollups-sdk";
import { decodeProgramEvents, finalizedEntitlement } from "@orbshot/sdk";
import {
  PROGRAM_ID, accounts, assert, assertDevnet, balance, clearEmptyLobby, configPda, conn, entryPda, errorName, fetchRound, join, log,
  m, operator, pda, players, program, recoverStuckRound, root, saveRunKeys, sleep, sweep, txLogs, writeEvidence,
} from "./devnet.ts";
import { sendEr, teeConnection, waitPer } from "./per.ts";

const workerDir = new URL("services/worker/", root);
const varDir = new URL("var/", root);
mkdirSync(varDir, { recursive: true });
const workerLog = createWriteStream(new URL("worker-step6.log", varDir), { flags: "w" });

// ------------------------------------------------------------ worker control

type Crash = "request_pair" | "register_reveal" | "external_claim" | null;
let worker: ChildProcess | null = null;
let generation = 0;
const kills: Record<string, unknown>[] = [];
const sentByWorker: Record<string, number> = {};

function signalGroup(child: ChildProcess | null, sig: NodeJS.Signals) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    /* already gone */
  }
}

function startWorker(crash: Crash) {
  const gen = ++generation;
  const env = { ...process.env, KEEPER_AUTO_CREATE: "true", WORKER_CRASH_AFTER_SEND: "" };
  if (crash === "request_pair" || crash === "register_reveal") env.WORKER_CRASH_AFTER_SEND = crash;
  // Own process group: signals reach the whole npx -> tsx -> node tree.
  const child = spawn("npx", ["tsx", "--env-file=../../.env", "src/main.ts"], {
    cwd: workerDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  worker = child;
  let buf = "";
  child.stdout!.on("data", (d: Buffer) => {
    workerLog.write(d);
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const o = JSON.parse(line);
        if (o.step === "sent") sentByWorker[o.action] = (sentByWorker[o.action] ?? 0) + 1;
        if (crash === "external_claim" && o.step === "sent" && o.action === "claim_for" && !kills.some((k) => k.generation === gen)) {
          kills.push({ generation: gen, kind: "external kill -9", after: "claim_for sent", sig: o.sig });
          signalGroup(child, "SIGKILL");
        }
      } catch {
        /* non-JSON line */
      }
    }
  });
  child.stderr!.on("data", (d: Buffer) => {
    workerLog.write(d);
    const s = d.toString();
    if (s.includes('"chaos"') && !kills.some((k) => k.generation === gen)) kills.push({ generation: gen, kind: "self SIGKILL after send", detail: s.trim() });
  });
  log("worker_started", { generation: gen, crash });
  // Resolve when the whole group is gone, not just the npx wrapper.
  return new Promise<string | null>((resolve) =>
    child.on("exit", async (_c, signal) => {
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(-child.pid!, 0);
        } catch {
          break;
        }
        await sleep(200);
      }
      signalGroup(child, "SIGKILL"); // stragglers of a killed generation
      resolve(signal);
    }),
  );
}

/** Runs the worker through the crash plan, restarting after each kill. */
async function superviseWorker(plan: Crash[], stop: () => boolean) {
  for (const crash of [...plan, null]) {
    const exited = startWorker(crash);
    const signal = await Promise.race([exited, (async () => { while (!stop()) await sleep(1000); return "done"; })()]);
    if (signal === "done") {
      signalGroup(worker, "SIGTERM");
      await exited;
      return;
    }
    // Through the npx wrapper the exit shows as a code, not a signal; a death
    // counts as planned only if this generation recorded its kill.
    // The self-kill hook writes its marker file synchronously before SIGKILL
    // (its stderr line may be lost with the process).
    if (!kills.some((k) => k.generation === generation) && (crash === "request_pair" || crash === "register_reveal") &&
        existsSync(new URL(`crash-${crash}.done`, varDir)))
      kills.push({ generation, kind: "self SIGKILL after send", after: crash });
    const planned = kills.some((k) => k.generation === generation);
    log("worker_died", { generation, signal, planned });
    if (!planned) throw new Error(`worker exited unexpectedly (${signal})`);
  }
  while (!stop()) await sleep(1000);
  signalGroup(worker, "SIGTERM");
}

// ------------------------------------------------------------------- main

let finished = false;

async function main() {
  await assertDevnet();
  for (const f of ["request_pair", "register_reveal"]) rmSync(new URL(`crash-${f}.done`, varDir), { force: true });
  await recoverStuckRound();
  await clearEmptyLobby();
  const startConfig = await accounts.config.fetch(configPda);
  log("start", { program: PROGRAM_ID.toBase58(), nextRoundId: startConfig.nextRoundId.toString() });

  const supervisor = superviseWorker(["request_pair", "register_reveal", "external_claim"], () => finished);

  // ---- wait for the worker to open a lobby, then join
  let roundKey: PublicKey | null = null;
  for (let i = 0; i < 120 && !roundKey; i++) {
    const c = await accounts.config.fetch(configPda);
    if (!c.activeRound.equals(PublicKey.default)) roundKey = c.activeRound;
    else await sleep(1000);
  }
  assert(roundKey, "worker did not create a round");
  const round = roundKey!;
  let r = await fetchRound(round);
  log("worker_created_round", { round: round.toBase58(), id: r.roundId.toString() });
  const ks = await players(3);
  const [A, B, C] = ks as [Keypair, Keypair, Keypair];
  saveRunKeys(BigInt(r.roundId.toString()), { A, B, C });
  for (const k of ks) log("join_round", { wallet: k.publicKey.toBase58(), sig: await join(round, k) });
  const afterJoin = await Promise.all(ks.map((k) => balance(k.publicKey)));
  const [erA, erB, erC] = (await Promise.all(ks.map(teeConnection))) as [Connection, Connection, Connection];

  // ---- the worker schedules; players write once the PER window opens
  for (let i = 0; i < 300; i++) {
    r = await fetchRound(round);
    if ("scheduled" in r.status || "cancelled" in r.status) break;
    await sleep(1000);
  }
  assert("scheduled" in r.status, `round not scheduled: ${JSON.stringify(r.status)}`);
  const [t0, tLock, tEnd] = [Number(r.t0), Number(r.tLock), Number(r.tEnd)];
  log("scheduled", { t0, tLock, tEnd });
  await waitPer(erA, t0, "t0");
  const shotOf = (w: PublicKey) => pda(Buffer.from("shot"), round.toBuffer(), w.toBuffer());
  const write = async (er: Connection, k: Keypair, cells: number[]) => {
    const shot = shotOf(k.publicKey);
    for (;;) {
      try {
        return await sendEr(
          er,
          [
            await m
              .replaceShots(1, Buffer.from(cells))
              .accountsPartial({ signer: k.publicKey, shot, permission: permissionPdaFromAccount(shot), sessionToken: null } as any)
              .instruction(),
          ],
          [k],
        );
      } catch (e) {
        // Permission not created yet, or PER clock not at t0: retry until t_lock.
        const name = errorName(e);
        if (!["InputClosed", "InvalidDelegation"].includes(name) || Date.now() / 1000 > tLock - 1) throw e;
        await sleep(300);
      }
    }
  };
  const picks: number[][] = [[40], [40], [0, 80]];
  const sigs = await Promise.all([write(erA, A, picks[0]!), write(erB, B, picks[1]!), write(erC, C, picks[2]!)]);
  log("players_wrote", { sigs, msAfterT0: Date.now() - t0 * 1000 });

  // ---- the worker settles; wait for the terminal state with the vault closed
  for (let i = 0; i < 600; i++) {
    r = await fetchRound(round);
    const vault = await conn.getAccountInfo(pda(Buffer.from("vault"), round.toBuffer()));
    if (("finalized" in r.status || "cancelled" in r.status) && !vault) break;
    await sleep(2000);
  }
  finished = true;
  await supervisor;
  log("worker_stopped", { kills, sentByWorker });
  await clearEmptyLobby(); // the worker opens the next lobby on its own
  assert("finalized" in r.status, `round not finalized: ${JSON.stringify(r.status)} reason ${r.cancelReason}`);
  assert(kills.length === 3, `expected 3 kills, got ${kills.length}`);

  // ---- no duplicate effects: every lifecycle event exactly once on chain
  const counts: Record<string, number> = {};
  const decode = (b: string) => (program.coder as any).events.decode(b);
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(round, { before, limit: 1000 }, "confirmed");
    for (let i = 0; i < page.length; i += 25) {
      for (const tx of await txLogs(page.slice(i, i + 25).map((p) => p.signature))) {
        if (!tx || tx.err) continue;
        for (const ev of decodeProgramEvents(tx.logs, PROGRAM_ID.toBase58(), decode)) counts[ev.name] = (counts[ev.name] ?? 0) + 1;
      }
    }
    if (page.length < 1000) break;
    before = page[page.length - 1]!.signature;
  }
  const entry = BigInt(r.entryLamports.toString());
  const owed = ks.map((_, seat) => finalizedEntitlement(seat, r.entryCount, entry, r.validBitmap, r.winnerBitmap));
  const winners = owed.filter((x) => x > 0n).length;
  const expected: Record<string, number> = {
    roundCreated: 1, playerJoined: 3, lobbySealed: 1, pairRequested: 1, pairSelected: 1, roundScheduled: 1,
    shotDelegated: 3, roundReady: 1, snapshotAccepted: 2, orbSettled: 1, revealRegistered: 3, entryScored: 3,
    roundFinalized: 1, claimPaid: winners, vaultClosed: 1,
  };
  log("chain_event_counts", { counts, expected });
  for (const [k, n] of Object.entries(expected)) assert(counts[k] === n, `${k}: chain has ${counts[k]}, expected exactly ${n}`);

  // ---- exact payouts, once
  for (const [seat, k] of ks.entries()) {
    const got = BigInt(await balance(k.publicKey)) - BigInt(afterJoin[seat]!);
    const e = await accounts.entry.fetch(entryPda(round, k.publicKey));
    assert(got === owed[seat], `seat ${seat} received ${got}, owed ${owed[seat]}`);
    log("payout", { seat, owed: owed[seat], received: got, claimed: e.claimed });
  }
  log("finalized", {
    x: r.x.toString(), y: r.y.toString(), winnerBitmap: r.winnerBitmap, winnerCount: r.winnerCount, validBitmap: r.validBitmap,
  });

  // ---- T21: indexer replay vs live projection vs chain
  const replay = spawnSync("npx", ["tsx", "--env-file=../../.env", "src/replay.ts", round.toBase58()], {
    cwd: workerDir,
    encoding: "utf8",
    timeout: 600_000,
  });
  const out = JSON.parse(replay.stdout.trim().split("\n").pop()!);
  log("indexer_replay", out);
  assert(out.sameAsLive && out.sameAsChain, "replay mismatch");

  // RPC hiccups here must not fail a run whose checks all passed; the run
  // keys stay in keys/ until every wallet is swept.
  for (const k of ks)
    for (let i = 0; ; i++) {
      try {
        await sweep(k);
        break;
      } catch (e) {
        if (i >= 4) throw e;
        await sleep(2000 * (i + 1));
      }
    }
  log("done", { pass: true, operator: await balance(operator.publicKey) });
}

process.on("exit", () => signalGroup(worker, "SIGKILL"));

main()
  .catch((e) => {
    finished = true;
    signalGroup(worker, "SIGTERM");
    log("failed", { error: errorName(e) });
    process.exitCode = 1;
  })
  .finally(() => writeEvidence("step6", "devnet-step6.json"));

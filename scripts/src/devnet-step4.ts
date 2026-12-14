// Step 4 exit gate on devnet (build plan Step 4):
//   3 wallets join -> seal -> request_pair -> real MagicBlock VRF callback
//   (pair recomputed off chain) -> spoofed callback and duplicate request
//   rejected -> schedule_round -> real Pyth signed OPEN snapshot at exactly t0
//   accepted; forged, wrong-time and wrong-feed payloads rejected; identical
//   replay is a no-op -> CLOSE snapshot at exactly t_end accepted, orb (x, y)
//   recomputed off chain -> the round was never marked ready (Step 5), so it
//   is cancelled and everyone refunded -> vault closed.
// Devnet only (genesis checked). Needs PYTH_API_KEY; never commit it.
//
//   pnpm --filter @orbshot/scripts devnet-step4
import {
  ComputeBudgetProgram,
  Ed25519Program,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { coordinate, errorCode, selectPair, vrfCallerSeed } from "@orbshot/sdk";
import {
  PROGRAM_ID, accounts, assert, assertDevnet, balance, chainTime, claimAll, clearEmptyLobby, closeVault, configPda, conn, createRound,
  errorName, fetchRound, join, log, m, operator, pda, players, rulesPda, sleep, sweep, transition, waitUntil,
  writeEvidence,
} from "./devnet.ts";

const PYTH_URL = process.env.PYTH_SIGNED_PRICE_URL ?? "https://pyth-lazer.dourolabs.app/v1/price";
const PYTH_PROGRAM = new PublicKey("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
const PYTH_STORAGE = new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
const VRF_PROGRAM = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
const VRF_QUEUE = new PublicKey("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");
const MESSAGE_OFFSET = 12; // 8-byte discriminator + 4-byte Vec length

type Kind = "open" | "close";
const kindArg = (k: Kind) => (k === "open" ? { open: {} } : { close: {} });
const evidencePda = (round: PublicKey, k: Kind) =>
  pda(Buffer.from("evidence"), round.toBuffer(), Buffer.from([k === "open" ? 0 : 1]));

// ------------------------------------------------------------------ Pyth

async function fetchSigned(timestampUs: bigint, feeds: number[]): Promise<{ message: Buffer; parsed: unknown }> {
  const key = process.env.PYTH_API_KEY;
  if (!key) throw new Error("PYTH_API_KEY is required (never commit it)");
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(PYTH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "fixed_rate@200ms",
        formats: ["solana"],
        properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
        timestamp: Number(timestampUs),
        priceFeedIds: feeds,
        ignoreInvalidFeeds: false,
        jsonBinaryEncoding: "base64",
        parsed: true,
      }),
    });
    if (res.ok) {
      const body = (await res.json()) as { solana?: { data: string }; parsed?: unknown };
      if (!body.solana) throw new Error("response has no solana payload: entitlement/format issue");
      return { message: Buffer.from(body.solana.data, "base64"), parsed: body.parsed };
    }
    // PRD §5.1: retry 404/429/503 with backoff and jitter; 401/403 is a hard stop.
    if (res.status === 401 || res.status === 403) throw new Error(`Pyth auth/entitlement failure ${res.status}`);
    await sleep(500 * 2 ** Math.min(attempt, 4) + Math.random() * 250);
  }
  throw new Error("signed price unavailable after retries");
}

/** Port of pyth_lazer_solana_contract::ed25519_program_args for one signature. */
function ed25519Ix(message: Buffer, ixIndex: number): TransactionInstruction {
  const signatureOffset = MESSAGE_OFFSET + 4;
  const publicKeyOffset = signatureOffset + 64;
  const sizeOffset = publicKeyOffset + 32;
  const messageDataOffset = sizeOffset + 2;
  const messageDataSize = message.readUInt16LE(sizeOffset - MESSAGE_OFFSET);
  const data = Buffer.alloc(16);
  data.writeUInt8(1, 0);
  [signatureOffset, ixIndex, publicKeyOffset, ixIndex, messageDataOffset, messageDataSize, ixIndex].forEach((v, i) =>
    data.writeUInt16LE(v, 2 + i * 2),
  );
  return new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data });
}

let treasury: PublicKey;

/** Ed25519 ix (index 0) + submit_snapshot (index 1) + compute limit. */
async function submitSnapshot(round: PublicKey, kind: Kind, message: Buffer, opts: { signedBytes?: Buffer } = {}) {
  const r = await fetchRound(round);
  const ix = await m
    .submitSnapshot(message, kindArg(kind), 0)
    .accountsStrict({
      payer: operator.publicKey,
      config: configPda,
      round,
      rules: r.rules,
      evidence: evidencePda(round, kind),
      pythProgram: PYTH_PROGRAM,
      pythStorage: PYTH_STORAGE,
      pythTreasury: treasury,
      systemProgram: SystemProgram.programId,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    })
    .instruction();
  const tx = new Transaction().add(
    ed25519Ix(opts.signedBytes ?? message, 1),
    ix,
    ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }),
  );
  tx.feePayer = operator.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const txBytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  const sig = await sendAndConfirmTransaction(conn, tx, [operator], { commitment: "confirmed" });
  const meta = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  return { sig, txBytes, computeUnits: meta?.meta?.computeUnitsConsumed };
}

async function expectRejected(step: string, want: string | null, fn: () => Promise<unknown>) {
  try {
    const got = await fn();
    throw new Error(`${step}: expected rejection, got ${JSON.stringify(got)}`);
  } catch (e) {
    const name = errorName(e);
    if (String((e as Error).message).startsWith(`${step}: expected rejection`)) throw e;
    if (want && name !== want) throw new Error(`${step}: expected ${want}, got ${name}`);
    log(step, { rejected: true, error: name });
  }
}

// ------------------------------------------------------------------- VRF

const programIdentity = PublicKey.findProgramAddressSync([Buffer.from("identity")], PROGRAM_ID)[0];

const requestPair = (round: PublicKey) =>
  m
    .requestPair()
    .accountsStrict({
      payer: operator.publicKey,
      round,
      oracleQueue: VRF_QUEUE,
      programIdentity,
      vrfProgram: VRF_PROGRAM,
      slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
      systemProgram: SystemProgram.programId,
    })
    .rpc();

// ------------------------------------------------------------------ main

async function main() {
  await assertDevnet();
  log("start", { program: PROGRAM_ID.toBase58(), operator: operator.publicKey.toBase58(), balance: await balance(operator.publicKey) });
  const storage = await conn.getAccountInfo(PYTH_STORAGE);
  if (!storage) throw new Error("Pyth storage missing on devnet");
  treasury = new PublicKey(storage.data.subarray(8 + 32, 8 + 64)); // read, never hardcoded

  // ---- lobby
  await clearEmptyLobby();
  const { round } = await createRound();
  const ks = await players(3);
  for (const k of ks) log("join_round", { wallet: k.publicKey.toBase58(), sig: await join(round, k) });
  let r = await fetchRound(round);
  await waitUntil(Number(r.lobbyDeadline), "lobby deadline");
  log("seal_lobby", { sig: await transition(round, "sealLobby") });
  r = await fetchRound(round);
  assert("preparing" in r.status, `expected Preparing, got ${JSON.stringify(r.status)}`);

  // ---- VRF
  const rules = (await accounts.rules.fetch(rulesPda(r.rulesVersion))).rules;
  const assetIds: number[] = rules.assets.map((a: any) => a.assetId);
  const started = Date.now();
  const reqSig = await requestPair(round);
  const seed = Buffer.from(vrfCallerSeed(round.toBytes(), Uint8Array.from(r.rulesHash))).toString("hex");
  log("request_pair", { sig: reqSig, callerSeed: seed });
  for (let i = 0; i < 60 && !r.pairSelected; i++) {
    await sleep(1000);
    r = await fetchRound(round);
  }
  assert(r.pairSelected, "no VRF callback within 60s");
  const randomness = Uint8Array.from(r.randomness);
  const recomputed = selectPair(round.toBytes(), randomness, assetIds);
  assert(recomputed?.[0] === r.assetX && recomputed?.[1] === r.assetY, `pair mismatch: chain ${r.assetX},${r.assetY} vs ${recomputed}`);
  const callbackSig = (await conn.getSignaturesForAddress(round, { limit: 3 }))[0]?.signature;
  log("vrf_callback", {
    latencyMs: Date.now() - started,
    chainLatencyS: Number(r.pairSelectedAt) - Number(r.vrfRequestedAt),
    randomnessHex: Buffer.from(randomness).toString("hex"),
    pair: [r.assetX, r.assetY],
    recomputedPair: recomputed,
    callbackSig,
  });

  const fake = Keypair.generate();
  await expectRejected("spoofed_vrf_callback", "ConstraintAddress", () =>
    m.consumeVrf(Array(32).fill(7)).accountsStrict({ vrfProgramIdentity: fake.publicKey, round, rules: r.rules }).signers([fake]).rpc(),
  );
  await expectRejected("duplicate_request_pair", "VrfAlreadyRequested", () => requestPair(round));

  // ---- schedule
  log("schedule_round", { sig: await transition(round, "scheduleRound") });
  r = await fetchRound(round);
  assert("scheduled" in r.status, `expected Scheduled, got ${JSON.stringify(r.status)}`);
  const t0 = Number(r.t0);
  const tEnd = Number(r.tEnd);
  log("scheduled", { t0, tLock: Number(r.tLock), tEnd, settleDeadline: Number(r.settleDeadline) });

  const profile = (id: number) => rules.assets.find((a: any) => a.assetId === id);
  const px = profile(r.assetX);
  const py = profile(r.assetY);
  const feeds = [px.lazerFeedId, py.lazerFeedId];
  const otherFeed = rules.assets.map((a: any) => a.lazerFeedId).find((f: number) => !feeds.includes(f));

  // ---- OPEN at exactly t0
  await waitUntil(t0, "t0");
  const open = await fetchSigned(BigInt(t0) * 1_000_000n, feeds);
  log("pyth_fetch_open", { timestampUs: BigInt(t0) * 1_000_000n, bytes: open.message.length, parsed: open.parsed });

  const tampered = Buffer.from(open.message);
  tampered.writeUInt8(tampered.readUInt8(tampered.length - 1) ^ 1, tampered.length - 1);
  await expectRejected("forged_payload_tampered_byte", null, () => submitSnapshot(round, "open", tampered));
  const early = await fetchSigned(BigInt(t0 - 1) * 1_000_000n, feeds);
  await expectRejected("stale_payload_t0_minus_1s", "WrongTimestamp", () => submitSnapshot(round, "open", early.message));
  const late = await fetchSigned(BigInt(t0) * 1_000_000n + 200_000n, feeds);
  await expectRejected("wrong_time_payload_t0_plus_200ms", "WrongTimestamp", () => submitSnapshot(round, "open", late.message));
  const wrongFeed = await fetchSigned(BigInt(t0) * 1_000_000n, [feeds[0], otherFeed]);
  await expectRejected("wrong_feed_payload", "WrongFeed", () => submitSnapshot(round, "open", wrongFeed.message));

  const accepted = await submitSnapshot(round, "open", open.message);
  log("submit_snapshot_open", accepted);
  const evOpen = await accounts.evidence.fetch(evidencePda(round, "open"));
  const replay = await submitSnapshot(round, "open", open.message);
  const evOpen2 = await accounts.evidence.fetch(evidencePda(round, "open"));
  assert(Buffer.from(evOpen.payloadHash).equals(Buffer.from(evOpen2.payloadHash)), "replay changed evidence");
  log("replay_open_is_noop", { sig: replay.sig });

  // ---- CLOSE at exactly t_end
  await waitUntil(tEnd, "t_end");
  const close = await fetchSigned(BigInt(tEnd) * 1_000_000n, feeds);
  log("pyth_fetch_close", { timestampUs: BigInt(tEnd) * 1_000_000n, bytes: close.message.length, parsed: close.parsed });
  log("submit_snapshot_close", await submitSnapshot(round, "close", close.message));

  r = await fetchRound(round);
  assert("settling" in r.status, `expected Settling, got ${JSON.stringify(r.status)}`);
  const big = (v: any) => BigInt(v.toString());
  const x = coordinate(big(r.openPrices[0]), big(r.closePrices[0]), big(px.cellStepPpb));
  const y = coordinate(big(r.openPrices[1]), big(r.closePrices[1]), big(py.cellStepPpb));
  assert(x === big(r.x) && y === big(r.y), `orb mismatch: chain (${r.x},${r.y}) vs sdk (${x},${y})`);
  const evClose = await accounts.evidence.fetch(evidencePda(round, "close"));
  log("orb_settled", {
    open: r.openPrices.map(big),
    close: r.closePrices.map(big),
    x: big(r.x),
    y: big(r.y),
    signer: new PublicKey(evClose.signer).toBase58(),
    openEvidence: evidencePda(round, "open").toBase58(),
    closeEvidence: evidencePda(round, "close").toBase58(),
  });

  // ---- not ready (Step 5 adds mark_ready): cancel and refund everyone
  log("cancel_timeout", { sig: await transition(round, "cancelTimeout") });
  r = await fetchRound(round);
  assert(r.cancelReason === errorCode("NotReady"), `cancel reason ${r.cancelReason}`);
  await claimAll(round, ks, BigInt(r.entryLamports.toString()));
  log("close_vault", { sig: await closeVault(round) });
  for (const k of ks) await sweep(k);
  log("done", { pass: true, balance: await balance(operator.publicKey), chainTime: await chainTime() });
}

main()
  .catch((e) => {
    log("failed", { error: errorName(e) });
    process.exitCode = 1;
  })
  .finally(() => writeEvidence("step4", "devnet-step4.json"));

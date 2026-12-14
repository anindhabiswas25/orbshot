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
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { coordinate, errorCode, selectPair, vrfCallerSeed } from "@orbshot/sdk";
import {
  PROGRAM_ID, accounts, assert, assertDevnet, balance, chainTime, claimAll, clearEmptyLobby, closeVault, conn, createRound,
  entryPda, errorName, fetchRound, join, log, m, operator, pda, players, rulesPda, sleep, sweep, transition, waitUntil,
  writeEvidence,
} from "./devnet.ts";
import { expectRejected, fetchSigned, requestPair, submitSnapshot, evidencePda } from "./oracle.ts";


// ------------------------------------------------------------------ main

async function main() {
  await assertDevnet();
  log("start", { program: PROGRAM_ID.toBase58(), operator: operator.publicKey.toBase58(), balance: await balance(operator.publicKey) });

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

  // ---- schedule (Step 5: every seat needs its blank shot record first)
  for (const k of ks) {
    const shot = pda(Buffer.from("shot"), round.toBuffer(), k.publicKey.toBuffer());
    await m.initShot()
      .accountsStrict({ payer: operator.publicKey, round, rules: r.rules, entry: entryPda(round, k.publicKey), shot, systemProgram: SystemProgram.programId })
      .rpc();
  }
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

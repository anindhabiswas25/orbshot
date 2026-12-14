// Step 5 exit gate on devnet (build plan Step 5):
//   3 wallets join -> seal -> VRF pair -> one blank ShotRecord per seat ->
//   schedule -> each record delegated to the TEE validator -> mark_ready
//   verifies the delegation records on base -> private permissions created
//   in the PER -> players write shots through the TEE endpoint (owner and
//   SessionTokenV2) -> privacy attack suite (opponent, spectator, no-token,
//   public base RPC, transaction lookup, early seal, direct undelegate) ->
//   writes closed at t_lock -> sealed and returned after t_end -> Pyth OPEN
//   and CLOSE -> reveals and scoring (both orders) -> finalize with two tied
//   winners -> claims checked against the SDK -> vault closed.
// Devnet only (genesis checked). Needs PYTH_API_KEY; never commit it.
//
//   pnpm --filter @orbshot/scripts devnet-step5
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  DELEGATION_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  createCommitAndUndelegateInstruction,
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
  getAuthToken,
  permissionPdaFromAccount,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import { createHash } from "node:crypto";
import {
  coordinate, entryScore, errorName as sdkErrorName, finalizedEntitlement, foldWinner, EMPTY_WINNER_SET, type WinnerSet,
} from "@orbshot/sdk";
import {
  PROGRAM_ID, accounts, assert, assertDevnet, balance, chainTime, claim, clearEmptyLobby, closeVault, conn, createRound, entryPda,
  errorName, fetchRound, join, log, m, operator, pda, players, program, recoverStuckRound, rulesPda, saveRunKeys, sleep, sweep, transfer,
  transition, waitUntil,
  writeEvidence,
} from "./devnet.ts";
import { expectRejected, fetchSigned, requestPair, submitSnapshot } from "./oracle.ts";

const TEE_RPC = process.env.MAGIC_TEE_RPC_URL ?? "https://devnet-tee.magicblock.app";
const TEE_VALIDATOR = new PublicKey("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
const SESSION_PROGRAM = new PublicKey("KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5");

const shotPda = (round: PublicKey, w: PublicKey) => pda(Buffer.from("shot"), round.toBuffer(), w.toBuffer());
const disc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const decodeShot = (data: Buffer): any => {
  const coder = program.coder.accounts as any;
  try {
    return coder.decode("ShotRecord", data);
  } catch {
    return coder.decode("shotRecord", data);
  }
};

// ------------------------------------------------------------------- PER

async function teeConnection(kp: Keypair): Promise<Connection> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { token } = await getAuthToken(TEE_RPC, kp.publicKey, (msg: Uint8Array) =>
        Promise.resolve(nacl.sign.detached(msg, kp.secretKey)),
      );
      return new Connection(`${TEE_RPC}?token=${token}`, "confirmed");
    } catch (e) {
      if (attempt >= 3) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

async function sendEr(er: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  tx.recentBlockhash = (await er.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const sig = await er.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const res = await er.confirmTransaction(sig, "confirmed");
  if (res.value.err) {
    const custom = (res.value.err as { InstructionError?: [number, { Custom?: number }] }).InstructionError?.[1]?.Custom;
    const name = custom === undefined ? undefined : sdkErrorName(custom);
    throw Object.assign(new Error(`Error Code: ${name ?? JSON.stringify(res.value.err)}`), { sig });
  }
  return sig;
}

/** Expect `fn` to fail (optionally with Orbshot error `want`); records the outcome. */
async function mustFail(step: string, want: string | null, fn: () => Promise<unknown>) {
  await expectRejected(step, want, fn);
}

/** Choices visible to this reader? Throws when they are not. */
async function readChoices(c: Connection, shot: PublicKey) {
  const info = await c.getAccountInfo(shot);
  if (!info) throw new Error("account not visible");
  const rec = decodeShot(info.data);
  if (rec.revision === 0 && rec.count === 0) throw new Error("only the blank record is visible");
  return { revision: rec.revision, count: rec.count, cells: rec.cells.slice(0, rec.count) };
}

async function perClock(er: Connection): Promise<number | null> {
  return er.getBlockTime(await er.getSlot("confirmed")).catch(() => null);
}

/** Waits for the PER clock (the one replace/seal checks) to reach `unix`. */
async function waitPer(er: Connection, unix: number, label: string) {
  for (let i = 0; i < 60; i++) {
    const now = await perClock(er);
    if (now !== null && now >= unix) return;
    if (i % 4 === 0) console.log(`  waiting for PER ${label} (PER clock ${now})`);
    await sleep(500);
  }
  throw new Error(`PER clock did not reach ${label}`);
}

// ----------------------------------------------------------- session key

async function createSession(owner: Keypair, signer: Keypair, validUntil: bigint) {
  const token = PublicKey.findProgramAddressSync(
    [Buffer.from("session_token_v2"), PROGRAM_ID.toBuffer(), signer.publicKey.toBuffer(), owner.publicKey.toBuffer()],
    SESSION_PROGRAM,
  )[0];
  const until = Buffer.alloc(8);
  until.writeBigInt64LE(validUntil);
  const data = Buffer.concat([disc("create_session_v2"), Buffer.from([1, 0]), Buffer.from([1]), until, Buffer.from([0])]);
  const sig = await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      new TransactionInstruction({
        programId: SESSION_PROGRAM,
        keys: [
          { pubkey: token, isSigner: false, isWritable: true },
          { pubkey: signer.publicKey, isSigner: true, isWritable: true },
          { pubkey: owner.publicKey, isSigner: true, isWritable: true },
          { pubkey: owner.publicKey, isSigner: true, isWritable: false },
          { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data,
      }),
    ),
    [owner, signer],
    { commitment: "confirmed" },
  );
  return { token, sig };
}

// ------------------------------------------------------------------ main

async function main() {
  await assertDevnet();
  log("start", { program: PROGRAM_ID.toBase58(), operator: operator.publicKey.toBase58(), balance: await balance(operator.publicKey) });

  // ---- lobby
  await recoverStuckRound();
  await clearEmptyLobby();
  const { round, id } = await createRound();
  const ks = await players(3);
  const [A, B, C] = ks as [Keypair, Keypair, Keypair];
  const S = Keypair.generate(); // A's session signer
  const spectator = Keypair.generate(); // authenticated to the TEE, not a player
  saveRunKeys(id, { A, B, C, S, spectator });
  await transfer(A.publicKey, 10_000_000); // session token rent
  log("wallets", {
    A: A.publicKey.toBase58(), B: B.publicKey.toBase58(), C: C.publicKey.toBase58(),
    sessionSigner: S.publicKey.toBase58(), spectator: spectator.publicKey.toBase58(),
  });
  for (const k of ks) log("join_round", { wallet: k.publicKey.toBase58(), sig: await join(round, k) });
  let r = await fetchRound(round);
  await waitUntil(Number(r.lobbyDeadline), "lobby deadline");
  log("seal_lobby", { sig: await transition(round, "sealLobby") });

  // ---- PREPARING: VRF pair, blank records, session key, TEE auth
  const pairSig = await requestPair(round);
  const shots = ks.map((k) => shotPda(round, k.publicKey));
  const initSigs = await Promise.all(
    ks.map((k, i) =>
      m.initShot()
        .accountsStrict({
          payer: operator.publicKey, round, rules: r.rules, entry: entryPda(round, k.publicKey), shot: shots[i],
          systemProgram: SystemProgram.programId,
        })
        .rpc(),
    ),
  );
  log("init_shot", { sigs: initSigs, shots: shots.map((s) => s.toBase58()) });
  const blank = decodeShot((await conn.getAccountInfo(shots[0]!))!.data);
  assert(!blank.armed && blank.revision === 0 && blank.count === 0, "record not blank");

  const session = await createSession(A, S, BigInt((await chainTime()) + 280));
  log("session_v2_created", { token: session.token.toBase58(), sig: session.sig });
  const [erOp, erA, erB, erC, erS, erSpec] = (await Promise.all([operator, A, B, C, S, spectator].map(teeConnection))) as [
    Connection, Connection, Connection, Connection, Connection, Connection,
  ];
  const erNoToken = new Connection(TEE_RPC, "confirmed");

  for (let i = 0; i < 60 && !r.pairSelected; i++) {
    await sleep(1000);
    r = await fetchRound(round);
  }
  assert(r.pairSelected, "no VRF callback within 60s");
  log("vrf_pair", { request: pairSig, pair: [r.assetX, r.assetY] });

  // ---- SCHEDULED: delegate, verify on base
  log("schedule_round", { sig: await transition(round, "scheduleRound") });
  r = await fetchRound(round);
  const [t0, tLock, tEnd] = [Number(r.t0), Number(r.tLock), Number(r.tEnd)];
  log("scheduled", { t0, tLock, tEnd, settleDeadline: Number(r.settleDeadline), chainTime: await chainTime() });

  const delSigs = await Promise.all(ks.map((k) => delegateIx(round, k.publicKey, TEE_VALIDATOR).then((ix) => ix.rpc())));
  log("delegate_shot", { sigs: delSigs });
  // Keeper work before t0 runs concurrently: each private permission is
  // created as soon as the PER sees its record, while base verifies readiness.
  const permissions = Promise.all(
    shots.map(async (s) => {
      for (let i = 0; i < 40 && !(await erOp.getAccountInfo(s)); i++) await sleep(250);
      return sendEr(erOp, [await m.initPermission().accountsPartial({ payer: operator.publicKey, shot: s, permission: permissionPdaFromAccount(s) }).instruction()], [operator]);
    }),
  );
  const readySig = await m
    .markReady(Buffer.from([0, 1, 2]))
    .accountsStrict({ round })
    .remainingAccounts(
      shots.flatMap((s) => [
        { pubkey: s, isSigner: false, isWritable: false },
        { pubkey: delegationRecordPdaFromDelegatedAccount(s), isSigner: false, isWritable: false },
      ]),
    )
    .rpc();
  const permSigs = await permissions;
  log("init_permission", { sigs: permSigs, perClock: await perClock(erOp), t0 });
  r = await fetchRound(round);
  assert(r.ready, "round not ready after mark_ready");
  log("mark_ready", { sig: readySig, ready: r.ready, delegatedBitmap: r.delegatedBitmap });

  // ---- input window [t0, t_lock) on the PER clock
  const write = (er: Connection, signer: Keypair, owner: Keypair, rev: number, cells: number[], token: PublicKey | null = null) => async () =>
    sendEr(
      er,
      [
        await m
          .replaceShots(rev, Buffer.from(cells))
          .accountsPartial({
            signer: signer.publicKey,
            shot: shotPda(round, owner.publicKey),
            permission: permissionPdaFromAccount(shotPda(round, owner.publicKey)),
            sessionToken: token,
          } as unknown as Record<string, PublicKey>)
          .instruction(),
      ],
      [signer],
    );

  // Only meaningful while the PER clock is clearly before t0 (it jitters
  // around base by about a second; LiteSVM covers this deterministically).
  const perBefore = await perClock(erOp);
  if (perBefore !== null && perBefore <= t0 - 2) await mustFail("write_before_t0", "InputClosed", write(erA, A, A, 1, [40]));
  else log("write_before_t0_skipped", { perClock: perBefore, t0 });
  await waitPer(erOp, t0, "t0");
  const w0 = Date.now();
  // Retry only InputClosed while the PER clock opens the window; a rejected
  // write changes nothing, so retrying is safe.
  const firstWrite = async (fn: () => Promise<string>) => {
    for (;;) {
      try {
        return await fn();
      } catch (e) {
        if (errorName(e) !== "InputClosed" || Date.now() - w0 > 5000) throw e;
        await sleep(250);
      }
    }
  };
  const [[sigA1, sigA2], sigB, sigC] = await Promise.all([
    firstWrite(write(erA, A, A, 1, [40, 51])).then(async (a1) => [a1, await write(erS, S, A, 2, [40], session.token)()] as const),
    firstWrite(write(erB, B, B, 1, [40])),
    firstWrite(write(erC, C, C, 1, [0, 80])),
  ]);
  log("writes_accepted", {
    ownerRev1: sigA1, sessionRev2: sigA2, B: sigB, C: sigC, msAfterPerT0: Date.now() - w0, perClock: await perClock(erOp), tLock,
  });
  await Promise.all([
    mustFail("opponent_write", "UnauthorizedSession", write(erB, B, A, 3, [0])),
    mustFail("duplicate_cells", "DuplicateCell", write(erA, A, A, 3, [42, 42])),
    mustFail("stale_revision", "InvalidRevision", write(erA, A, A, 2, [1])),
    mustFail("third_shot", "InvalidShotCount", write(erA, A, A, 3, [1, 2, 3])),
  ]);
  log("writes_done", { msSinceT0: Date.now() - t0 * 1000, chainTime: await chainTime() });

  // ---- privacy suite (before return)
  const own = await readChoices(erA, shots[0]!);
  assert(own.revision === 2 && own.cells[0] === 40, `owner read ${JSON.stringify(own)}`);
  log("owner_reads_own_record", own);
  await mustFail("opponent_reads_record", null, () => readChoices(erB, shots[0]!));
  await mustFail("spectator_reads_record", null, () => readChoices(erSpec, shots[0]!));
  await mustFail("no_token_reads_record", null, () => readChoices(erNoToken, shots[0]!));
  await mustFail("public_base_rpc_reads_record", null, () => readChoices(conn, shots[0]!));
  // Non-members get at most a redacted shell (signature, slot, blockhash):
  // a leak is any account key, instruction data, log line or balance.
  const txLookup = (c: Connection) => async () => {
    const tx = await c.getTransaction(sigA1, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!tx) throw new Error("transaction not visible");
    const msg = tx.transaction.message;
    const seen = {
      keys: msg.staticAccountKeys.length,
      instructions: msg.compiledInstructions.length,
      data: msg.compiledInstructions.map((i) => Buffer.from(i.data).toString("hex")),
      logs: tx.meta?.logMessages?.length ?? 0,
      balances: tx.meta?.preBalances.length ?? 0,
    };
    if (seen.keys + seen.instructions + seen.logs + seen.balances === 0) throw new Error("redacted shell only");
    return seen;
  };
  log("owner_sees_own_tx", await txLookup(erA)());
  await mustFail("opponent_reads_write_tx", null, txLookup(erB));
  await mustFail("spectator_reads_write_tx", null, txLookup(erSpec));
  await mustFail("no_token_reads_write_tx", null, txLookup(erNoToken));
  await mustFail("base_has_write_tx", null, txLookup(conn));

  // ---- base view of the delegated records (still delegated until t_end)
  for (const s of shots) {
    const info = (await conn.getAccountInfo(s))!;
    assert(info.owner.equals(DELEGATION_PROGRAM_ID), "record not owned by the delegation program");
    const rec = decodeShot(info.data);
    assert(rec.armed && rec.count === 0 && Number(rec.t0) === t0, "base copy is not the armed blank record");
    const dr = (await conn.getAccountInfo(delegationRecordPdaFromDelegatedAccount(s)))!.data;
    log("delegation_record", {
      shot: s.toBase58(),
      authority: new PublicKey(dr.subarray(8, 40)).toBase58(),
      owner: new PublicKey(dr.subarray(40, 72)).toBase58(),
      commitFrequencyMs: dr.readBigUInt64LE(8 + 32 + 32 + 8 + 8),
    });
  }
  const perm = (await erA.getAccountInfo(permissionPdaFromAccount(shots[0]!)))!;
  assert(perm.owner.equals(PERMISSION_PROGRAM_ID) && perm.data[34] === 1, "permission not private / wrong owner");
  log("permission", { owner: perm.owner.toBase58(), private: perm.data[34] === 1 });

  // Account validation pins the validator before any handler logic runs.
  await expectRejected("delegate_to_other_validator", "InvalidDelegation", () =>
    delegateIx(round, A.publicKey, Keypair.generate().publicKey).then((ix) => ix.rpc()),
  );

  // ---- early return attempts
  const seal = (er: Connection, payer: Keypair, s: PublicKey) => async () =>
    sendEr(er, [await m.sealAndReturnShot().accountsPartial({ payer: payer.publicKey, shot: s }).instruction()], [payer]);
  await mustFail("early_seal_and_return", "RevealTooEarly", seal(erB, B, shots[0]!));
  await mustFail("stranger_direct_commit_undelegate", null, () => sendEr(erB, [createCommitAndUndelegateInstruction(B.publicKey, [shots[0]!])], [B]));

  await waitPer(erOp, tLock, "t_lock");
  await mustFail("write_after_t_lock", "InputClosed", write(erA, A, A, 3, [41]));
  await mustFail("base_reveal_while_delegated", null, () => reveal(round, A.publicKey));

  // ---- after t_end: seal and return (permissionless), then OPEN
  await waitUntil(tEnd, "t_end");
  await waitPer(erOp, tEnd, "t_end");
  const sealSigs = await Promise.all(shots.map((s) => seal(erOp, operator, s)()));
  const sealedAt = Date.now();
  const returnedMs: number[] = [];
  for (const s of shots) {
    for (let i = 0; i < 90; i++) {
      const info = await conn.getAccountInfo(s);
      if (info?.owner.equals(PROGRAM_ID)) break;
      await sleep(1000);
    }
    const info = (await conn.getAccountInfo(s))!;
    assert(info.owner.equals(PROGRAM_ID), `record ${s} not returned within 90s`);
    assert(decodeShot(info.data).sealed, "returned record not sealed");
    returnedMs.push(Date.now() - sealedAt);
  }
  log("sealed_and_returned", { sealSigs, returnedMs });

  const rules = (await accounts.rules.fetch(rulesPda(r.rulesVersion))).rules;
  const profile = (id: number) => rules.assets.find((a: any) => a.assetId === id);
  const [px, py] = [profile(r.assetX), profile(r.assetY)];
  const feeds = [px.lazerFeedId, py.lazerFeedId];
  const open = await fetchSigned(BigInt(t0) * 1_000_000n, feeds);
  log("submit_snapshot_open", await submitSnapshot(round, "open", open.message));

  // Seat 0 registers before the orb exists (scored later by score_entry),
  // seats 1-2 after it (scored on registration).
  log("register_reveal_seat0_pre_orb", { sig: await reveal(round, A.publicKey) });
  const close = await fetchSigned(BigInt(tEnd) * 1_000_000n, feeds);
  log("submit_snapshot_close", await submitSnapshot(round, "close", close.message));
  for (const k of [B, C]) log("register_reveal", { wallet: k.publicKey.toBase58(), sig: await reveal(round, k.publicKey) });
  await expectRejected("finalize_with_unscored_seat", "MissingReveal", () => transition(round, "finalizeRound"));
  log("score_entry_seat0", {
    sig: await m.scoreEntry().accountsStrict({ round, entry: entryPda(round, A.publicKey) }).rpc(),
  });

  // ---- off-chain recomputation
  r = await fetchRound(round);
  const big = (v: any) => BigInt(v.toString());
  const x = coordinate(big(r.openPrices[0]), big(r.closePrices[0]), big(px.cellStepPpb));
  const y = coordinate(big(r.openPrices[1]), big(r.closePrices[1]), big(py.cellStepPpb));
  assert(x === big(r.x) && y === big(r.y), "orb mismatch");
  const picks = [[40], [40], [0, 80]];
  let set: WinnerSet = EMPTY_WINNER_SET;
  const scores = picks.map((c) => entryScore(c, x, y));
  scores.forEach((s, seat) => (set = foldWinner(set, seat, s)));
  for (const [seat, k] of ks.entries()) {
    const e = await accounts.entry.fetch(entryPda(round, k.publicKey));
    assert(e.revealed && e.scored && big(e.score) === scores[seat], `seat ${seat} score mismatch`);
    assert(JSON.stringify(Array.from(e.cells).slice(0, e.shotCount)) === JSON.stringify(picks[seat]), `seat ${seat} cells mismatch`);
  }

  log("finalize_round", { sig: await transition(round, "finalizeRound") });
  r = await fetchRound(round);
  assert("finalized" in r.status, `expected Finalized, got ${JSON.stringify(r.status)}`);
  assert(r.winnerBitmap === set.winnerBitmap && r.validBitmap === 0b111, "winner set mismatch");
  log("finalized", {
    x, y, scores, bestScore: big(r.bestScore), validBitmap: r.validBitmap, winnerBitmap: r.winnerBitmap,
    winnerCount: r.winnerCount, perWinnerFloor: big(r.perWinnerFloor), remainder: big(r.remainder),
    multiWinner: r.winnerCount >= 2,
  });
  assert(r.winnerCount >= 2, "expected the A/B tie to share the pot");

  // ---- claims
  const entry = big(r.entryLamports);
  for (const [seat, k] of ks.entries()) {
    const want = finalizedEntitlement(seat, r.entryCount, entry, r.validBitmap, r.winnerBitmap);
    if (want === 0n) {
      await expectRejected(`claim_seat${seat}_loser`, "NoEntitlement", () => claim(round, k.publicKey));
      continue;
    }
    const before = BigInt(await balance(k.publicKey));
    const sig = await claim(round, k.publicKey);
    const got = BigInt(await balance(k.publicKey)) - before;
    assert(got === want, `seat ${seat} paid ${got}, want ${want}`);
    log("claim_for", { seat, lamports: got, sig });
  }
  log("close_vault", { sig: await closeVault(round) });
  for (const k of ks) await sweep(k);
  log("done", { pass: true, balance: await balance(operator.publicKey), chainTime: await chainTime() });
}

const delegateIx = async (round: PublicKey, wallet: PublicKey, validator: PublicKey) => {
  const shot = shotPda(round, wallet);
  return m.delegateShot().accountsStrict({
    payer: operator.publicKey,
    round,
    wallet,
    bufferShot: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(shot, PROGRAM_ID),
    delegationRecordShot: delegationRecordPdaFromDelegatedAccount(shot),
    delegationMetadataShot: delegationMetadataPdaFromDelegatedAccount(shot),
    shot,
    validator,
    ownerProgram: PROGRAM_ID,
    delegationProgram: DELEGATION_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });
};

const reveal = (round: PublicKey, wallet: PublicKey) =>
  m.registerReveal().accountsStrict({ round, entry: entryPda(round, wallet), shot: shotPda(round, wallet) }).rpc();

main()
  .catch((e) => {
    log("failed", { error: errorName(e) });
    process.exitCode = 1;
  })
  .finally(() => writeEvidence("step5", "devnet-step5.json"));

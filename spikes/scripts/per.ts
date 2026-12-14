// Spike 2–3–5 — MagicBlock Private Ephemeral Rollup on devnet (PRD §7, gate G2).
//
// Usage: pnpm spike:per
// Proves, with three fresh wallets (owner A, opponent B, spectator C) and a session key S:
//   - delegate a ShotRecord-like probe to the TEE validator, private permission (owner only)
//   - owner write + SessionTokenV2 write accepted; opponent write rejected
//   - B, C, no-token and public base RPC cannot read choices before t_end
//   - PER Clock vs wall clock vs base clock drift (spike 3)
//   - early seal rejected; direct Magic-program undelegate by a stranger rejected
//   - write after t_end rejected; seal_and_return after t_end returns sealed state to base
//   - session revocation: third party cannot revoke V2; owner revocation propagation latency
import { BN, type Program } from "@coral-xyz/anchor";
import {
  createCommitAndUndelegateInstruction,
  getAuthToken,
  permissionPdaFromAccount,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { createHash } from "node:crypto";
import nacl from "tweetnacl";
import {
  BASE_RPC,
  PROGRAM_ID,
  TEE_RPC,
  TEE_VALIDATOR,
  assertDevnet,
  errorSummary,
  loadKeypair,
  pda,
  programFor,
  record,
  sleep,
} from "./common.ts";

const SESSION_PROGRAM = new PublicKey("KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5");
const WINDOW_SECONDS = 75; // probe input window; real game uses 12s, spike needs setup slack

const disc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

async function teeConnection(kp: Keypair): Promise<Connection> {
  const { token } = await getAuthToken(TEE_RPC, kp.publicKey, (m: Uint8Array) =>
    Promise.resolve(nacl.sign.detached(m, kp.secretKey)),
  );
  return new Connection(`${TEE_RPC}?token=${token}`, "confirmed");
}

async function sendEr(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const res = await conn.confirmTransaction(sig, "confirmed");
  if (res.value.err) throw new Error(`ER tx ${sig} failed: ${JSON.stringify(res.value.err)}`);
  return sig;
}

/** Run `fn`, record outcome; `expectOk` states what a secure system must do. */
async function check(label: string, expectOk: boolean, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    const out = await fn();
    const pass = expectOk;
    record("per", { case: label, expected: expectOk ? "success" : "rejection", got: "success", pass, out });
    return pass;
  } catch (e) {
    const pass = !expectOk;
    record("per", { case: label, expected: expectOk ? "success" : "rejection", got: errorSummary(e), pass });
    return pass;
  }
}

async function main() {
  const base = new Connection(BASE_RPC, "confirmed");
  await assertDevnet(base);
  const funder = loadKeypair();
  const [A, B, C, S] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  record("per", {
    case: "wallets",
    owner: A.publicKey.toBase58(),
    opponent: B.publicKey.toBase58(),
    spectator: C.publicKey.toBase58(),
    sessionSigner: S.publicKey.toBase58(),
  });
  await sendAndConfirmTransaction(
    base,
    new Transaction().add(
      SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: A.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL }),
      SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: B.publicKey, lamports: 0.01 * LAMPORTS_PER_SOL }),
    ),
    [funder],
  );

  const progA: Program = programFor(base, A);
  const probe = pda([Buffer.from("probe"), A.publicKey.toBuffer()]);
  const tEnd = Math.floor(Date.now() / 1000) + WINDOW_SECONDS;
  const results: boolean[] = [];

  // ---- base: init + delegate to TEE
  const initSig = await progA.methods.initProbe(new BN(tEnd)).accountsPartial({ owner: A.publicKey, probe }).rpc();
  const delSig = await progA.methods
    .delegateProbe()
    .accountsPartial({ payer: A.publicKey, owner: A.publicKey, probe, validator: TEE_VALIDATOR })
    .rpc();
  record("per", { case: "init+delegate", initSig, delSig, probe: probe.toBase58(), tEnd });

  // ---- session token V2 on base: S may act for A on this program, 240s
  const sessionToken = PublicKey.findProgramAddressSync(
    [Buffer.from("session_token_v2"), PROGRAM_ID.toBuffer(), S.publicKey.toBuffer(), A.publicKey.toBuffer()],
    SESSION_PROGRAM,
  )[0];
  const validUntil = BigInt(Math.floor(Date.now() / 1000) + 240);
  const createData = Buffer.concat([
    disc("create_session_v2"),
    Buffer.from([1, 0]), // top_up: Some(false)
    Buffer.from([1]),
    (() => {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(validUntil);
      return b;
    })(),
    Buffer.from([0]), // lamports: None
  ]);
  const sessSig = await sendAndConfirmTransaction(
    base,
    new Transaction().add(
      new TransactionInstruction({
        programId: SESSION_PROGRAM,
        keys: [
          { pubkey: sessionToken, isSigner: false, isWritable: true },
          { pubkey: S.publicKey, isSigner: true, isWritable: true },
          { pubkey: A.publicKey, isSigner: true, isWritable: true },
          { pubkey: A.publicKey, isSigner: true, isWritable: false },
          { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: createData,
      }),
    ),
    [A, S],
  );
  record("per", { case: "session v2 created", sessSig, sessionToken: sessionToken.toBase58(), validUntil: validUntil.toString() });

  // ---- TEE connections (attested endpoint; each wallet authenticates itself)
  const [erA, erB, erC, erS] = [await teeConnection(A), await teeConnection(B), await teeConnection(C), await teeConnection(S)];
  const erNoToken = new Connection(TEE_RPC, "confirmed");
  const permission = permissionPdaFromAccount(probe);

  // Wait until the TEE sees the delegated probe.
  for (let i = 0; i < 30 && !(await erA.getAccountInfo(probe)); i++) await sleep(1000);

  const ix = (p: Program) => p.methods;
  const progOn = (conn: Connection, kp: Keypair) => programFor(conn, kp);

  results.push(
    await check("init_permission (private, owner-only)", true, async () =>
      sendEr(erA, [await ix(progOn(erA, A)).initPermission().accountsPartial({ payer: A.publicKey, probe, permission }).instruction()], [A]),
    ),
  );

  const write = (conn: Connection, signer: Keypair, rev: number, cells: number[], withSession = false) =>
    async () =>
      sendEr(
        conn,
        [
          await ix(progOn(conn, signer))
            .writeProbe(rev, Buffer.from(cells))
            // Anchor accepts null for an omitted optional account at runtime.
            .accountsPartial({ signer: signer.publicKey, probe, sessionToken: withSession ? sessionToken : null } as unknown as Record<string, PublicKey>)
            .instruction(),
        ],
        [signer],
      );

  results.push(await check("owner write rev1 [40,51]", true, write(erA, A, 1, [40, 51])));
  results.push(await check("session-key write rev2 [42,50]", true, write(erS, S, 2, [42, 50], true)));
  results.push(await check("opponent write (no authority) rejected", false, write(erB, B, 3, [0])));
  results.push(await check("invalid: duplicate cells rejected", false, write(erA, A, 3, [42, 42])));
  results.push(await check("invalid: stale revision rejected", false, write(erA, A, 2, [1])));
  results.push(await check("invalid: third shot rejected", false, write(erA, A, 3, [1, 2, 3])));

  // ---- privacy: nobody but A may see the choices before t_end
  const readCells = (conn: Connection) => async () => {
    const info = await conn.getAccountInfo(probe);
    if (!info) throw new Error("account not visible");
    const d = info.data;
    // 8 disc + 32 owner + 8 t_end + 4 revision + 1 count + 2 cells
    const cells = [d[8 + 32 + 8 + 4 + 1], d[8 + 32 + 8 + 4 + 2]];
    const revision = d.readUInt32LE(8 + 32 + 8);
    if (revision === 0 && cells[0] === 0 && cells[1] === 0) throw new Error("only blank copy visible");
    return { revision, cells };
  };
  results.push(await check("owner reads own private record", true, readCells(erA)));
  results.push(await check("opponent cannot read record", false, readCells(erB)));
  results.push(await check("spectator cannot read record", false, readCells(erC)));
  results.push(await check("no-token TEE read rejected", false, readCells(erNoToken)));
  results.push(await check("public base RPC shows no choices", false, readCells(base)));

  // ---- spike 3: clock drift. PER clock is recorded by each write.
  const drift: { wallMs: number; perClock: number; baseClock: number | null }[] = [];
  for (let rev = 3; rev <= 10; rev++) {
    const wallBefore = Date.now();
    try {
      await write(erA, A, rev, [rev])();
    } catch (e) {
      record("per", { case: "drift write failed", rev, error: errorSummary(e) });
      break;
    }
    const wallAfter = Date.now();
    const info = await erA.getAccountInfo(probe);
    const perClock = Number(info!.data.readBigInt64LE(8 + 32 + 8 + 4 + 1 + 2));
    const slot = await base.getSlot("confirmed");
    const baseClock = await base.getBlockTime(slot).catch(() => null);
    drift.push({ wallMs: (wallBefore + wallAfter) / 2, perClock, baseClock });
    await sleep(700);
  }
  record("per", {
    case: "clock drift samples",
    samples: drift.map((s) => ({
      perMinusWallMs: s.perClock * 1000 - s.wallMs,
      baseMinusWallMs: s.baseClock === null ? null : s.baseClock * 1000 - s.wallMs,
    })),
  });

  // ---- session revocation semantics
  const revokeIx = (authoritySigner: boolean) =>
    new TransactionInstruction({
      programId: SESSION_PROGRAM,
      keys: [
        { pubkey: sessionToken, isSigner: false, isWritable: true },
        { pubkey: A.publicKey, isSigner: false, isWritable: true },
        { pubkey: A.publicKey, isSigner: authoritySigner, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: disc("revoke_session_v2"),
    });
  results.push(
    await check("third party cannot revoke active V2 session", false, () =>
      sendAndConfirmTransaction(base, new Transaction().add(revokeIx(false)), [B]),
    ),
  );

  // ---- attacks on early reveal
  results.push(
    await check("early seal_and_return rejected (clock < t_end)", false, async () =>
      sendEr(erB, [await ix(progOn(erB, B)).sealAndReturn().accountsPartial({ payer: B.publicKey, probe }).instruction()], [B]),
    ),
  );
  results.push(
    await check("stranger direct Magic-program commit+undelegate rejected", false, () =>
      sendEr(erB, [createCommitAndUndelegateInstruction(B.publicKey, [probe])], [B]),
    ),
  );

  // Owner revokes; measure how long the TEE keeps accepting the session key.
  const revokeSig = await sendAndConfirmTransaction(base, new Transaction().add(revokeIx(true)), [A]);
  const revokedAt = Date.now();
  let acceptedAfterRevokeMs: number | null = null;
  for (let i = 0; i < 10; i++) {
    try {
      await write(erS, S, 11 + i, [7], true)();
      acceptedAfterRevokeMs = Date.now() - revokedAt;
    } catch (e) {
      record("per", { case: "session write after revoke rejected", afterMs: Date.now() - revokedAt, error: errorSummary(e) });
      break;
    }
    await sleep(1000);
  }
  record("per", { case: "revocation propagation", revokeSig, lastAcceptedAfterRevokeMs: acceptedAfterRevokeMs });

  // ---- after t_end: writes closed, seal & return
  const wait = tEnd * 1000 - Date.now() + 2000;
  if (wait > 0) await sleep(wait);
  // Use the correct next revision so the only possible rejection reason is the deadline.
  const curRev = (await erA.getAccountInfo(probe))!.data.readUInt32LE(8 + 32 + 8);
  results.push(await check("write after t_end rejected", false, write(erA, A, curRev + 1, [9])));
  results.push(
    await check("seal_and_return after t_end", true, async () =>
      sendEr(erB, [await ix(progOn(erB, B)).sealAndReturn().accountsPartial({ payer: B.publicKey, probe }).instruction()], [B]),
    ),
  );

  // Poll base until ownership returns to the Orbshot program.
  let returnedMs: number | null = null;
  const sealStart = Date.now();
  for (let i = 0; i < 60; i++) {
    const info = await base.getAccountInfo(probe);
    if (info && info.owner.equals(PROGRAM_ID)) {
      returnedMs = Date.now() - sealStart;
      const probeNs = (progA.account as unknown as Record<string, { fetch(k: PublicKey): Promise<unknown> }>)["probe"];
      const acc = (await probeNs.fetch(probe)) as { sealed: boolean; revision: number; cells: number[]; count: number };
      record("per", { case: "returned to base", returnedMs, sealed: acc.sealed, revision: acc.revision, count: acc.count, cells: acc.cells });
      results.push(acc.sealed === true);
      break;
    }
    await sleep(1000);
  }
  if (returnedMs === null) {
    record("per", { case: "returned to base", pass: false, error: "not returned within 60s" });
    results.push(false);
  }

  const pass = results.every(Boolean);
  record("per", { case: "summary", pass, passed: results.filter(Boolean).length, total: results.length });
  if (!pass) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

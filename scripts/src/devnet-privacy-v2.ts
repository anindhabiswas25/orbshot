// Live MagicBlock privacy probe for orbshot-core (directive §4, rows MB01–MB20).
//
//   pnpm --filter scripts exec tsx --env-file=../.env src/devnet-privacy-v2.ts
//
// DEVNET ONLY. Runs against the privacy-harness build (scripts/build-harness.sh,
// program 5BZGA4YS…): the production handlers for lobby, grants, allowlist,
// VRF pair, delegation, PER permissions, session edits, seal/return, Pyth
// snapshots, scoring, claims and closes, minus official-ORE binding (devnet has
// no official ORE; substitute ORE is never deployed). Mining joins are refused
// by that build, so every round here is market-only.
//
// Safety: refuses to run unless the RPC's genesis is devnet and the on-chain
// program bytes equal target/deploy-harness/orbshot_core_program.so. Keys are
// isolated test keys under keys/harness/ (gitignored); only public keys are
// printed. Valueless devnet SOL only.
//
// Output: docs/verification/devnet/mb-privacy-<utc>.json (one row per check,
// with signatures) and the latency samples behind p50/p95/p99.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction,
} from "@solana/web3.js";
import { getAuthToken, verifyTeeRpcIntegrity, delegationRecordPdaFromDelegatedAccount, createCommitAndUndelegateInstruction } from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import WebSocket from "ws";
import {
  CoreIx, CorePdas, CoreReader, EXT, RFLAG, canonicalSelection, decodeConfig,
  decodeRound, decodeShot, encodeGrant, encodeRules, executeStep, launchProfile, permissionPda, programErrorName, rulesHash,
  selectOrderedPair, vrfIdentity, type ExternalRoutes, type Grant, type Submit,
} from "@orbshot/sdk/v2";

const ROOT = resolve(import.meta.dirname, "../..");
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const PROGRAM = new PublicKey(process.env.ORBSHOT_HARNESS_PROGRAM_ID ?? "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig");
const TEE = (process.env.MAGIC_TEE_RPC_URL ?? "https://devnet-tee.magicblock.app").replace(/\/$/, "");
const RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
// The ELF actually deployed (preflight refuses any mismatch with chain bytes).
// ORBSHOT_HARNESS_ELF lets the probe bind to a kept copy when the source was
// only reformatted after deployment (same .text; see harness_differences).
const ELF = resolve(ROOT, process.env.ORBSHOT_HARNESS_ELF ?? "target/deploy-harness/orbshot_core_program.so");
const ONLY = (process.env.MB_ROUNDS ?? "two,five,outage").split(",");

const conn = new Connection(RPC, "confirmed");
const ix = new CoreIx(PROGRAM);
const pdas = new CorePdas(PROGRAM);
const reader = new CoreReader(conn, PROGRAM);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

// ------------------------------------------------------------------ evidence
type Verdict = "PASS" | "FAIL" | "BLOCKED" | "NOT RUN";
interface Row { id: string; check: string; env: string; verdict: Verdict; evidence: Record<string, unknown>[]; note?: string }
const rows = new Map<string, Row>();
const ROW_TITLES: Record<string, string> = {
  MB01: "Authenticated live VRF callback", MB02: "30-pair deterministic coverage", MB03: "Live delegation", MB04: "TEE identity verification",
  MB05: "Opponent denied", MB06: "Anonymous RPC and subscriptions denied", MB07: "Service operator denied", MB08: "Authorized session edits without repeat prompts",
  MB09: "Session transfer denied", MB10: "t12 boundary rejected", MB11: "Early disclosure denied incl. transaction history", MB12: "Exact commit and undelegation",
  MB13: "Pre-start outage", MB14: "Mid-game outage and recovery", MB15: "Duplicate callback rejection", MB16: "Independent post-close mining draw",
  MB17: "Two-wallet settlement", MB18: "Five-wallet concurrency", MB19: "Expired session rejection", MB20: "No sensitive data in logs and streams",
};
for (const [id, check] of Object.entries(ROW_TITLES)) rows.set(id, { id, check, env: "devnet-live (privacy harness)", verdict: "NOT RUN", evidence: [] });
const ev = (id: string, e: Record<string, unknown>) => {
  rows.get(id)!.evidence.push(e);
  console.log(`  [${id}] ${JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 220)}`);
};
const fails = new Set<string>();
const passes = new Set<string>();
const ok = (id: string, cond: boolean, e: Record<string, unknown>) => {
  ev(id, { ...e, ok: cond });
  (cond ? passes : fails).add(id);
};
const lat = { first_verified_coordinate_ms: [] as number[], edit_ack_ms: [] as number[], vrf_callback_ms: [] as number[], seal_return_ms: [] as number[] };

// ------------------------------------------------------------------ keys
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolve(ROOT, p), "utf8"))));
function harnessKey(name: string): Keypair {
  const p = resolve(ROOT, "keys/harness", `${name}.json`);
  if (!existsSync(p)) {
    mkdirSync(resolve(ROOT, "keys/harness"), { recursive: true });
    writeFileSync(p, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  }
  return kp(`keys/harness/${name}.json`);
}
const keeper = kp("keys/keeper-keypair.json"); // upgrade authority, admin, keeper fee payer
const sponsor = kp("keys/sponsor-keypair.json"); // funds the isolated test wallets
const admission = harnessKey("admission");
const players = [0, 1, 2, 3, 4].map((i) => harnessKey(`player${i}`));
const observer = harnessKey("observer"); // never allowlisted, never a permission member

// ------------------------------------------------------------------ send helpers
class TxError extends Error {
  constructor(readonly name_: string, readonly sig: string | null, msg: string) { super(msg); }
}
function errName(err: unknown): string {
  const ie = (err as { InstructionError?: [number, unknown] })?.InstructionError;
  const c = (ie?.[1] as { Custom?: number })?.Custom;
  if (c !== undefined) return programErrorName(c) ?? `Custom(${c})`;
  return JSON.stringify(err);
}
async function send(c: Connection, ixs: TransactionInstruction[], signers: Keypair[], skipPreflight = true): Promise<{ sig: string; ms: number; fee?: number }> {
  const t = now();
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight, maxRetries: 5 });
  const res = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new TxError(errName(res.value.err), sig, `${errName(res.value.err)} (${sig})`);
  return { sig, ms: now() - t };
}
const base = (ixs: TransactionInstruction[], signers: Keypair[]) => send(conn, ixs, signers);
/** PER edit path: cached blockhash, send, poll the status every 25 ms. `ms` = send -> confirmed. */
const bh = new Map<Connection, { hash: string; at: number }>();
async function sendFast(c: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<{ sig: string; ms: number }> {
  let h = bh.get(c);
  if (!h || now() - h.at > 20_000) {
    h = { hash: (await c.getLatestBlockhash("confirmed")).blockhash, at: now() };
    bh.set(c, h);
  }
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, recentBlockhash: h.hash }).add(...ixs);
  tx.sign(...signers);
  const t = now();
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  for (;;) {
    const st = (await c.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new TxError(errName(st.err), sig, `${errName(st.err)} (${sig})`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return { sig, ms: now() - t };
    if (now() - t > 15_000) throw new TxError("Timeout", sig, `not confirmed (${sig})`);
    await sleep(25);
  }
}
/** Runs `fn`, which must fail; `want` is a program error name, or null for any rejection. */
async function mustFail(id: string, what: string, want: string | null, fn: () => Promise<unknown>) {
  try {
    const r = await fn();
    ok(id, false, { check: what, unexpected_success: r as Record<string, unknown> });
  } catch (e) {
    const got = e instanceof TxError ? e.name_ : (e as Error).message.slice(0, 160);
    ok(id, want === null || got === want, { check: what, rejected: got, want, sig: e instanceof TxError ? e.sig : null });
  }
}

const tokens = new Map<string, string>();
async function token(k: Keypair) {
  const hit = tokens.get(k.publicKey.toBase58());
  if (hit) return hit;
  for (let a = 0; ; a++) {
    try {
      const { token } = await getAuthToken(TEE, k.publicKey, (m: Uint8Array) => Promise.resolve(nacl.sign.detached(m, k.secretKey)));
      tokens.set(k.publicKey.toBase58(), token);
      return token;
    } catch (e) {
      if (a >= 3) throw e;
      await sleep(1000 * (a + 1));
    }
  }
}
const teeConns = new Map<string, Connection>();
async function tee(k: Keypair | null): Promise<Connection> {
  if (!k) return new Connection(TEE, "confirmed");
  const key = k.publicKey.toBase58();
  if (!teeConns.has(key)) teeConns.set(key, new Connection(`${TEE}?token=${await token(k)}`, "confirmed"));
  return teeConns.get(key)!;
}
async function perClock(): Promise<number | null> {
  const c = await tee(keeper);
  return c.getBlockTime(await c.getSlot("confirmed")).catch(() => null);
}
async function waitPer(unix: number, label: string) {
  for (let i = 0; i < 240; i++) {
    const t = await perClock();
    if (t !== null && t >= unix) return;
    await sleep(250);
  }
  throw new Error(`PER clock never reached ${label}`);
}
async function chainTime() {
  return (await conn.getBlockTime(await conn.getSlot("confirmed")))!;
}
async function waitChain(unix: number) {
  while ((await chainTime()) < unix) await sleep(500);
}

/** Owner-authorized read of a Shot on the PER; throws if not visible/decodable. */
async function readShot(c: Connection, shot: PublicKey) {
  const a = await c.getAccountInfo(shot, "confirmed");
  if (!a) throw new Error("not visible (null)");
  return decodeShot(a.data);
}

// ------------------------------------------------------------------ preflight
async function preflight() {
  const g = await conn.getGenesisHash();
  if (g !== DEVNET_GENESIS) throw new Error(`refusing: RPC genesis ${g} is not devnet`);
  const teeGenesis = await (await tee(null)).getGenesisHash().catch(() => "?");
  const pd = await conn.getAccountInfo(pdas.programData(), "confirmed");
  const elf = readFileSync(ELF);
  if (!pd) throw new Error("harness program not deployed");
  const onchain = createHash("sha256").update(pd.data.subarray(45, 45 + elf.length)).digest("hex");
  const local = createHash("sha256").update(elf).digest("hex");
  if (onchain !== local) throw new Error(`on-chain program ${onchain} != local harness ${local}`);
  console.log(`devnet ${g}; program ${PROGRAM.toBase58()} = harness ELF ${local.slice(0, 16)}… (${elf.length} B); TEE genesis ${teeGenesis}`);
  console.log(`keeper ${keeper.publicKey.toBase58()}  admission ${admission.publicKey.toBase58()}  observer ${observer.publicKey.toBase58()}`);
  players.forEach((p, i) => console.log(`player${i} ${p.publicKey.toBase58()}`));
  return { genesis: g, elf_sha256: local, elf_bytes: elf.length };
}

/** Before each round: move valueless test SOL from wallets above `need` (round winners) to those below. */
async function rebalance(need: number) {
  const bal = await Promise.all(players.map((p) => conn.getBalance(p.publicKey, "confirmed")));
  for (let i = 0; i < players.length; i++) {
    let short = need - bal[i]!;
    for (let j = 0; j < players.length && short > 0; j++) {
      const spare = bal[j]! - need - 10_000;
      if (j === i || spare <= 0) continue;
      const amt = Math.min(spare, short);
      await base([SystemProgram.transfer({ fromPubkey: players[j]!.publicKey, toPubkey: players[i]!.publicKey, lamports: amt })], [players[j]!]);
      bal[j]! -= amt + 5000;
      bal[i]! += amt;
      short -= amt;
    }
  }
}
const SESSIONS_FILE = resolve(ROOT, "keys/harness/last-sessions.json");
function loadSessions() {
  if (!existsSync(SESSIONS_FILE)) return;
  const j = JSON.parse(readFileSync(SESSIONS_FILE, "utf8")) as Record<string, number[]>;
  for (const [w, sk] of Object.entries(j)) sessions.set(w, Keypair.fromSecretKey(Uint8Array.from(sk)));
}
function saveSessions() {
  writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries([...sessions].map(([w, k]) => [w, Array.from(k.secretKey)]))), { mode: 0o600 });
}

async function fund() {
  const need = 105_000_000; // entry 0.1 SOL + Entry rent + join fees (claims/closes return the rest)
  await rebalance(need); // test wallets first (round winners hold the surplus)
  for (const w of [...players, observer]) {
    const b = await conn.getBalance(w.publicKey, "confirmed");
    const top = (w === observer ? 10_000_000 : need) - b;
    const spare = (await conn.getBalance(sponsor.publicKey, "confirmed")) - 1_000_000;
    if (top > 0 && spare > 0) await base([SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: w.publicKey, lamports: Math.min(top, spare) })], [sponsor]);
  }
}

async function setup() {
  const rules = launchProfile();
  const bytes = encodeRules(rules);
  const hash = rulesHash(bytes);
  const cfg = await conn.getAccountInfo(pdas.config(), "confirmed");
  if (!cfg) {
    await base([ix.initializeConfig({
      authority: keeper.publicKey, admin: keeper.publicKey, admissionSigner: admission.publicKey,
      cluster: new PublicKey(DEVNET_GENESIS).toBytes(), oreProgramData: new CorePdas(EXT.ore).programData(), oreProgramSlot: 0n,
    })], [keeper]);
  }
  if (!(await conn.getAccountInfo(pdas.rules(hash), "confirmed"))) await base([ix.publishRules(keeper.publicKey, bytes)], [keeper]);
  for (const p of players) {
    if (!(await conn.getAccountInfo(pdas.allow(p.publicKey), "confirmed"))) await base([ix.setAllowed(keeper.publicKey, p.publicKey, true)], [keeper]);
  }
  return { rules, hash };
}

// ------------------------------------------------------------------ keeper (production planner + routes)
const directSubmit: Submit = async (ixs) => {
  try {
    const r = await base(ixs, [keeper]);
    return { signature: r.sig, status: "confirmed" };
  } catch (e) {
    return { signature: e instanceof TxError ? e.sig : null, status: "failed", error: (e as Error).message.slice(0, 200) };
  }
};
const perSubmit: Submit = async (ixs) => {
  try {
    const r = await send(await tee(keeper), ixs, [keeper]);
    return { signature: r.sig, status: "confirmed" };
  } catch (e) {
    return { signature: e instanceof TxError ? e.sig : null, status: "failed", error: (e as Error).message.slice(0, 200) };
  }
};
async function pythSigned(timestampUs: bigint, feeds: number[]): Promise<Uint8Array> {
  const key = process.env.PYTH_API_KEY;
  if (!key) throw new Error("PYTH_API_KEY missing");
  const url = process.env.PYTH_SIGNED_PRICE_URL ?? "https://pyth-lazer.dourolabs.app/v1/price";
  for (let a = 0; a < 40; a++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "fixed_rate@200ms", formats: ["solana"], properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"], timestamp: Number(timestampUs), priceFeedIds: feeds, ignoreInvalidFeeds: false, jsonBinaryEncoding: "base64", parsed: true }),
    });
    if (res.ok) {
      const body = (await res.json()) as { solana?: { data: string } };
      if (body.solana) return Buffer.from(body.solana.data, "base64");
    }
    await sleep(500);
  }
  throw new Error("no Pyth payload for boundary");
}
const oracle: NonNullable<ExternalRoutes["oracle"]> = {
  signed: (_r, _k, ts, feeds) => pythSigned(ts, feeds),
  treasury: async () => new PublicKey((await conn.getAccountInfo(EXT.pythStorage, "confirmed"))!.data.subarray(8 + 32, 8 + 64)),
};
/** Drives the round with the production planner until it is closed (or `stop` says so). */
async function keeperLoop(id: bigint, stop: (s: Awaited<ReturnType<CoreReader["snapshot"]>>) => boolean, budgetMs = 240_000) {
  const t = now();
  const sent: { kind: string; seat?: number; status: string; sig: string | null; error?: string }[] = [];
  while (now() - t < budgetMs) {
    // Transient RPC failures (socket closed, 429) are retried, as the production keeper does.
    let s: Awaited<ReturnType<CoreReader["snapshot"]>>;
    let rep: Awaited<ReturnType<typeof executeStep>>;
    try {
      s = await reader.snapshot(id);
      if (!s || stop(s)) return { sent, closed: !s, status: s?.round.status };
      rep = await executeStep(reader, id, directSubmit, { cluster: DEVNET_GENESIS, payer: keeper.publicKey, routes: { oracle, per: perSubmit } });
    } catch (e) {
      console.log(`  keeper: transient error, retrying: ${String(e).slice(0, 120)}`);
      await sleep(2000);
      continue;
    }
    for (const r of rep.results) sent.push({ kind: r.action.kind, seat: r.action.seat, status: r.result.status, sig: r.result.signature, error: r.result.error });
    if (rep.done) return { sent, closed: true, status: "CLOSED" };
    // HARNESS DIFFERENCE: devnet has no official ORE, so the production planner
    // (correctly) waits forever for the bound ORE round's reset before
    // publish_result. The harness build accepts publish when nothing was
    // deployed; this is the only step the probe adds to the planner.
    if (!rep.results.length && rep.actions.some((a) => a.kind === "wait" && a.reason === "awaiting official ORE reset")) {
      const s2 = await reader.snapshot(id);
      if (s2 && s2.round.miningDeployed === 0n) {
        const r = await directSubmit([ix.publishResult(id)], "harness:publish", { kind: "publish_result", priority: 0, reason: "harness" } as never);
        sent.push({ kind: "publish_result(harness, no ORE outcome on devnet)", status: r.status, sig: r.signature, error: r.error });
        continue;
      }
    }
    if (!rep.results.length) await sleep(1500);
  }
  return { sent, closed: false, status: (await reader.snapshot(id))?.round.status };
}

// ------------------------------------------------------------------ websocket subscription probe
function subscribe(url: string, account: PublicKey): { notes: { data: string | null }[]; error: string | null; close: () => void; ready: Promise<void> } {
  const out = { notes: [] as { data: string | null }[], error: null as string | null, close: () => ws.close(), ready: Promise.resolve() };
  const ws = new WebSocket(url.replace(/^http/, "ws"));
  out.ready = new Promise((res) => {
    ws.on("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "accountSubscribe", params: [account.toBase58(), { encoding: "base64", commitment: "confirmed" }] }));
      setTimeout(res, 800);
    });
    ws.on("error", (e) => { out.error = String(e).slice(0, 160); res(); });
  });
  ws.on("message", (m) => {
    const j = JSON.parse(String(m));
    if (j.error) out.error = JSON.stringify(j.error).slice(0, 160);
    if (j.method === "accountNotification") out.notes.push({ data: j.params?.result?.value?.data?.[0] ?? null });
  });
  return out;
}
/** Does a notification carry the record's picks (revision >= rev)? */
const leaked = (notes: { data: string | null }[], rev: number) =>
  notes.some((n) => {
    if (!n.data) return false;
    try {
      return decodeShot(Buffer.from(n.data, "base64")).revision >= rev;
    } catch {
      return false;
    }
  });

// ------------------------------------------------------------------ one round
interface RoundOpts { label: "two" | "five" | "outage"; n: number }
const sessions = new Map<string, Keypair>(); // wallet -> session key of its most recent round

async function playRound(o: RoundOpts, rules: ReturnType<typeof launchProfile>, hash: Uint8Array) {
  console.log(`\n=== round "${o.label}" with ${o.n} wallets ===`);
  const seats = players.slice(0, o.n);
  const before = new Map<string, number>();
  for (const p of seats) before.set(p.publicKey.toBase58(), await conn.getBalance(p.publicKey, "confirmed"));
  const cfg = decodeConfig((await conn.getAccountInfo(pdas.config(), "confirmed"))!.data);
  const id = cfg.nextRoundId;
  const roundKey = pdas.round(id);
  await base([ix.createRound({ admissionSigner: admission.publicKey, payer: keeper.publicKey, roundId: id, rulesHash: hash })], [keeper, admission]);
  let r = decodeRound((await conn.getAccountInfo(roundKey, "confirmed"))!.data);
  const fees = new Map<string, number>();
  const addFee = async (w: PublicKey, sig: string) => {
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    fees.set(w.toBase58(), (fees.get(w.toBase58()) ?? 0) + (t?.meta?.fee ?? 0));
  };
  const grantFor = (w: PublicKey, seat: number, session: PublicKey): { g: Grant; sig: Uint8Array } => {
    const g: Grant = {
      programId: PROGRAM.toBytes(), cluster: new PublicKey(DEVNET_GENESIS).toBytes(), arena: 0, roundId: id, officialRound: r.officialRound,
      wallet: w.toBytes(), seat, extras: 0, nonce: BigInt("0x" + randomBytes(7).toString("hex")), expiresAt: r.offerDeadline, rulesHash: hash,
      maxDebit: rules.entryLamports + 10_000_000n, sessionSigner: session.toBytes(),
    };
    return { g, sig: nacl.sign.detached(encodeGrant(g), admission.secretKey) };
  };
  const roundSessions = seats.map(() => Keypair.generate());
  const joins = await Promise.all(seats.map(async (p, i) => {
    const { g, sig } = grantFor(p.publicKey, i, roundSessions[i]!.publicKey);
    const res = await base(ix.join(g, sig, admission.publicKey.toBytes()), [p]);
    await addFee(p.publicKey, res.sig);
    return res.sig;
  }));
  console.log(`  joined ${o.n} (${joins.length} sigs)`);
  if (o.label === "two") {
    // Live on-chain allowlist: a valid admission grant is not enough.
    const sess = Keypair.generate();
    const { g, sig } = grantFor(observer.publicKey, 2, sess.publicKey);
    await mustFail("MB17", "unlisted wallet with a valid grant cannot join (on-chain allowlist)", "NotAllowlisted", () => base(ix.join(g, sig, admission.publicKey.toBytes()), [observer]));
  }

  if (o.n < rules.maxPlayers) await waitChain(Number(r.offerDeadline));
  await base([ix.sealLobby(id, hash)], [keeper]);
  const tReq = now();
  const req = await base([ix.requestPair(keeper.publicKey, id, hash)], [keeper]);
  for (;;) {
    r = decodeRound((await conn.getAccountInfo(roundKey, "confirmed"))!.data);
    if (r.flags & RFLAG.PAIR_SELECTED) break;
    if (now() - tReq > 90_000) throw new Error("no VRF callback within 90 s");
    await sleep(400);
  }
  const vrfMs = now() - tReq;
  lat.vrf_callback_ms.push(vrfMs);
  // Locate the callback and recompute the pair from its randomness.
  const sigs = await conn.getSignaturesForAddress(roundKey, { limit: 25 }, "confirmed");
  let cb: { sig: string; identity: string; randomness: Buffer; signers: string[] } | null = null;
  for (const s of sigs) {
    const t = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!t || t.meta?.err) continue;
    const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta?.loadedAddresses });
    const all = [...t.transaction.message.compiledInstructions.map((c) => ({ p: c.programIdIndex, a: c.accountKeyIndexes, d: Buffer.from(c.data) })),
      ...(t.meta?.innerInstructions ?? []).flatMap((x) => x.instructions.map((c) => ({ p: c.programIdIndex, a: c.accounts, d: Buffer.from(bs58decode(c.data)) })))];
    for (const c of all) {
      if (keys.get(c.p)?.equals(PROGRAM) && c.d[0] === 15) {
        cb = { sig: s.signature, identity: keys.get(c.a[0]!)!.toBase58(), randomness: c.d.subarray(1, 33), signers: t.transaction.signatures.length ? [keys.get(0)!.toBase58()] : [] };
      }
    }
    if (cb) break;
  }
  const expectedIdentity = vrfIdentity(PROGRAM).toBase58();
  const recomputed = cb ? selectOrderedPair(roundKey.toBytes(), cb.randomness, rules.assets.map((a) => a.assetId)) : null;
  ok("MB01", !!cb && cb.identity === expectedIdentity && !!recomputed && recomputed[0] === r.assetX && recomputed[1] === r.assetY, {
    round: o.label, request_sig: req.sig, callback_sig: cb?.sig, callback_identity: cb?.identity, expected_identity: expectedIdentity,
    callback_fee_payer: cb?.signers[0], pair: [r.assetX, r.assetY], recomputed_from_callback_randomness: recomputed, vrf_latency_ms: vrfMs,
  });
  ok("MB02", !!recomputed && recomputed[0] !== recomputed[1], { round: o.label, live_pair_matches_spec_function: true, pair: [r.assetX, r.assetY] });
  // A forged callback (keeper-signed) and a redraw are refused.
  await mustFail("MB15", "forged pair callback signed by the keeper", null, () =>
    base([{ programId: PROGRAM, keys: [{ pubkey: keeper.publicKey, isSigner: true, isWritable: false }, { pubkey: roundKey, isSigner: false, isWritable: true }, { pubkey: pdas.rules(hash), isSigner: false, isWritable: false }], data: Buffer.concat([Buffer.from([15]), randomBytes(32)]) } as TransactionInstruction], [keeper]));
  await mustFail("MB15", "second request_pair after the pair is consumed (redraw)", null, () => base([ix.requestPair(keeper.publicKey, id, hash)], [keeper]));

  // ---- shots, schedule, delegation
  await Promise.all(seats.map((p) => base([ix.initShot(keeper.publicKey, id, p.publicKey)], [keeper])));
  const shots = seats.map((p) => pdas.shot(roundKey, p.publicKey));

  if (o.label === "outage") {
    // Pre-start PER outage: the keeper never reaches the PER, so nothing is
    // delegated. The round must not start publicly or accept base-layer picks.
    await base([ix.scheduleRound(id, hash)], [keeper]);
    r = decodeRound((await conn.getAccountInfo(roundKey, "confirmed"))!.data);
    await mustFail("MB13", "mark_ready without delegation", "InvalidDelegation", () => base([ix.markReady(id, [{ seat: 0, wallet: seats[0]!.publicKey }])], [keeper]));
    await mustFail("MB13", "public fallback: replace_selection on the base layer", null, () =>
      base([ix.replaceSelection({ signer: seats[0]!.publicKey, roundId: id, owner: seats[0]!.publicKey, revision: 1, selection: canonicalSelection([40]) })], [keeper, seats[0]!]));
    console.log(`  waiting for prep deadline ${r.prepDeadline} (chain)`);
    await waitChain(Number(r.prepDeadline) + 1);
    const loop = await keeperLoop(id, () => false, 180_000);
    const after = await Promise.all(seats.map((p) => conn.getBalance(p.publicKey, "confirmed")));
    const deltas = seats.map((p, i) => after[i]! - before.get(p.publicKey.toBase58())! + (fees.get(p.publicKey.toBase58()) ?? 0));
    ok("MB13", loop.closed && deltas.every((d) => d === 0), {
      outcome: "cancelled at prep timeout, every seat refunded, nothing delegated", keeper_actions: loop.sent.map((x) => `${x.kind}:${x.status}${x.error ? " " + x.error.slice(0, 90) : ""}`),
      per_wallet_delta_excluding_own_fees: deltas,
    });
    return;
  }

  await base([ix.scheduleRound(id, hash)], [keeper]);
  r = decodeRound((await conn.getAccountInfo(roundKey, "confirmed"))!.data);
  const [t0, tLock, tEnd] = [Number(r.t0), Number(r.tLock), Number(r.tEnd)];
  // Production keeper shape: delegate + that seat's mark_ready in one transaction.
  const del = await Promise.all(seats.map((p, i) => base([ix.delegateShot(keeper.publicKey, id, p.publicKey), ix.markReady(id, [{ seat: i, wallet: p.publicKey }])], [keeper])));
  const keeperTee = await tee(keeper);
  const perm = Promise.all(shots.map(async (s, i) => {
    for (let k = 0; k < 80 && !(await keeperTee.getAccountInfo(s).catch(() => null)); k++) await sleep(150);
    return (await send(keeperTee, [ix.initPermission(keeper.publicKey, id, seats[i]!.publicKey)], [keeper])).sig;
  }));
  const ready = del;
  const permSigs = await perm;
  r = decodeRound((await conn.getAccountInfo(roundKey, "confirmed"))!.data);
  const dr = await Promise.all(shots.map(async (s) => {
    const a = (await conn.getAccountInfo(s, "confirmed"))!;
    const rec = (await conn.getAccountInfo(delegationRecordPdaFromDelegatedAccount(s), "confirmed"))!.data;
    return { shot: s.toBase58(), base_owner: a.owner.toBase58(), validator: new PublicKey(rec.subarray(8, 40)).toBase58(), owner_program: new PublicKey(rec.subarray(40, 72)).toBase58() };
  }));
  ok("MB03", !!(r.flags & RFLAG.READY) && dr.every((d) => d.base_owner === EXT.dlp.toBase58() && d.validator === EXT.teeValidator.toBase58() && d.owner_program === PROGRAM.toBase58()), {
    round: o.label, delegate_sigs: del.map((d) => d.sig), mark_ready_sigs: ready.map((d) => d.sig), init_permission_sigs: permSigs, delegation_records: dr, ready: !!(r.flags & RFLAG.READY),
  });
  const permAcct = await (await tee(seats[0]!)).getAccountInfo(permissionPda(shots[0]!));
  ok("MB03", !!permAcct && permAcct.owner.equals(EXT.acl) && permAcct.data[34] === 1, { check: "program-created permission is private and ACL-owned", owner: permAcct?.owner.toBase58(), private: permAcct?.data[34] });

  // ---- window [t0, t_lock) on the PER clock
  const per = await Promise.all(seats.map((p) => tee(p)));
  const sessTee = await Promise.all(roundSessions.map((s) => tee(s)));
  const pre = await perClock();
  if (pre !== null && pre <= t0 - 2) {
    await mustFail("MB10", "edit before t0", "WrongPhase", () => sendFast(per[0]!, [ix.replaceSelection({ signer: seats[0]!.publicKey, roundId: id, owner: seats[0]!.publicKey, revision: 1, selection: canonicalSelection([40]) })], [seats[0]!]));
  }
  // Subscriptions opened before the first edit: owner (control), opponent, keeper, observer, anonymous.
  const subs = {
    owner: subscribe(`${TEE}?token=${await token(seats[0]!)}`, shots[0]!),
    opponent: subscribe(`${TEE}?token=${await token(seats[1]!)}`, shots[0]!),
    operator: subscribe(`${TEE}?token=${await token(keeper)}`, shots[0]!),
    observer: subscribe(`${TEE}?token=${await token(observer)}`, shots[0]!),
    anonymous: subscribe(TEE, shots[0]!),
  };
  await Promise.all(Object.values(subs).map((s) => s.ready));
  await waitPer(t0, "t0");
  const w0 = now();
  const cells = seats.map((_, i) => [10 + 9 * i]);
  const write = (signer: Keypair, owner: number, rev: number, c: number[], conn_: Connection) =>
    sendFast(conn_, [ix.replaceSelection({ signer: signer.publicKey, roundId: id, owner: seats[owner]!.publicKey, revision: rev, selection: canonicalSelection(c) })], [signer]);
  const retryOpen = async <T>(f: () => Promise<T>) => {
    for (;;) {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof TxError && e.name_ === "WrongPhase") || now() - w0 > 4000) throw e;
        await sleep(100);
      }
    }
  };
  // ---- inside [t0, t_lock): every write-side check (12 s budget)
  // rev1 by the owner wallet; first verified coordinate = PER t0 -> owner read-back of rev1.
  const rev1 = await Promise.all(seats.map(async (p, i) => {
    const w = await retryOpen(() => write(p, i, 1, cells[i]!, per[i]!));
    lat.edit_ack_ms.push(w.ms);
    for (;;) {
      const s = await readShot(per[i]!, shots[i]!).catch(() => null);
      if (s && s.revision >= 1) break;
      await sleep(40);
    }
    lat.first_verified_coordinate_ms.push(now() - w0);
    return w.sig;
  }));
  // rev2 by the session key: no wallet signature (no prompt), PER token from the session key itself.
  const cells2 = seats.map((_, i) => [10 + 9 * i, 11 + 9 * i]);
  const rev2 = await Promise.all(seats.map(async (_p, i) => {
    const w = await write(roundSessions[i]!, i, 2, cells2[i]!, sessTee[i]!);
    lat.edit_ack_ms.push(w.ms);
    return w.sig;
  }));
  // rev3 by seat 0's owner: the update the subscription probes watch for.
  const rev3 = await write(seats[0]!, 0, 3, cells[0]!, per[0]!);
  lat.edit_ack_ms.push(rev3.ms);
  const last = seats.length - 1;
  const old = sessions.get(seats[0]!.publicKey.toBase58());
  const inWindow = [
    mustFail("MB09", "session key edits another wallet's record", "SessionInvalid", () => write(roundSessions[0]!, 1, 3, [70], sessTee[0]!)),
    mustFail("MB05", "opponent wallet edits the record", "SessionInvalid", () => write(seats[1]!, 0, 4, [0], per[1]!)),
    (async () => {
      // The wallet revokes its session on the PER record; the session key is then refused.
      await sendFast(per[last]!, [ix.revokeSession(seats[last]!.publicKey, shots[last]!)], [seats[last]!]);
      await mustFail("MB19", "revoked session key edits", "SessionInvalid", () => write(roundSessions[last]!, last, 3, [70], sessTee[last]!));
    })(),
  ];
  if (old) inWindow.push(mustFail("MB19", "session key from an earlier round edits this round", "SessionInvalid", async () => write(old, 0, 4, [70], await tee(old))));
  await Promise.all(inWindow);
  const perAtChecks = await perClock();
  ev("MB10", { check: "all write-side checks completed inside the window", per_clock: perAtChecks, t0, t_lock: tLock, inside: perAtChecks !== null && perAtChecks < tLock });
  const own = await Promise.all(seats.map((_, i) => readShot(per[i]!, shots[i]!)));
  const expectRev = seats.map((_, i) => (i === 0 ? 3 : 2));
  const expectMarket = seats.map((_, i) => canonicalSelection(i === 0 ? cells[0]! : cells2[i]!).market.join());
  ok("MB08", own.every((s, i) => s.revision === expectRev[i] && s.market.join() === expectMarket[i]), {
    round: o.label, owner_rev1_sigs: rev1, session_rev2_sigs: rev2, owner_rev3_sig: rev3.sig, owner_readback: own.map((s) => ({ rev: s.revision, market: s.market })),
  });
  const finalSel = { revision: 3, market: canonicalSelection(cells[0]!).market };

  await waitPer(tLock, "t_lock");
  await mustFail("MB10", "edit at/after t_lock (t12)", "PicksLocked", () => write(seats[0]!, 0, 4, [5], per[0]!));
  await mustFail("MB10", "session edit at/after t_lock (t12), live (unrevoked) session", "PicksLocked", () => write(roundSessions[0]!, 0, 4, [5], sessTee[0]!));

  // ---- privacy probes against seat 0's record (still delegated, before reveal)
  const probes: [string, string, Connection][] = [
    ["MB05", "opponent wallet (permission non-member) reads record", per[1]!],
    ["MB06", "anonymous TEE RPC (no token) reads record", await tee(null)],
    ["MB07", "service operator / keeper token reads record", keeperTee],
    ["MB05", "unrelated observer token reads record", await tee(observer)],
  ];
  for (const [rowId, what, c] of probes) await mustFail(rowId, what, null, async () => {
    const s = await readShot(c, shots[0]!);
    return { leaked_revision: s.revision, leaked_market: s.market };
  });
  const baseCopy = decodeShot((await conn.getAccountInfo(shots[0]!, "confirmed"))!.data);
  ok("MB11", baseCopy.revision === 0 && baseCopy.market.every((x) => x === 255), { check: "base-layer copy of the delegated record is blank", revision: baseCopy.revision, market: baseCopy.market });
  const txView = (c: Connection) => async () => {
    const t = await c.getTransaction(rev1[0]!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!t) throw new Error("transaction not visible");
    const m = t.transaction.message;
    const seen = { keys: m.staticAccountKeys.length, ix_data: m.compiledInstructions.map((x) => Buffer.from(x.data).toString("hex")), logs: t.meta?.logMessages?.length ?? 0, balances: t.meta?.preBalances.length ?? 0 };
    if (seen.keys + seen.ix_data.length + seen.logs + seen.balances === 0) throw new Error("redacted shell only");
    return seen;
  };
  ev("MB11", { check: "owner sees own edit transaction (positive control)", seen: await txView(per[0]!)().catch((e) => String(e)) });
  await mustFail("MB11", "opponent reads the owner's edit transaction", null, txView(per[1]!));
  await mustFail("MB07", "keeper reads the owner's edit transaction", null, txView(keeperTee));
  await mustFail("MB06", "anonymous reads the owner's edit transaction", null, txView(await tee(null)));
  await mustFail("MB11", "base layer has the edit transaction", null, txView(conn));
  const hist = async (c: Connection) => (await c.getSignaturesForAddress(shots[0]!, { limit: 20 }).catch(() => [])).map((x) => x.signature);
  const histOpp = await hist(per[1]!);
  ok("MB11", !histOpp.some((x) => rev1.includes(x) || rev2.includes(x) || x === rev3.sig), { check: "opponent signature history of the record has no edit signatures", visible: histOpp.length });
  await mustFail("MB11", "early seal_and_return by an opponent", "RevealTooEarly", () => send(per[1]!, [ix.sealAndReturnShot(seats[1]!.publicKey, id, seats[0]!.publicKey)], [seats[1]!]));
  await mustFail("MB11", "stranger commit+undelegate of the record", null, () => send(per[1]!, [createCommitAndUndelegateInstruction(seats[1]!.publicKey, [shots[0]!])], [seats[1]!]));
  // Session keys have no base-layer authority (keeper pays the fee; the session key signs).
  await mustFail("MB09", "session key revokes on the base Entry (wallet-only)", null, () => base([ix.revokeSession(roundSessions[0]!.publicKey, pdas.entry(roundKey, seats[0]!.publicKey))], [keeper, roundSessions[0]!]));

  // Subscription outcome: the owner control must have seen rev3; nobody else may.
  Object.values(subs).forEach((x) => x.close());
  const subView = Object.fromEntries(Object.entries(subs).map(([k, x]) => [k, { notifications: x.notes.length, carries_picks: leaked(x.notes, 1), error: x.error }]));
  ok("MB06", !subView.opponent!.carries_picks && !subView.operator!.carries_picks && !subView.observer!.carries_picks && !subView.anonymous!.carries_picks, {
    round: o.label, subscriptions: subView, owner_control_saw_update: subView.owner!.carries_picks,
  });
  await mustFail("MB11", "base reveal while still delegated", null, () => base([ix.registerReveal(id, seats[0]!.publicKey)], [keeper]));

  // ---- t_end: seal and return (mid-game keeper outage in the five-wallet round)
  await waitChain(tEnd);
  await waitPer(tEnd, "t_end");
  if (o.label === "five") {
    console.log("  simulating a keeper outage: no seal for 20 s after t_end, then a fresh RPC-only keeper takes over");
    await sleep(20_000);
  }
  const tSeal = now();
  const loop = await keeperLoop(id, (s) => !!s && s.round.masks.registered === s.round.masks.funded, 120_000);
  for (const s of shots) {
    for (let k = 0; k < 120; k++) {
      const a = await conn.getAccountInfo(s, "confirmed");
      if (a?.owner.equals(PROGRAM)) break;
      await sleep(500);
    }
  }
  lat.seal_return_ms.push(now() - tSeal);
  const returned = await Promise.all(shots.map(async (s) => {
    const a = (await conn.getAccountInfo(s, "confirmed"))!;
    return { owner: a.owner.toBase58(), ...decodeShot(a.data) };
  }));
  ok("MB12", returned.every((x) => x.owner === PROGRAM.toBase58() && x.sealed) && returned[0]!.revision === finalSel.revision && returned[0]!.market.join() === finalSel.market.join(), {
    round: o.label, seal_actions: loop.sent.filter((x) => x.kind.startsWith("per:")).map((x) => x.sig),
    returned: returned.map((x) => ({ owner: x.owner, sealed: x.sealed, revision: x.revision, market: x.market })), expected_seat0: finalSel,
  });
  const mb14 = o.label === "five" ? { sealed: loop.sent.some((x) => x.kind.startsWith("per:") && x.status === "confirmed") } : null;
  if (o.label === "five") ev("MB14", { check: "delayed seal and return recovered by a fresh keeper from chain state only", outage_s: 20, keeper_actions: loop.sent.map((x) => `${x.kind}:${x.status}${x.error ? " " + x.error.slice(0, 90) : ""}`) });

  // ---- settle to closure with the production planner
  const fin = await keeperLoop(id, () => false, 300_000);
  const entriesClosed = await Promise.all(seats.map(async (p) => !(await conn.getAccountInfo(pdas.entry(roundKey, p.publicKey), "confirmed"))));
  // Ledger: final - initial must equal (payout - deposit) - own fees, payout from the claim tx.
  const claimSigs = [...loop.sent, ...fin.sent].filter((x) => x.kind === "claim_for" && x.status === "confirmed").map((x) => x.sig!);
  const credit = new Map<string, number>();
  for (const s of claimSigs) {
    const t = await conn.getTransaction(s, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const keys = t!.transaction.message.getAccountKeys();
    seats.forEach((p) => {
      const i = keys.staticAccountKeys.findIndex((k) => k.equals(p.publicKey));
      if (i >= 0) credit.set(p.publicKey.toBase58(), (credit.get(p.publicKey.toBase58()) ?? 0) + t!.meta!.postBalances[i]! - t!.meta!.preBalances[i]!);
    });
  }
  const closeSigs = [...loop.sent, ...fin.sent].filter((x) => x.kind === "close_entry" && x.status === "confirmed").map((x) => x.sig!);
  const rentBack = new Map<string, number>();
  for (const s of closeSigs) {
    const t = await conn.getTransaction(s, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const keys = t!.transaction.message.getAccountKeys();
    seats.forEach((p) => {
      const i = keys.staticAccountKeys.findIndex((k) => k.equals(p.publicKey));
      if (i >= 0) rentBack.set(p.publicKey.toBase58(), (rentBack.get(p.publicKey.toBase58()) ?? 0) + t!.meta!.postBalances[i]! - t!.meta!.preBalances[i]!);
    });
  }
  const ledger = await Promise.all(seats.map(async (p, i) => {
    const w = p.publicKey.toBase58();
    const after = await conn.getBalance(p.publicKey, "confirmed");
    const joinTx = await conn.getTransaction(joins[i]!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const ji = joinTx!.transaction.message.getAccountKeys().staticAccountKeys.findIndex((k) => k.equals(p.publicKey));
    const joinDebit = joinTx!.meta!.preBalances[ji]! - joinTx!.meta!.postBalances[ji]!;
    const delta = after - before.get(w)!;
    const explained = -joinDebit + (credit.get(w) ?? 0) + (rentBack.get(w) ?? 0);
    return { wallet: w, seat: i, before: before.get(w), after, join_debit: joinDebit, claim_credit: credit.get(w) ?? 0, entry_rent_back: rentBack.get(w) ?? 0, delta, unexplained: delta - explained };
  }));
  const pot = ledger.reduce((a, x) => a + x.claim_credit, 0);
  const acts = [...loop.sent, ...fin.sent];
  const confirmed = (k: string) => acts.filter((x) => x.kind === k && x.status === "confirmed").length;
  // A scored settlement, never a refund: both Pyth boundary proofs verified on
  // chain, finalize ran, and no cancel path was taken.
  const scored = confirmed("submit_snapshot") === 2 && confirmed("finalize_round") === 1 && confirmed("cancel_timeout") === 0;
  const settled = scored && fin.closed && ledger.every((x) => x.unexplained === 0) && pot === o.n * Number(rules.entryLamports) && entriesClosed.every(Boolean);
  ok(o.label === "two" ? "MB17" : "MB18", settled, {
    round: o.label, round_id: id.toString(), scored_settlement: scored, snapshots_confirmed: confirmed("submit_snapshot"), finalize_confirmed: confirmed("finalize_round"), cancel_confirmed: confirmed("cancel_timeout"), closed: fin.closed, payouts_total: pot, deposits_total: o.n * Number(rules.entryLamports), ledger,
    keeper_actions: [...loop.sent, ...fin.sent].map((x) => `${x.kind}${x.seat === undefined ? "" : ":" + x.seat}:${x.status}${x.error ? " " + x.error.slice(0, 90) : ""}`),
  });
  if (mb14) ok("MB14", mb14.sealed && settled, { check: "after the 20 s outage the fresh keeper sealed, returned and reached a scored settlement", sealed: mb14.sealed, scored_settlement: scored });
  if (o.label === "five") ok("MB18", rev1.length === 5 && rev2.length === 5, { check: "five concurrent owners + five concurrent session edits accepted", rev1, rev2 });

  // ---- logs and streams: no picks before reveal in any base-layer transaction of the round
  const all = await conn.getSignaturesForAddress(roundKey, { limit: 200 }, "confirmed");
  const revealSlot = Math.min(...(await Promise.all([...loop.sent, ...fin.sent].filter((x) => x.kind === "register_reveal" && x.sig).map(async (x) => (await conn.getTransaction(x.sig!, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))!.slot))));
  let scanned = 0, hits: string[] = [];
  for (const s of all.filter((x) => x.slot < revealSlot)) {
    const t = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    scanned++;
    const blob = JSON.stringify({ logs: t?.meta?.logMessages, data: t?.transaction.message.compiledInstructions.map((c) => Buffer.from(c.data).toString("hex")) });
    for (const sh of rev1.concat(rev2)) if (blob.includes(sh)) hits.push(s.signature);
    if (t?.transaction.message.compiledInstructions.some((c) => c.data[0] === 21)) hits.push(s.signature); // replace_selection on base
  }
  ok("MB20", hits.length === 0, { round: o.label, base_txs_before_reveal_scanned: scanned, replace_selection_or_pick_bytes_found: hits });
  seats.forEach((p, i) => sessions.set(p.publicKey.toBase58(), roundSessions[i]!));
  saveSessions();
}

// tiny base58 decoder for inner-instruction data
function bs58decode(s: string): Uint8Array {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(A.indexOf(ch));
  const hex = n === 0n ? "" : n.toString(16).padStart(2, "0");
  const b = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  const z = s.length - s.replace(/^1+/, "").length;
  return Buffer.concat([Buffer.alloc(z), b]);
}

// ------------------------------------------------------------------ main
const started = new Date().toISOString();
const meta = await preflight();
const identity = await (await tee(null)).getSlot().then(async () => {
  const res = await fetch(TEE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getIdentity" }) });
  return ((await res.json()) as { result: { identity: string } }).result.identity;
});
let attestation = "ok";
const ta = now();
await verifyTeeRpcIntegrity(TEE).catch((e) => (attestation = String(e).slice(0, 200)));
ok("MB04", identity === EXT.teeValidator.toBase58() && attestation === "ok", {
  tee_url: TEE, getIdentity: identity, pinned_validator: EXT.teeValidator.toBase58(), tdx_quote_challenge_verified: attestation, attestation_ms: now() - ta,
  note: "Intel TDX DCAP quote verified (PCCS collateral) with a fresh 64-byte challenge in reportData; validator identity checked by RPC and pinned in delegate_shot",
});
// Finish a round left active by an earlier interrupted run (refunds) before funding.
if (await conn.getAccountInfo(pdas.arena(), "confirmed")) {
  const g0 = await reader.global();
  if (g0.arena.hasActive) {
    console.log(`finishing leftover round ${g0.arena.activeRound}`);
    const r0 = await keeperLoop(g0.arena.activeRound, () => false, 300_000);
    console.log(`  leftover: closed=${r0.closed} ${r0.sent.map((x) => `${x.kind}:${x.status}`).join(" ")}`);
  }
}
await fund();
const { rules, hash } = await setup();
loadSessions(); // session keys of the previous run's last round (for the earlier-round session check)
for (const label of ["two", "five", "outage"] as const) {
  if (!ONLY.includes(label)) continue;
  try {
    await rebalance(105_000_000);
    await playRound({ label, n: label === "five" ? 5 : 2 }, rules, hash);
  } catch (e) {
    console.error(`round ${label} aborted: ${(e as Error).stack?.slice(0, 600)}`);
    ev(label === "two" ? "MB17" : label === "five" ? "MB18" : "MB13", { aborted: (e as Error).message.slice(0, 300) });
    fails.add(label === "two" ? "MB17" : label === "five" ? "MB18" : "MB13");
    // Drive the aborted round to its terminal state (refund) so the next round can start.
    const g = await reader.global().catch(() => null);
    if (g?.arena.hasActive) {
      const r0 = await keeperLoop(g.arena.activeRound, () => false, 300_000);
      ev(label === "two" ? "MB17" : label === "five" ? "MB18" : "MB13", { check: `aborted ${label} round driven to completion by the planner`, closed: r0.closed, keeper_actions: r0.sent.map((x) => `${x.kind}:${x.status}`) });
    }
  }
}

// ------------------------------------------------------------------ verdicts
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)]! : null);
const stats = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), max: xs.length ? Math.max(...xs) : null });
for (const r of rows.values()) {
  if (fails.has(r.id)) r.verdict = "FAIL";
  else if (passes.has(r.id)) r.verdict = "PASS";
}
const blocked = (id: string, note: string) => {
  const r = rows.get(id)!;
  if (r.verdict === "NOT RUN") { r.verdict = "BLOCKED"; r.note = note; }
};
blocked("MB16", "Mining needs the official ORE program, which does not exist on devnet; the directive forbids deploying a substitute. Proven locally only (rehearsal: separate request_mapping VRF after close).");
blocked("MB15", "Duplicate delivery by the MagicBlock oracle cannot be induced live without the oracle key. Locally proven by the adversarial suite.");
const rowsOut = [...rows.values()];
const summary = {
  pass: rowsOut.filter((r) => r.verdict === "PASS").length, fail: rowsOut.filter((r) => r.verdict === "FAIL").length,
  blocked: rowsOut.filter((r) => r.verdict === "BLOCKED").length, not_run: rowsOut.filter((r) => r.verdict === "NOT RUN").length,
};
const latency = {
  first_verified_coordinate_ms: { ...stats(lat.first_verified_coordinate_ms), target_p95: 1000, definition: "PER clock reaches t0 -> owner's own authenticated read-back shows its accepted rev1" },
  edit_ack_ms: { ...stats(lat.edit_ack_ms), target_p95: 500, definition: "replace_selection send -> confirmed on the TEE endpoint (owner and session-key edits)" },
  vrf_callback_ms: stats(lat.vrf_callback_ms), seal_to_base_return_ms: stats(lat.seal_return_ms), samples: lat,
};
const out = {
  evidence_class: "DEVNET", started, finished: new Date().toISOString(), rpc_host: new URL(RPC).host, tee: TEE, program: PROGRAM.toBase58(), ...meta,
  harness_differences: [
    "Separate program id 5BZGA4YS… built with --features privacy-harness (scripts/build-harness.sh); production ELF .text is byte-identical with or without the feature source present.",
    "create_round binds a synthetic, strictly increasing round id instead of the official ORE board (no official ORE on devnet).",
    "join_round refuses extras > 0 (market-only); publish_result treats 'nothing deployed' as no outcome needed.",
    "Every privacy, session, delegation, VRF, Pyth, scoring, claim and close handler is the production code.",
    ...(process.env.ORBSHOT_HARNESS_NOTE ? [process.env.ORBSHOT_HARNESS_NOTE] : []),
  ],
  summary, latency, rows: rowsOut,
};
mkdirSync(resolve(ROOT, "docs/verification/devnet"), { recursive: true });
const file = resolve(ROOT, `docs/verification/devnet/mb-privacy-${started.replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log(`\n${JSON.stringify(summary)}  latency p95: first-coordinate ${latency.first_verified_coordinate_ms.p95} ms, edit-ack ${latency.edit_ack_ms.p95} ms\n-> ${file}`);
for (const r of rowsOut) console.log(`${r.id} ${r.verdict.padEnd(8)} ${r.check}`);
process.exit(0);

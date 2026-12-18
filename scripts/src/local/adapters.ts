// Local combined adapters (ORB-QA-003 Track B). LAB-ONLY: the external
// services the production stack talks to, emulated against the local chain.
// Never part of a production image or code path; the production worker, API,
// gateway and browser connect to these exactly as to the real endpoints.
//
//   ORE crank      official ORE rounds on the local base layer (ore.ts)
//   VRF oracle     delivers pair / mapping callbacks as the scoped VRF identity
//   Pyth signer    :9480 POST /v1/price  real Pyth Pro prices, re-signed by the
//                  local trusted test signer (CONTROLLED AUTHENTICITY)
//   PER emulator   :7799 MagicBlock TEE auth + JSON-RPC subset over a second
//                  local runtime (NO TEE, NO PRIVACY EVIDENCE)
//   control        :7790 GET /status, POST /fault?name=&ms=  (fault injection)
//
//   tsx src/local/adapters.ts
//
// Everything this process does is appended to var/local/adapters.jsonl.

import { createHash, createPrivateKey, randomBytes, sign as edSign, verify as edVerify, createPublicKey } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import bs58 from "bs58";
import { Connection, type Keypair, PublicKey, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { CORE_PROGRAM_ID, CorePdas, decodeRound, decodeShot, dlp, EXT, LEN, permissionPda, TAG, vrfIdentity } from "@orbshot/sdk/v2";
import { BASE_RPC, ER_RPC, ROOT, VAR, loadKey, rpc, setAccount } from "./env.ts";
import { crankStep, type CrankState } from "./ore.ts";

const LOG = join(VAR, "adapters.jsonl");
const log = (o: Record<string, unknown>) => {
  const line = JSON.stringify({ t: new Date().toISOString(), ...o });
  appendFileSync(LOG, line + "\n");
  if (process.env.ADAPTERS_QUIET !== "1") console.log(line);
};
const base = new Connection(BASE_RPC, "confirmed");
const er = new Connection(ER_RPC, "confirmed");
const pdas = new CorePdas(CORE_PROGRAM_ID);
const VRF_ID = vrfIdentity(CORE_PROGRAM_ID);
const VRF_DELAY_MS = Number(process.env.LOCAL_VRF_DELAY_MS ?? 2000);
const RETURN_DELAY_MS = Number(process.env.LOCAL_RETURN_DELAY_MS ?? 1500);

// ---------------------------------------------------------------- faults
// Named faults with an expiry; each adapter checks its own.
const faults = new Map<string, number>();
const faulted = (n: string) => (faults.get(n) ?? 0) > Date.now();
const counters: Record<string, number> = {};
const count = (k: string) => (counters[k] = (counters[k] ?? 0) + 1);

// ---------------------------------------------------------------- ORE crank
const crank = loadKey("crank");
const oreState: CrankState = { paused: false, rounds: [], lastError: null };
async function oreLoop() {
  for (;;) {
    oreState.paused = faulted("ore_reset_delay");
    try {
      await crankStep(crank, oreState, (o) => log({ svc: "ore", ...o }));
      oreState.lastError = null;
    } catch (e) {
      oreState.lastError = (e as Error).message.slice(0, 300) + " | " + ((e as { logs?: string[]; transactionLogs?: string[] }).transactionLogs ?? (e as { logs?: string[] }).logs ?? []).slice(-6).join(" / ");
      log({ svc: "ore", step: "error", error: oreState.lastError });
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ---------------------------------------------------------------- clocks
// A local runtime's unix clock falls behind wall time when it cannot keep its
// slot pace (the PER runtime at 50 ms slots drifted 9 s in an hour), and the
// program judges t0/t_lock/t_end by that clock. Controlled input (labelled):
// both runtimes are moved forward to wall time when more than 1 s behind.
const clockStats = { corrections: 0, max_lag_s: 0, last: {} as Record<string, number> };
async function clockLoop() {
  for (;;) {
    for (const [name, url, c] of [["base", BASE_RPC, base], ["er", ER_RPC, er]] as const) {
      try {
        const a = await c.getAccountInfo(new PublicKey("SysvarC1ock11111111111111111111111111111111"), "processed");
        const unix = Number(Buffer.from(a!.data).readBigInt64LE(32));
        const lag = Date.now() / 1000 - unix;
        clockStats.last[name] = Math.round(lag * 1000) / 1000;
        clockStats.max_lag_s = Math.max(clockStats.max_lag_s, lag);
        if (lag > 1) {
          await rpc(url, "surfnet_timeTravel", [{ absoluteTimestamp: Date.now() }]);
          clockStats.corrections++;
          log({ svc: "clock", step: "corrected", runtime: name, lag_s: Math.round(lag * 1000) / 1000, controlled: "runtime clock moved forward to wall time" });
        }
      } catch (e) {
        log({ svc: "clock", step: "error", runtime: name, error: (e as Error).message.slice(0, 200) });
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---------------------------------------------------------------- VRF oracle
const vrfFirstSeen = new Map<string, number>();
const vrfDone = new Set<string>();
const vrfFeePayer = loadKey("observer");

async function sendAs(conn: Connection, feePayer: Keypair, ix: TransactionInstruction, unsignedSigner?: PublicKey) {
  const tx = new Transaction().add(ix);
  tx.feePayer = feePayer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.partialSign(feePayer);
  // Signature verification is off on the local base layer (labelled): the
  // scoped VRF identity's signature slot carries zeroes.
  if (unsignedSigner) tx.addSignature(unsignedSigner, Buffer.alloc(64));
  const sig = await conn.sendRawTransaction(tx.serialize({ requireAllSignatures: false, verifySignatures: false }), { skipPreflight: false });
  await conn.confirmTransaction(sig, "confirmed");
  return sig;
}

function vrfIx(tag: number, round: PublicKey, third: PublicKey, randomness: Buffer) {
  return new TransactionInstruction({
    programId: CORE_PROGRAM_ID,
    keys: [{ pubkey: VRF_ID, isSigner: true, isWritable: false }, { pubkey: round, isSigner: false, isWritable: true }, { pubkey: third, isSigner: false, isWritable: false }],
    data: Buffer.concat([Buffer.of(tag), randomness]),
  });
}

async function vrfLoop() {
  for (;;) {
    try {
      const accs = await base.getProgramAccounts(CORE_PROGRAM_ID, { commitment: "confirmed", filters: [{ dataSize: LEN.Round }] });
      for (const { pubkey, account } of accs) {
        const r = decodeRound(account.data);
        const jobs: [string, () => TransactionInstruction][] = [];
        const rand = (purpose: string) => createHash("sha256").update(`local-vrf|${purpose}|${r.roundId}|${r.createdSlot}`).digest();
        if (r.has("PAIR_REQUESTED") && !r.has("PAIR_SELECTED")) jobs.push([`pair:${r.roundId}`, () => vrfIx(TAG.consume_pair, pubkey, pdas.rules(r.rulesHash), rand("pair"))]);
        if (r.has("MAP_REQUESTED") && !r.has("MAPPED")) jobs.push([`map:${r.roundId}`, () => vrfIx(TAG.consume_mapping, pubkey, pdas.config(), rand("mapping"))]);
        for (const [k, build] of jobs) {
          if (vrfDone.has(k)) continue;
          if (!vrfFirstSeen.has(k)) vrfFirstSeen.set(k, Date.now());
          if (Date.now() - vrfFirstSeen.get(k)! < VRF_DELAY_MS || faulted("vrf_stall")) continue;
          try {
            const sig = await sendAs(base, vrfFeePayer, build(), VRF_ID);
            vrfDone.add(k);
            count("vrf_delivered");
            log({ svc: "vrf", step: "callback", job: k, latency_ms: Date.now() - vrfFirstSeen.get(k)!, sig, controlled: "randomness = sha256(local-vrf|purpose|round|created_slot)" });
          } catch (e) {
            log({ svc: "vrf", step: "callback_failed", job: k, error: (e as Error).message.slice(0, 300) });
          }
        }
      }
    } catch (e) {
      log({ svc: "vrf", step: "error", error: (e as Error).message.slice(0, 300) });
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ---------------------------------------------------------------- Pyth signer
const pythSigner = loadKey("pyth-signer");
const pythKeyObj = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(pythSigner.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
function envFile(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    for (const l of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l);
      if (m && m[1] === name) return m[2]!.replace(/^['"]|['"]$/g, "");
    }
  } catch {
    /* no .env */
  }
  return undefined;
}
const PYTH_UPSTREAM = process.env.PYTH_UPSTREAM_URL ?? "https://pyth-lazer.dourolabs.app/v1/price";

/** Replace signature and signer of a Solana-format Pyth message; the payload (real prices) is unchanged. */
export function resign(message: Uint8Array) {
  const m = Buffer.from(message);
  const size = m.readUInt16LE(100);
  const payload = m.subarray(102, 102 + size);
  const sig = edSign(null, payload, pythKeyObj);
  sig.copy(m, 4);
  pythSigner.publicKey.toBuffer().copy(m, 68);
  return m;
}

async function pythPrice(body: string, res: ServerResponse) {
  if (faulted("pyth_unavailable")) {
    count("pyth_fault");
    return send(res, 503, { error: "fault: pyth_unavailable" });
  }
  const key = envFile("PYTH_API_KEY");
  if (!key) return send(res, 401, { error: "PYTH_API_KEY not configured for the local signer" });
  const up = await fetch(PYTH_UPSTREAM, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body }).catch((e) => e as Error);
  if (up instanceof Error) return send(res, 502, { error: `upstream: ${up.message}` });
  if (!up.ok) return send(res, up.status, { error: `upstream HTTP ${up.status}` });
  const j = (await up.json()) as { solana?: { data: string; encoding?: string }; parsed?: unknown };
  if (!j.solana) return send(res, 502, { error: "upstream without solana payload" });
  const re = resign(Buffer.from(j.solana.data, "base64"));
  j.solana.data = re.toString("base64");
  count("pyth_resigned");
  log({ svc: "pyth", step: "resigned", req: JSON.parse(body).timestamp, controlled: "real Pyth Pro payload, signature replaced by the local trusted test signer" });
  send(res, 200, j);
}

// ---------------------------------------------------------------- PER emulator
const challenges = new Map<string, { pubkey: string; at: number }>();
const tokens = new Map<string, { pubkey: string; exp: number }>();
const cloned = new Set<string>();
const funded = new Set<string>();
const keeperPub = loadKey("keeper").publicKey;

async function ensureFunded(k: PublicKey) {
  const s = k.toBase58();
  if (funded.has(s)) return;
  const a = await er.getAccountInfo(k, "confirmed");
  if (!a || a.lamports < 1e9) await setAccount(ER_RPC, k, { lamports: 10e9, data: new Uint8Array(), owner: EXT.system });
  funded.add(s);
}

/** Lazily clone a delegated record into the PER (the ER validator's account cloning). */
async function ensureCloned(shot: PublicKey): Promise<boolean> {
  const s = shot.toBase58();
  if (cloned.has(s)) return true;
  const b = await base.getAccountInfo(shot, "confirmed");
  if (!b || !b.owner.equals(EXT.dlp)) return false;
  await setAccount(ER_RPC, shot, { lamports: b.lamports, data: b.data, owner: CORE_PROGRAM_ID });
  cloned.add(s);
  log({ svc: "per", step: "cloned", shot: s });
  return true;
}

function isShot(d: Uint8Array) {
  return d.length === LEN.Shot && d[0] === 7;
}

const pendingSigs = new Map<string, { kind: "init_permission" | "seal_and_return_shot"; shot: PublicKey }>();

async function perSend(params: unknown[]) {
  if (faulted("per_unavailable")) throw Object.assign(new Error("fault: per_unavailable"), { code: -32000 });
  const raw = String(params[0]);
  const enc = (params[1] as { encoding?: string } | undefined)?.encoding ?? "base58";
  const bytes = enc === "base64" ? Buffer.from(raw, "base64") : Buffer.from(bs58.decode(raw));
  const tx = VersionedTransaction.deserialize(bytes);
  const keys = tx.message.getAccountKeys().staticAccountKeys;
  const post: { kind: "init_permission" | "seal_and_return_shot"; shot: PublicKey }[] = [];
  for (const ix of tx.message.compiledInstructions) {
    const program = keys[ix.programIdIndex]!;
    if (program.equals(new PublicKey("ComputeBudget111111111111111111111111111111"))) continue;
    if (!program.equals(CORE_PROGRAM_ID)) throw Object.assign(new Error(`program ${program.toBase58()} not allowed on the PER`), { code: -32602 });
    const tag = ix.data[0];
    const shot = keys[ix.accountKeyIndexes[1]!]!;
    if (![TAG.init_permission, TAG.replace_selection, TAG.revoke_session, TAG.seal_and_return_shot].includes(tag as never)) throw Object.assign(new Error(`instruction ${tag} not accepted on the PER`), { code: -32602 });
    if (!(await ensureCloned(shot)) && !cloned.has(shot.toBase58())) throw Object.assign(new Error("account not delegated"), { code: -32002 });
    if (tag === TAG.init_permission) post.push({ kind: "init_permission", shot });
    if (tag === TAG.seal_and_return_shot) post.push({ kind: "seal_and_return_shot", shot });
  }
  await ensureFunded(keys[0]!);
  let sig: string;
  try {
    sig = (await rpc(ER_RPC, "sendTransaction", [Buffer.from(bytes).toString("base64"), { encoding: "base64", skipPreflight: true }])) as string;
  } catch (e) {
    count("per_send_rejected");
    const own = bs58.encode(tx.signatures[0]!);
    const prior = (await er.getSignatureStatuses([own], { searchTransactionHistory: true }).catch(() => null))?.value[0] ?? null;
    log({ svc: "per", step: "send_rejected", payer: keys[0]!.toBase58(), sig: own, tags: tx.message.compiledInstructions.map((i) => i.data[0]), prior: prior ? { slot: prior.slot, err: prior.err, status: prior.confirmationStatus } : null, error: (e as Error).message.slice(0, 300) });
    // surfpool executes a skip-preflight transaction and reports its program
    // error as "already processed"; the MagicBlock endpoint returns the
    // signature and the error in its status. Do the same.
    if (prior) return own;
    throw e;
  }
  for (const p of post) pendingSigs.set(sig, p);
  count("per_tx");
  return sig;
}

/** Effects the MagicBlock validator applies outside the program: the ACL account and the undelegation. */
async function perEffects() {
  for (;;) {
    for (const [sig, p] of [...pendingSigs]) {
      const st = (await er.getSignatureStatuses([sig])).value[0];
      if (!st) continue;
      pendingSigs.delete(sig);
      if (st.err) {
        log({ svc: "per", step: `${p.kind}_failed`, sig, err: JSON.stringify(st.err) });
        continue;
      }
      try {
        if (p.kind === "init_permission") await applyPermission(p.shot, sig);
        else setTimeout(() => applyReturn(p.shot, sig).catch((e) => log({ svc: "per", step: "return_failed", shot: p.shot.toBase58(), error: (e as Error).message })), faulted("per_return_delay") ? 30_000 : RETURN_DELAY_MS);
      } catch (e) {
        log({ svc: "per", step: "effect_failed", sig, error: (e as Error).message.slice(0, 300) });
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function applyPermission(shot: PublicKey, sig: string) {
  const perm = permissionPda(shot);
  if ((await er.getAccountInfo(perm, "confirmed"))?.owner.equals(EXT.acl)) return;
  const a = (await er.getAccountInfo(shot, "confirmed"))!;
  // The record pays the permission's Magic rent: (101 + 60) * 32 lamports (devnet evidence).
  await setAccount(ER_RPC, shot, { lamports: a.lamports - (101 + 60) * 32, data: a.data, owner: a.owner });
  const d = Buffer.alloc(72);
  shot.toBuffer().copy(d, 2);
  d[34] = 1;
  await setAccount(ER_RPC, perm, { lamports: 1_000_000, data: d, owner: EXT.acl });
  count("per_permission");
  log({ svc: "per", step: "permission_created", shot: shot.toBase58(), sig, controlled: "ACL effect applied by the emulator" });
}

async function applyReturn(shot: PublicKey, sig: string) {
  const a = await er.getAccountInfo(shot, "confirmed");
  if (!a) return;
  // Base effect of commit + undelegate: the record's PER state returns to the
  // program; the delegation program's record and metadata close to their payer.
  const rec = dlp.record(shot), meta = dlp.metadata(shot);
  const [ra, ma] = await base.getMultipleAccountsInfo([rec, meta], "confirmed");
  const refundTo = ma && ma.data.length >= 32 ? new PublicKey(ma.data.subarray(ma.data.length - 32)) : keeperPub;
  const refund = (ra?.lamports ?? 0) + (ma?.lamports ?? 0);
  await setAccount(BASE_RPC, shot, { lamports: a.lamports, data: a.data, owner: CORE_PROGRAM_ID });
  if (ra) await setAccount(BASE_RPC, rec, { lamports: 0, data: new Uint8Array(), owner: EXT.system });
  if (ma) await setAccount(BASE_RPC, meta, { lamports: 0, data: new Uint8Array(), owner: EXT.system });
  if (refund) {
    const t = await base.getAccountInfo(refundTo, "confirmed");
    await setAccount(BASE_RPC, refundTo, { lamports: (t?.lamports ?? 0) + refund, data: t?.data ?? new Uint8Array(), owner: t?.owner ?? EXT.system, executable: t?.executable });
  }
  await setAccount(ER_RPC, shot, { lamports: 0, data: new Uint8Array(), owner: EXT.system });
  cloned.delete(shot.toBase58());
  count("per_return");
  log({ svc: "per", step: "returned", shot: shot.toBase58(), sig, refund_lamports: refund, refund_to: refundTo.toBase58(), controlled: "undelegation base effect applied by the emulator" });
}

/** Permission-gated account read: a private record is visible only to its owning wallet's token. */
async function gatedAccount(key: PublicKey, token: { pubkey: string } | undefined, cfg: unknown) {
  await ensureCloned(key).catch(() => false);
  const v = ((await rpc(ER_RPC, "getAccountInfo", [key.toBase58(), cfg ?? { encoding: "base64", commitment: "confirmed" }])) as { context: unknown; value: { data: [string, string]; owner: string } | null });
  if (v.value && v.value.owner === CORE_PROGRAM_ID.toBase58()) {
    const d = Buffer.from(v.value.data[0], "base64");
    if (isShot(d)) {
      const s = decodeShot(d);
      const perm = await er.getAccountInfo(permissionPda(key), "confirmed");
      const member = token && s.wallet.toBase58() === token.pubkey;
      if (perm && !member) {
        count("per_read_denied");
        return { context: v.context, value: null };
      }
    }
  }
  return v;
}

async function perRpc(method: string, params: unknown[], token: { pubkey: string } | undefined) {
  if (faulted("per_unavailable")) throw Object.assign(new Error("fault: per_unavailable"), { code: -32000 });
  switch (method) {
    case "sendTransaction":
      return perSend(params);
    case "getAccountInfo":
      return gatedAccount(new PublicKey(String(params[0])), token, params[1]);
    case "getMultipleAccounts": {
      const keys = (params[0] as string[]).map((k) => new PublicKey(k));
      const out = await Promise.all(keys.map((k) => gatedAccount(k, token, params[1])));
      return { context: out[0]?.context ?? { slot: 0 }, value: out.map((o) => o.value) };
    }
    case "getLatestBlockhash": case "getBlockHeight": case "getSlot": case "getBlockTime": case "getSignatureStatuses":
    case "getVersion": case "getGenesisHash": case "getHealth": case "getEpochInfo": case "getTransaction": case "getFeeForMessage": case "isBlockhashValid":
      return rpc(ER_RPC, method, params);
    default:
      throw Object.assign(new Error(`method ${method} not available on the PER emulator`), { code: -32601 });
  }
}

// ---------------------------------------------------------------- HTTP
// Browser exposure: only the PER emulator is called by the web app (from
// the local app origin); the Pyth signer (which spends the developer's Pyth
// key) and the control endpoint are server-to-server only. No wildcard CORS,
// loopback Host only (DNS rebinding), and a browser Origin is refused unless
// it is a local app origin on the PER emulator.
const APP_ORIGINS = new Set((process.env.LOCAL_WEB_ORIGINS ?? "http://127.0.0.1:5180,http://localhost:5180").split(",").map((x) => x.trim()));
function admit(req: IncomingMessage, res: ServerResponse, browser: boolean): boolean {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (host !== "127.0.0.1" && host !== "localhost") {
    send(res, 403, { error: "loopback host only" });
    return false;
  }
  const origin = req.headers.origin;
  if (origin && !(browser && APP_ORIGINS.has(origin))) {
    send(res, 403, { error: "origin not allowed" });
    return false;
  }
  if (origin) res.setHeader("access-control-allow-origin", origin), res.setHeader("vary", "origin"), res.setHeader("access-control-allow-headers", "content-type, solana-client"), res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  return true;
}
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const perServer = createServer(async (req, res) => {
  if (!admit(req, res, true)) return;
  const u = new URL(req.url ?? "/", "http://per");
  if (req.method === "OPTIONS") return send(res, 204, {});
  try {
    if (u.pathname === "/auth/challenge") {
      const pubkey = new PublicKey(u.searchParams.get("pubkey") ?? "").toBase58();
      const challenge = `orbshot-local-per:${randomBytes(16).toString("hex")}:${Date.now()}`;
      challenges.set(challenge, { pubkey, at: Date.now() });
      return send(res, 200, { challenge });
    }
    if (u.pathname === "/auth/login" && req.method === "POST") {
      const b = JSON.parse(await readBody(req)) as { pubkey: string; challenge: string; signature: string };
      const c = challenges.get(b.challenge);
      challenges.delete(b.challenge);
      if (!c || c.pubkey !== b.pubkey || Date.now() - c.at > 60_000) return send(res, 401, { error: "invalid challenge" });
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), new PublicKey(b.pubkey).toBuffer()]);
      if (!edVerify(null, Buffer.from(b.challenge, "utf8"), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(bs58.decode(b.signature)))) return send(res, 401, { error: "bad signature" });
      const token = randomBytes(24).toString("hex");
      const exp = Date.now() + 30 * 60_000;
      tokens.set(token, { pubkey: b.pubkey, exp });
      count("per_login");
      return send(res, 200, { token, expiresAt: exp });
    }
    if (req.method === "POST") {
      const t = tokens.get(u.searchParams.get("token") ?? "");
      if (!t || t.exp < Date.now()) return send(res, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "missing or expired token" } });
      const body = JSON.parse(await readBody(req));
      const one = async (m: { id: unknown; method: string; params?: unknown[] }) => {
        try {
          return { jsonrpc: "2.0", id: m.id, result: await perRpc(m.method, m.params ?? [], t) };
        } catch (e) {
          return { jsonrpc: "2.0", id: m.id, error: { code: (e as { code?: number }).code ?? -32000, message: (e as Error).message } };
        }
      };
      return send(res, 200, Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: (e as Error).message });
  }
});

const pythServer = createServer(async (req, res) => {
  if (!admit(req, res, false)) return;
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "application/json only" });
  const u = new URL(req.url ?? "/", "http://pyth");
  if (u.pathname === "/v1/price" && req.method === "POST") return pythPrice(await readBody(req), res).catch((e) => send(res, 500, { error: (e as Error).message }));
  send(res, 404, { error: "not found" });
});

const controlServer = createServer(async (req, res) => {
  if (!admit(req, res, false)) return;
  const u = new URL(req.url ?? "/", "http://ctl");
  if (u.pathname === "/status") return send(res, 200, { clock: clockStats, counters, faults: Object.fromEntries([...faults].filter(([, t]) => t > Date.now())), ore: { paused: oreState.paused, last_error: oreState.lastError, rounds: oreState.rounds.slice(-20) }, cloned: cloned.size, pending: pendingSigs.size });
  if (u.pathname === "/ore/rounds") return send(res, 200, oreState.rounds);
  if (u.pathname === "/fault" && req.method === "POST") {
    const name = u.searchParams.get("name") ?? "";
    const ms = Math.max(0, Math.min(600_000, Number(u.searchParams.get("ms") ?? 0)));
    if (!["vrf_stall", "pyth_unavailable", "per_unavailable", "per_return_delay", "ore_reset_delay"].includes(name)) return send(res, 400, { error: "unknown fault" });
    faults.set(name, Date.now() + ms);
    log({ svc: "control", step: "fault", name, ms });
    return send(res, 200, { name, until: faults.get(name) });
  }
  send(res, 404, { error: "not found" });
});

perServer.listen(7799, "127.0.0.1");
pythServer.listen(9480, "127.0.0.1");
controlServer.listen(7790, "127.0.0.1");
log({ svc: "adapters", step: "listening", per: 7799, pyth: 9480, control: 7790, vrf_identity: VRF_ID.toBase58() });
void clockLoop();
void oreLoop();
void vrfLoop();
void perEffects();

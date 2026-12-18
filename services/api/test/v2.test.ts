// /v2 API (ORB-ENG-004 §7.1) against real Postgres and a fake chain built
// from parity-pinned account encodings: queue → offer → quote → join
// template, idempotency, owner-only access, replay barrier, permissionless
// recovery templates and the durable event stream.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import type { FastifyInstance } from "fastify";
import { CoreReader, CORE_PROGRAM_ID, decodeRules, EXT, GRANT_LEN, hex, launchProfile, TAG, verifyQuote, type Quote } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world } from "@orbshot/sdk/v2/testkit";
import { buildApp } from "../src/app.ts";
import { issueToken } from "../src/auth.ts";
import type { Db } from "../src/db.ts";
import { acquireLease, openSigning, publishResults, reconcileRoster } from "../../worker/src/v2/arena.ts";
import { config, hasDb, testDb } from "./helpers.ts";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

// Contract check: every /v2 response these tests receive must match openapi-v2.json.
const contracts = new URL("../../../packages/contracts/", import.meta.url);
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
for (const f of ["v2.schema.json", "ws-v2.schema.json"]) ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${f}`, contracts), "utf8")));
const openapi = JSON.parse(readFileSync(new URL("openapi-v2.json", contracts), "utf8").replaceAll("./schemas/", "https://orbshot.dev/schemas/"));
const checked = new Set<string>();
function conforms(method: string, url: string, status: number, body: unknown) {
  const path = url.split("?")[0]!;
  const entry = Object.entries<any>(openapi.paths).find(([p]) => new RegExp(`^${p.replace(/\{\w+\}/g, "[^/]+")}$`).test(path));
  assert.ok(entry, `undocumented route ${method} ${path}`);
  const op = entry![1][method.toLowerCase()];
  assert.ok(op, `undocumented method ${method} ${entry![0]}`);
  const res = op.responses[String(status)];
  assert.ok(res, `${method} ${entry![0]} returned undocumented status ${status}: ${JSON.stringify(body)}`);
  const validate = ajv.compile(res.content["application/json"].schema);
  assert.ok(validate(body), `${method} ${entry![0]} ${status} violates contract: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(body).slice(0, 600)}`);
  checked.add(`${method} ${entry![0]} ${status}`);
}

const SECRET = Buffer.alloc(32, 7);
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const key = { cluster: GENESIS, programId: CORE_PROGRAM_ID.toBase58() };
const issuer = Keypair.generate();
const players = Array.from({ length: 4 }, () => Keypair.generate());
const tok = (k: Keypair) => `Bearer ${issueToken(SECRET, k.publicKey.toBase58()).access_token}`;
const rules = launchProfile();
const NOW = 1_800_000_000n;

let db: Db;
let app: FastifyInstance;
const W = world({ rules, admissionSigner: issuer.publicKey, nextRoundId: 7n, board: { roundId: 509207n, endSlot: 5_000n }, clock: { slot: 1_000n, unix: NOW }, arena: { hasActive: true, activeRound: 7n, bindingHighWater: 509207n } });
for (const p of players) W.allow(p.publicKey); // private-beta allowlist (on-chain Allow accounts)
const round7 = W.pdas.round(7n);
const putRound = (o: Partial<Parameters<typeof encodeRound>[0]> = {}) =>
  W.f.set(round7, encodeRound({ status: "OPEN", roundId: 7n, officialRound: 509207n, rulesHash: W.hash, offerDeadline: NOW + 15n, rentPayer: players[0]!.publicKey, ...o }));

async function call(method: string, url: string, who?: Keypair, body?: unknown, idem?: string) {
  const headers: Record<string, string> = {};
  if (who) headers.authorization = tok(who);
  if (idem) headers["idempotency-key"] = idem;
  const r = await app.inject({ method: method as any, url, payload: body as any, headers });
  const out = { status: r.statusCode, body: r.json() as any };
  conforms(method, url, out.status, out.body);
  return out;
}

before(async () => {
  if (!hasDb) return;
  db = await testDb();
  putRound();
  ({ app } = await buildApp(db, { network: "devnet" } as any, config({
    auth: { secret: SECRET, domain: "api.test", uri: "https://api.test", chainId: "solana:devnet" },
    v2: {
      key, reader: new CoreReader(W.f), grantIssuer: issuer, authSecret: SECRET, genesisHash: GENESIS, network: "devnet",
      blockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }),
      txStatus: async () => ({ status: "unknown", slot: null, err: null }),
    },
  })));
});
after(async () => {
  if (hasDb) console.log(`contract-checked ${checked.size} (route, status) pairs`);
  await app?.close();
  await db?.end();
});

test("v2: config and arena read straight from chain", { skip: !hasDb }, async () => {
  const c = await call("GET", "/v2/config");
  assert.equal(c.status, 200);
  assert.equal(c.body.data.program_id, CORE_PROGRAM_ID.toBase58());
  assert.equal(c.body.data.rules_hash, hex(W.hash));
  assert.equal(c.body.data.rules.entryLamports, "100000000");
  const a = await call("GET", "/v2/arena");
  assert.equal(a.body.data.active_round.round_id, "7");
  assert.equal(a.body.data.ore.remaining_slots, "4000");
  assert.equal(a.body.data.replay_allowed, false);
  assert.equal(a.body.meta.commitment, "confirmed");
});

test("v2: queue, offer, quote, join template; idempotency and ownership", { skip: !hasDb }, async () => {
  assert.equal((await call("POST", "/v2/queue", undefined, {}, "q")).status, 401, "personal operations need auth");
  assert.equal((await call("POST", "/v2/queue", players[0], {})).status, 400, "Idempotency-Key required");
  for (const [i, p] of players.entries()) {
    const r = await call("POST", "/v2/queue", p, { extras: i % 4 }, `join-${i}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.rank, i + 1);
  }
  // Not on the on-chain allowlist (never listed, or removed): refused, nothing queued.
  const unlisted = await call("POST", "/v2/queue", Keypair.generate(), { extras: 0 }, "join-x");
  assert.equal(unlisted.status, 403);
  assert.match(unlisted.body.error.message, /allowlist/);
  const removed = Keypair.generate();
  W.allow(removed.publicKey, false);
  assert.equal((await call("POST", "/v2/queue", removed, { extras: 0 }, "join-y")).status, 403, "allowed=0 entry is not a listing");
  const again = await call("POST", "/v2/queue", players[0], { extras: 0 }, "join-0");
  assert.equal(again.body.data.ticket_id, (await call("GET", "/v2/queue/me", players[0])).body.data.ticket_id);
  const clash = await call("POST", "/v2/queue", players[0], { extras: 3 }, "join-0");
  assert.equal(clash.status, 422);
  assert.equal(clash.body.error.code, "IDEMPOTENCY_MISMATCH");

  const epoch = (await acquireLease(db, key, "worker", 60_000))!;
  await openSigning(db, key, epoch, { roundId: 7n, officialRound: 509207n, rulesHash: hex(W.hash), deployBeforeSlot: 4_992n, seats: 20 });
  const me = (await call("GET", "/v2/queue/me", players[1])).body.data;
  assert.equal(me.state, "offered");
  const offer = me.offer;

  // Someone else's offer is not quotable.
  const stolen = await call("POST", "/v2/rounds/7/quote", players[2], { offer_id: offer.offer_id, extras: 0, rules_hash: hex(W.hash) }, "x");
  assert.equal(stolen.status, 403);
  assert.ok(stolen.body.error.recovery, "errors carry a recovery action");
  const wrongRules = await call("POST", "/v2/rounds/7/quote", players[1], { offer_id: offer.offer_id, extras: 2, rules_hash: "00".repeat(32) }, "w");
  assert.equal(wrongRules.body.error.code, "QUOTE_CHANGED");

  const session = Keypair.generate().publicKey.toBase58();
  const qr = await call("POST", "/v2/rounds/7/quote", players[1], { offer_id: offer.offer_id, extras: 2, rules_hash: hex(W.hash), session_signer: session }, "quote-1");
  assert.equal(qr.status, 200, JSON.stringify(qr.body));
  const q = qr.body.data.quote as Quote;
  assert.ok(verifyQuote(q));
  assert.equal(q.seat, offer.seat);
  assert.equal(q.official_round_id, "509207");
  assert.equal(q.mining_cap_lamports, "20000000");
  assert.equal(q.unit_lamports, "5000000");
  assert.equal(q.session_signer, session);
  assert.ok(BigInt(q.max_wallet_debit_lamports) > BigInt(q.subtotal_lamports));
  assert.ok(qr.body.data.disclosures.length >= 3);
  const same = await call("POST", "/v2/rounds/7/quote", players[1], { offer_id: offer.offer_id, extras: 2, rules_hash: hex(W.hash), session_signer: session }, "quote-1");
  assert.equal(same.body.data.quote.quote_hash, q.quote_hash, "idempotent repeat returns the same quote");

  const jr = await call("POST", "/v2/tx/join", players[1], { quote_hash: q.quote_hash }, "tx-join-1");
  assert.equal(jr.status, 200, JSON.stringify(jr.body));
  const tx = Transaction.from(Buffer.from(jr.body.data.transaction, "base64"));
  assert.equal(tx.feePayer!.toBase58(), players[1]!.publicKey.toBase58());
  assert.deepEqual(jr.body.data.required_signers, [players[1]!.publicKey.toBase58()], "only the wallet signs");
  assert.equal(tx.instructions.length, 2);
  const [ed, join] = tx.instructions;
  assert.ok(ed!.programId.equals(EXT.ed25519));
  // The precompile carries a valid issuer signature over the 219-byte grant.
  const d = ed!.data;
  const grant = d.subarray(112, 112 + GRANT_LEN);
  assert.ok(nacl.sign.detached.verify(grant, d.subarray(48, 112), issuer.publicKey.toBytes()));
  assert.ok(Buffer.from(d.subarray(16, 48)).equals(issuer.publicKey.toBuffer()));
  assert.ok(join!.programId.equals(CORE_PROGRAM_ID));
  assert.equal(join!.data[0], TAG.join_round);
  assert.equal(join!.data[1], q.seat);
  assert.equal(join!.data[2], 2);
  assert.equal(new DataView(join!.data.buffer, join!.data.byteOffset).getBigUint64(19, true).toString(), q.grant_max_debit_lamports, "grant max_debit is the quoted bound");
  assert.equal(new PublicKey(join!.data.subarray(27, 59)).toBase58(), session);

  // Another wallet cannot use this quote.
  assert.equal((await call("POST", "/v2/tx/join", players[2], { quote_hash: q.quote_hash }, "t")).body.error.code, "QUOTE_CHANGED");
});

test("v2: replay waits for the finalized result; participants only", { skip: !hasDb }, async () => {
  const pending = await call("POST", "/v2/arena/replay", players[0], {}, "r1");
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error.code, "SETTLEMENT_PENDING");
  const epoch = (await acquireLease(db, key, "worker", 60_000))!;
  await reconcileRoster(db, key, 7n, players.slice(0, 3).map((p) => p.publicKey.toBase58()));
  await publishResults(db, key, epoch, 7n, { kind: "FINALIZED" }, true);
  const ok = await call("POST", "/v2/arena/replay", players[0], { extras: 1 }, "r2");
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.replay, true);
  const outsider = await call("POST", "/v2/arena/replay", Keypair.generate(), {}, "r3");
  assert.equal(outsider.status, 403);
});

test("v2: permissionless recovery templates; resolved seats move nothing", { skip: !hasDb }, async () => {
  const [a, b] = players;
  const roster = [a!.publicKey, b!.publicKey, players[2]!.publicKey];
  putRound({ status: "CANCELLED", roster, masks: { funded: 0b111, market: 0b010, release: 0b111, resolved: 0b111, no_deploy: 0b111 } });
  roster.forEach((w, seat) => W.f.set(W.pdas.entry(round7, w), encodeEntry({ seat, wallet: w, round: round7 })));

  const claim = await call("POST", "/v2/tx/claim", b, { round_id: "7", wallet: a!.publicKey.toBase58() }, "c1");
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.data.action, "claim_for");
  assert.equal(claim.body.data.recipient, a!.publicKey.toBase58(), "recipient is the recorded wallet, never the caller");
  const tx = Transaction.from(Buffer.from(claim.body.data.transaction, "base64"));
  assert.equal(tx.instructions[0]!.data[0], TAG.claim_for);
  assert.ok(tx.instructions[0]!.keys[3]!.pubkey.equals(a!.publicKey));

  const done = await call("POST", "/v2/tx/claim", b, { round_id: "7" }, "c2");
  assert.equal(done.body.data.already_resolved, true, "seat 1 market already paid");

  const r = await call("GET", "/v2/rounds/7/result");
  assert.equal(r.body.data.kind, "CANCELLED");
  assert.deepEqual(r.body.data.outstanding_seats, [0, 2]);
  const me = await call("GET", "/v2/rounds/7/me", a);
  assert.deepEqual(me.body.data.recovery_actions, ["claim_for"]);
  assert.equal((await call("GET", "/v2/rounds/7/me", Keypair.generate())).status, 404);
  assert.equal((await call("GET", `/v2/wallets/${b!.publicKey.toBase58()}/entries`, a)).status, 403, "wallet history is owner-only");
});

test("v2: picks are withheld before reveal", { skip: !hasDb }, async () => {
  const w = players[0]!.publicKey;
  putRound({ status: "SCHEDULED", flags: ["READY", "PAIR_SELECTED"], roster: [w], masks: { funded: 1 }, assets: [1, 2] });
  W.f.set(W.pdas.entry(round7, w), encodeEntry({ seat: 0, wallet: w, round: round7, market: [10, 20] }));
  const e = await call("GET", "/v2/rounds/7/entries");
  assert.equal(e.body.data[0].market, null);
  const m = await call("GET", "/v2/rounds/7/mining");
  assert.equal(m.body.data.map, null);
  assert.equal(m.body.data.positions, null);
});

test("v2: a round closed by the rent sweep is served from its archived accounts", { skip: !hasDb }, async () => {
  const [a, b] = players;
  const roster = [a!.publicKey, b!.publicKey];
  putRound({ status: "FINALIZED", flags: ["READY", "PAIR_SELECTED", "OUTCOME", "COMPLETED"], roster, assets: [1, 2], masks: { funded: 0b11, market: 0b11, release: 0b11, resolved: 0b11, no_deploy: 0b11 } });
  roster.forEach((w, seat) => W.f.set(W.pdas.entry(round7, w), encodeEntry({ seat, wallet: w, round: round7, market: [10, 20], marketPaid: 100_000_000n })));
  const live = await call("GET", "/v2/rounds/7");
  const liveResult = await call("GET", "/v2/rounds/7/result");
  const liveEntries = await call("GET", "/v2/rounds/7/entries");
  assert.equal(live.body.meta.source, "chain");
  // The worker archives the raw accounts, then the sweep closes them.
  const archive = await new CoreReader(W.f).archive(7n);
  await db.query(`insert into round_archive (cluster, program_id, round_id, archive, slot) values ($1,$2,7,$3,$4) on conflict do nothing`, [key.cluster, key.programId, JSON.stringify(archive), archive!.slot]);
  const saved = W.f.map.get(round7.toBase58());
  W.f.map.delete(round7.toBase58());
  try {
    const gone = await call("GET", "/v2/rounds/7");
    assert.equal(gone.status, 200);
    assert.equal(gone.body.meta.source, "archive");
    assert.deepEqual(gone.body.data, live.body.data, "same public view after closure");
    assert.equal(gone.body.meta.commitment, "confirmed", "the archive's own commitment, never upgraded");
    await db.query(`update round_archive set commitment='finalized' where round_id=7`);
    assert.equal((await call("GET", "/v2/rounds/7")).body.meta.commitment, "finalized");
    assert.deepEqual((await call("GET", "/v2/rounds/7/result")).body.data, liveResult.body.data);
    const me = await call("GET", "/v2/rounds/7/me", a);
    assert.deepEqual(me.body.data.recovery_actions, [], "nothing is planned from an archive");
    assert.equal((await call("GET", "/v2/rounds/8")).status, 404, "never archived: still not found");
  } finally {
    W.f.map.set(round7.toBase58(), saved!);
  }
  // Mid-sweep (Track B replay): the round account is still open but the entry
  // accounts are already closed. The archive is served, never the partial chain view.
  const entryKeys = roster.map((w) => W.pdas.entry(round7, w).toBase58());
  const savedEntries = entryKeys.map((k) => W.f.map.get(k));
  entryKeys.forEach((k) => W.f.map.delete(k));
  try {
    const mid = await call("GET", "/v2/rounds/7/entries");
    assert.equal(mid.body.data.length, 2, "entries come from the archive while the sweep runs");
    assert.deepEqual(mid.body.data, liveEntries.body.data);
    assert.equal((await call("GET", "/v2/rounds/7")).body.meta.source, "archive");
  } finally {
    entryKeys.forEach((k, i) => W.f.map.set(k, savedEntries[i]!));
  }
});

test("v2: durable events resume by sequence; private topics are owner-only", { skip: !hasDb }, async () => {
  const pub = await call("GET", "/v2/events?topic=arena&after=0");
  assert.ok(pub.body.data.length >= 2);
  const types = pub.body.data.map((e: any) => e.type);
  assert.ok(types.indexOf("arena.results") < types.indexOf("replay.available"));
  for (const e of pub.body.data) {
    for (const f of ["schema_version", "event_id", "topic", "sequence", "round_id", "server_time_ms", "stage", "commitment", "payload"]) assert.ok(f in e, f);
  }
  const last = pub.body.data.at(-1).sequence;
  assert.equal((await call("GET", `/v2/events?topic=arena&after=${last}`)).body.data.length, 0);
  const topic = `queue.me:${players[1]!.publicKey.toBase58()}`;
  assert.equal((await call("GET", `/v2/events?topic=${topic}`, players[2])).status, 403);
  const mine = await call("GET", `/v2/events?topic=${topic}`, players[1]);
  assert.ok(mine.body.data.some((e: any) => e.type === "seat.offered"));
  void decodeRules;
});

test("v2 stream: an expired or revoked token stops private delivery and drops private subscriptions", { skip: !hasDb }, async () => {
  const { emit } = await import("../../worker/src/v2/outbox.ts");
  const { default: WebSocket } = await import("ws");
  const serverMessage = ajv.getSchema("https://orbshot.dev/schemas/ws-v2.schema.json#/$defs/ServerMessage")!;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as import("node:net").AddressInfo).port;
  const wallet = players[3]!.publicKey.toBase58();
  const topic = `queue.me:${wallet}`;
  const open = async (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v2/stream`);
    const msgs: any[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      assert.ok(serverMessage(m), `stream message violates ws-v2 contract: ${ajv.errorsText(serverMessage.errors)} ${d}`);
      msgs.push(m);
    });
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ op: "auth", token }));
    await new Promise((r) => setTimeout(r, 100));
    ws.send(JSON.stringify({ op: "subscribe", topic }));
    return { ws, msgs };
  };
  const until = async (f: () => boolean, what: string) => {
    for (const end = Date.now() + 5000; !f(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`timed out: ${what}`);
  };
  const delivered = (msgs: any[], marker: string) => msgs.some((m) => m.payload?.ticket_id === marker);

  // 1. Token expiring in ~2 s: delivered before, not after.
  const { TOKEN_TTL_S } = await import("../src/auth.ts");
  const short = issueToken(SECRET, wallet, Math.floor(Date.now() / 1000) - TOKEN_TTL_S + 2).access_token;
  const a = await open(short);
  await emit(db, { topic, type: "queue.updated", privateTo: wallet, payload: { state: "waiting", ticket_id: "before" } });
  await until(() => delivered(a.msgs, "before"), "private event while the token is valid");
  await new Promise((r) => setTimeout(r, 2600));
  await emit(db, { topic, type: "queue.updated", privateTo: wallet, payload: { state: "waiting", ticket_id: "after-expiry" } });
  await until(() => a.msgs.some((m) => m.error?.code === "UNAUTHENTICATED"), "UNAUTHENTICATED on expiry");
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(!delivered(a.msgs, "after-expiry"), "no private event after expiry");
  a.ws.close();

  // 2. Revoked token: dropped at the next revalidation (forced here by backdating the last check).
  const t = issueToken(SECRET, wallet);
  const b = await open(t.access_token);
  await emit(db, { topic, type: "queue.updated", privateTo: wallet, payload: { state: "waiting", ticket_id: "pre-revoke" } });
  await until(() => delivered(b.msgs, "pre-revoke"), "private event before revocation");
  const jti = JSON.parse(Buffer.from(t.access_token.split(".")[1]!, "base64url").toString()).jti;
  await db.query("insert into auth_revocations (jti, expires_at) values ($1, now() + interval '1 hour')", [jti]);
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000; // next pump treats the last check as > 30 s old
  try {
    await emit(db, { topic, type: "queue.updated", privateTo: wallet, payload: { state: "waiting", ticket_id: "post-revoke" } });
    await until(() => b.msgs.some((m) => m.error?.code === "UNAUTHENTICATED"), "UNAUTHENTICATED on revocation");
  } finally {
    Date.now = realNow;
  }
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(!delivered(b.msgs, "post-revoke"), "no private event after revocation");
  b.ws.close();
});

test("rate limits classify by matched route, not the raw URL", { skip: !hasDb }, async () => {
  const { app: limited } = await buildApp(db, { network: "devnet" } as any, config({ rateLimits: [1000, 1000, 1] }));
  try {
    const first = await limited.inject({ method: "POST", url: "/v1/tx/join", payload: {} });
    assert.notEqual(first.statusCode, 429);
    // Percent-encoded variant of the same route: the router still matches /v1/tx/join.
    const encoded = await limited.inject({ method: "POST", url: "/v1/%74x/join", payload: {} });
    assert.equal(encoded.statusCode, 429, `encoded path must share the tx bucket (got ${encoded.statusCode})`);
  } finally {
    await limited.close();
  }
});

test("V2-only deployment (ORB_API_V1=off): /v1 game routes 404, shared sign-in and V2 readiness answer", { skip: !hasDb }, async () => {
  const v2Only = (await buildApp(db, { network: "localnet" } as any, config({
    v1: false, startStream: false,
    auth: { secret: SECRET, domain: "api.test", uri: "https://api.test", chainId: "solana:localnet" },
    v2: {
      key, reader: new CoreReader(W.f), grantIssuer: issuer, authSecret: SECRET, genesisHash: GENESIS, network: "localnet",
      blockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }),
      txStatus: async () => ({ status: "unknown", slot: null, err: null }),
    },
  }))).app;
  try {
    for (const url of ["/v1/config", "/v1/rounds/current", "/v1/rounds/1/result"]) {
      const r = await v2Only.inject({ method: "GET", url });
      assert.equal(r.statusCode, 404, url);
      assert.equal(r.json().error.code, "NotFound");
    }
    assert.equal((await v2Only.inject({ method: "POST", url: "/v1/tx/join", payload: {} })).statusCode, 404);
    const ch = await v2Only.inject({ method: "POST", url: "/v1/auth/challenge", payload: { wallet: players[0]!.publicKey.toBase58() } });
    assert.equal(ch.statusCode, 200);
    assert.match(ch.json().data.message, /Chain ID: solana:localnet/);
    const ready = await v2Only.inject({ method: "GET", url: "/health/ready" });
    const v2ready = await v2Only.inject({ method: "GET", url: "/v2/health/ready" });
    assert.equal(ready.statusCode, v2ready.statusCode);
    assert.deepEqual(Object.keys(ready.json().data ?? ready.json().error), Object.keys(v2ready.json().data ?? v2ready.json().error));
  } finally {
    await v2Only.close();
  }
});

test("trustProxy: per-IP limits see the forwarded client only from the configured proxy", { skip: !hasDb }, async () => {
  const mk = async (trustProxy?: string) => (await buildApp(db, { network: "devnet" } as any, config({ rateLimits: [1000, 1000, 1], trustProxy }))).app;
  const behind = await mk("127.0.0.1");
  const direct = await mk(undefined);
  try {
    const hit = (a: typeof behind, xff: string) => a.inject({ method: "POST", url: "/v1/tx/join", payload: {}, headers: { "x-forwarded-for": xff } });
    assert.notEqual((await hit(behind, "198.51.100.1")).statusCode, 429);
    assert.notEqual((await hit(behind, "198.51.100.2")).statusCode, 429, "a second player behind the proxy has its own bucket");
    assert.equal((await hit(behind, "198.51.100.1")).statusCode, 429, "the same player is limited");
    assert.notEqual((await hit(direct, "198.51.100.1")).statusCode, 429);
    assert.equal((await hit(direct, "198.51.100.2")).statusCode, 429, "without trustProxy a client-sent header is ignored");
  } finally {
    await behind.close();
    await direct.close();
  }
});

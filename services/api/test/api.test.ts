// T22 (REST part): every route in openapi.json answers with a body that
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// matches its declared schema, errors use the shared envelope, and no shot
// cells leave the API before a round is past t_end. Templates are checked with
// the same inspectTemplate a wallet runs before signing.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import type { FastifyInstance } from "fastify";
import { getRoundPda, inspectTemplate, type TransactionTemplate } from "@orbshot/sdk/client";
import { buildApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import {
  allRoutes, checkResponse, config, covered, FakeChain, hasDb, putEntry, putEvent, putRound, putSnapshot, reset, roundRow, RULES_HASH, T0, testDb,
} from "./helpers.ts";

const skip = !hasDb && "needs DATABASE_URL";
let db: Db;
let chain: FakeChain;
let app: FastifyInstance;

/** One request; the response must match openapi.json for its route and status. */
async function call(method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}, on = app) {
  const res = await on.inject({ method, url, payload: body as any, headers });
  const json = res.json();
  checkResponse(method, url, res.statusCode, json);
  return { status: res.statusCode, body: json as any };
}

const wallets = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const W = wallets.map((k) => k.publicKey.toBase58());
const R = (id: bigint) => getRoundPda(id).toBase58();

before(async () => {
  if (skip) return;
  db = await testDb();
  chain = new FakeChain();
  chain.nowS = T0 + 5; // round 3 is mid-input
  ({ app } = await buildApp(db, chain, config()));

  // 1: finalized, seat 1 won. 2: cancelled (refunds). 3: ACTIVE, cells in the
  // projection (as if leaked) must still never be served. 4: open lobby.
  await putRound(db, chain, roundRow(1n, {
    phase: "finalized", entry_count: 3, ready: true, asset_x: 1, asset_y: 3, t0: String(T0 - 1000), t_lock: String(T0 - 988), t_end: String(T0 - 982),
    settle_deadline: String(T0 - 862), x: "250000", y: "-1000000", best_score: "1250000", valid_bitmap: "7", winner_bitmap: "2",
    gross: "300000000", prize_liability: "300000000", claimed: "0", randomness: "11".repeat(32), finalized_phase: "finalized", commitment: "finalized",
  }));
  await putEntry(db, { round_pubkey: R(1n), wallet: W[0]!, seat: 0, revealed_cells: [40], score: "2000000", entitlement: "0" });
  await putEntry(db, { round_pubkey: R(1n), wallet: W[1]!, seat: 1, revealed_cells: [31, 40], score: "1250000", entitlement: "300000000" });
  await putEntry(db, { round_pubkey: R(1n), wallet: W[2]!, seat: 2, revealed_cells: [], score: null, entitlement: "0" });
  await putSnapshot(db, R(1n), "open", ["10000000000000", "15000000000"]);
  await putSnapshot(db, R(1n), "close", ["10000500000000", "14992500000"]);
  await putEvent(db, "5".repeat(87), "roundFinalized", { roundId: "1" });

  await putRound(db, chain, roundRow(2n, { phase: "cancelled", cancel_reason: 6007, entry_count: 1, gross: "100000000", refund_liability: "100000000" }));
  await putEntry(db, { round_pubkey: R(2n), wallet: W[0]!, seat: 0, entitlement: "100000000", claimed: true, claimed_lamports: "100000000" });

  await putRound(db, chain, roundRow(3n, {
    phase: "scheduled", entry_count: 3, ready: true, asset_x: 1, asset_y: 3, t0: String(T0), t_lock: String(T0 + 12), t_end: String(T0 + 18),
    settle_deadline: String(T0 + 138), gross: "300000000",
  }));
  for (const [i, w] of W.entries()) await putEntry(db, { round_pubkey: R(3n), wallet: w, seat: i, revealed_cells: [i, 80 - i] });

  await putRound(db, chain, roundRow(4n, { lobby_deadline: String(T0 + 60), entry_count: 1 }));
  await putEntry(db, { round_pubkey: R(4n), wallet: W[2]!, seat: 0 });
  chain.state.activeRound = R(3n);
});
after(async () => {
  await app?.close();
  await db?.end();
});

// ------------------------------------------------------------- reads

test("health: live, ready, and 503 when the chain is unreachable", { skip }, async () => {
  assert.equal((await call("GET", "/health/live")).status, 200);
  const ready = await call("GET", "/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.body.data.admission, { open: true, reasons: [] });
  assert.deepEqual(ready.body.data.recovery, { claims: "available", cancel_timeout: "available" });

  // Admission closes on an operator pause or an accounting alert; recovery never does.
  await db.query(`insert into system_state (key, value) values ('pause_new_rounds', '{"paused":true,"reason":"drill"}')
                  on conflict (key) do update set value = excluded.value`);
  await db.query("insert into alerts (kind, severity, round_pubkey, message) values ('vault_shortfall', 'critical', 'R', 'x')");
  try {
    const paused = (await call("GET", "/health/ready")).body.data;
    assert.deepEqual(paused.admission, { open: false, reasons: ["operator_paused", "alert:vault_shortfall"] });
    assert.equal(paused.recovery.claims, "available");
    assert.equal((await call("GET", "/v1/config")).body.data.admission.open, false);
  } finally {
    await db.query("delete from system_state where key = 'pause_new_rounds'");
    await db.query("delete from alerts where kind = 'vault_shortfall'");
  }
  chain.down = true;
  try {
    const r = await call("GET", "/health/ready");
    assert.equal(r.status, 503);
    assert.equal(r.body.error.retryable, true);
  } finally {
    chain.down = false;
  }
});

test("config: network, programs, rules and their hash", { skip }, async () => {
  const { body } = await call("GET", "/v1/config");
  assert.equal(body.data.session_policy.round_scoped, true);
  assert.equal(body.data.session_policy.max_seconds, 300);
  assert.equal(body.data.network, "devnet");
  assert.equal(body.data.rules_hash, RULES_HASH);
  assert.equal(body.data.rules.assets.length, 3);
  assert.equal(body.meta.as_of_slot, "1000");
});

test("rounds: current, by key, history with cursor and status filter", { skip }, async () => {
  const cur = await call("GET", "/v1/rounds/current");
  assert.equal(cur.body.data.round_id, "3");
  assert.equal(cur.body.data.status, "ACTIVE");
  assert.equal(cur.body.data.asset_x.symbol, "BTC/USD");

  const one = await call("GET", `/v1/rounds/${R(1n)}`);
  assert.equal(one.body.data.status, "FINALIZED");
  assert.equal(one.body.meta.commitment, "finalized");

  const p1 = await call("GET", "/v1/rounds?limit=2");
  assert.deepEqual(p1.body.data.map((r: any) => r.round_id), ["4", "3"]);
  const p2 = await call("GET", `/v1/rounds?limit=2&cursor=${p1.body.page.next_cursor}`);
  assert.deepEqual(p2.body.data.map((r: any) => r.round_id), ["2", "1"]);
  assert.equal(p2.body.page.next_cursor, null);

  const active = await call("GET", "/v1/rounds?status=ACTIVE");
  assert.deepEqual(active.body.data.map((r: any) => r.round_id), ["3"]);
  const cancelled = await call("GET", "/v1/rounds?status=CANCELLED");
  assert.deepEqual(cancelled.body.data.map((r: any) => r.round_id), ["2"]);
});

test("errors: shared envelope for bad input and unknown resources", { skip }, async () => {
  const cases: [string, number, string][] = [
    ["/v1/rounds?status=NOPE", 400, "BadRequest"],
    ["/v1/rounds?limit=0", 400, "BadRequest"],
    ["/v1/rounds?cursor=bm9wZQ", 400, "BadRequest"],
    ["/v1/rounds/not-a-key", 400, "BadRequest"],
    [`/v1/rounds/${Keypair.generate().publicKey.toBase58()}`, 404, "NotFound"],
    [`/v1/rounds/${R(3n)}/result`, 409, "NotTerminal"],
    [`/v1/rounds/${R(3n)}/proof`, 409, "NotTerminal"],
    ["/v1/wallets/xyz/entries", 400, "BadRequest"],
    ["/v1/transactions/nope", 400, "BadRequest"],
  ];
  for (const [url, status, code] of cases) {
    const r = await call("GET", url);
    assert.equal(r.status, status, url);
    assert.equal(r.body.error.code, code, url);
    assert.match(r.body.error.request_id, /^[0-9a-f-]{36}$/);
  }
  const unknown = await app.inject({ method: "GET", url: "/v1/nope" });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().error.code, "NotFound");
});

test("T22: no shot cells before t_end, from any route", { skip }, async () => {
  // The projection row for round 3 carries cells; the API must not serve them.
  const entries = await call("GET", `/v1/rounds/${R(3n)}/entries`);
  assert.equal(entries.body.data.length, 3);
  for (const e of entries.body.data) assert.equal(e.cells, null);
  for (const w of W) {
    const mine = await call("GET", `/v1/wallets/${w}/entries`);
    for (const e of mine.body.data.filter((x: any) => x.round_id === "3")) assert.equal(e.cells, null);
  }
  const summary = JSON.stringify((await call("GET", `/v1/rounds/${R(3n)}`)).body);
  assert.doesNotMatch(summary, /cells|revision|shot_count/);

  // One second past t_end the round is SETTLING and revealed cells are public.
  chain.nowS = T0 + 18;
  try {
    const later = await call("GET", `/v1/rounds/${R(3n)}/entries`);
    assert.deepEqual(later.body.data.map((e: any) => e.cells), [[0, 80], [1, 79], [2, 78]]);
  } finally {
    chain.nowS = T0 + 5;
  }
});

test("result and proof: terminal outcome, payouts and incomplete evidence listed", { skip }, async () => {
  const res = await call("GET", `/v1/rounds/${R(1n)}/result`);
  assert.deepEqual(res.body.data.winners, [1]);
  assert.equal(res.body.data.x, "250000");
  assert.equal(res.body.data.return_x_ppb, "50000");
  assert.equal(res.body.data.outstanding_lamports, "300000000");
  assert.deepEqual(res.body.data.seats.map((s: any) => s.claim_status), ["none", "entitled", "none"]);

  const proof = await call("GET", `/v1/rounds/${R(1n)}/proof`);
  const b = proof.body.data;
  assert.equal(b.rules_hash, RULES_HASH);
  assert.deepEqual(b.rules.assets.map((a: any) => a.asset_id), [1, 2, 3]);
  assert.equal(b.outcome.finalize_signature, "5".repeat(87));
  // No archived signed payloads in this fixture: reported, never invented.
  assert.deepEqual(b.incomplete, ["open_signed_message", "close_signed_message"]);
  assert.equal(b.proof_status, "PROOF_INCOMPLETE");
  assert.equal(b.snapshots.open.message_base64, null);

  // Archived bytes are served only if they hash to the payload hash the program accepted.
  const dir = mkdtempSync(join(tmpdir(), "orb-proof-"));
  const msg = (payload: string) => {
    const p = Buffer.from(payload);
    const m = Buffer.alloc(102 + p.length);
    m.writeUInt16LE(p.length, 100);
    p.copy(m, 102);
    return m;
  };
  for (const kind of ["open", "close"]) {
    const m = msg(`signed-${kind}`);
    const file = join(dir, `${kind}.bin`);
    writeFileSync(file, m);
    const hash = createHash("sha256").update(m.subarray(102)).digest("hex");
    await db.query("update snapshots set artifact_uri = $3, payload_hash = $4 where round_pubkey = $1 and kind = $2", [R(1n), kind, file, hash]);
  }
  const full = (await call("GET", `/v1/rounds/${R(1n)}/proof`)).body.data;
  assert.deepEqual(full.incomplete, []);
  assert.equal(full.proof_status, "COMPLETE");
  assert.equal(Buffer.from(full.snapshots.open.message_base64, "base64").subarray(102).toString(), "signed-open");
  writeFileSync(join(dir, "close.bin"), msg("tampered"));
  const tampered = (await call("GET", `/v1/rounds/${R(1n)}/proof`)).body.data;
  assert.deepEqual(tampered.incomplete, ["close_signed_message_mismatch"]);
  assert.equal(tampered.snapshots.close.message_base64, null, "substituted bytes are never served");
  assert.equal(tampered.proof_status, "PROOF_INCOMPLETE");
  await db.query("update snapshots set artifact_uri = null, payload_hash = $2 where round_pubkey = $1", [R(1n), "ab".repeat(32)]);

  const c = await call("GET", `/v1/rounds/${R(2n)}/result`);
  assert.equal(c.body.data.status, "CANCELLED");
  assert.equal(c.body.data.cancel_reason, "InsufficientPlayers");
});

test("market: unavailable without a tick; gateway quality as published; STALE when the row stops updating", { skip }, async () => {
  const none = await call("GET", `/v1/rounds/${R(4n)}/market`);
  assert.equal(none.body.data.quality, "UNAVAILABLE");
  assert.equal(none.body.data.tick, null);
  assert.equal(none.body.data.published_age_ms, null);

  const axis = (asset_id: number) => ({
    asset_id, symbol: asset_id === 1 ? "BTC" : "SOL", mantissa: "10000000000000", exponent: -8, coordinate: null, return_ppb: null,
    cell_step_ppb: "200000", source_slot: null, source_timestamp_us: "1800000104900000", source_age_ms: 100, received_ms: "1800000105000", age_ms: 12,
  });
  const tick = {
    schema_version: 2, x: axis(1), y: axis(3), quality: "BASELINE_PENDING", quality_reasons: ["baseline_not_verified"], source: "pyth_pro",
    baseline_proven: false, baseline_evidence_hash: null, coordinate_status: "unavailable", pair_skew_ms: 0, observed_at_ms: "1800000105000", phase: "active",
  };
  await db.query("insert into market_latest (round_pubkey, epoch, seq, tick) values ($1, 'e1', 9, $2)", [R(3n), JSON.stringify(tick)]);
  const m = await call("GET", `/v1/rounds/${R(3n)}/market`);
  assert.equal(m.body.data.quality, "BASELINE_PENDING");
  assert.equal(m.body.data.seq, "9");
  assert.ok(m.body.data.published_age_ms >= 0 && m.body.data.published_age_ms < 2000);
  assert.equal((await call("GET", `/v1/rounds/${R(3n)}`)).body.data.market_quality, "BASELINE_PENDING");

  // The gateway stopped publishing mid-round: the stored tick is not current.
  await db.query("update market_latest set updated_at = now() - interval '5 seconds' where round_pubkey = $1", [R(3n)]);
  const stale = await call("GET", `/v1/rounds/${R(3n)}/market`);
  assert.equal(stale.body.data.quality, "STALE");
  assert.equal(stale.body.data.tick.quality, "BASELINE_PENDING", "the tick itself is returned unchanged");
  // An ended tick does not go stale.
  await db.query("update market_latest set tick = jsonb_set(jsonb_set(tick, '{phase}', '\"ended\"'), '{quality}', '\"VERIFYING_RESULT\"') where round_pubkey = $1", [R(3n)]);
  assert.equal((await call("GET", `/v1/rounds/${R(3n)}/market`)).body.data.quality, "VERIFYING_RESULT");
});

test("transactions: base-layer status lookup", { skip }, async () => {
  const sig = "4".repeat(88);
  assert.equal((await call("GET", `/v1/transactions/${sig}`)).body.data.status, "unknown");
  chain.statuses.set(sig, { signature: sig, status: "failed", slot: "77", error: "LobbyFull" });
  const r = await call("GET", `/v1/transactions/${sig}`);
  assert.deepEqual(r.body.data, { signature: sig, status: "failed", slot: "77", error: "LobbyFull" });
  assert.equal(r.body.meta.as_of_slot, "77");
});

// -------------------------------------------------------------- auth

async function signIn(k: Keypair) {
  const ch = await call("POST", "/v1/auth/challenge", { wallet: k.publicKey.toBase58() });
  const msg = ch.body.data.message as string;
  const sig = Buffer.from(nacl.sign.detached(new TextEncoder().encode(msg), k.secretKey)).toString("base64");
  return { msg, sig, wallet: k.publicKey.toBase58() };
}
const verifyReq = (s: { msg: string; sig: string; wallet: string }) => ({ wallet: s.wallet, message: s.msg, signature_base64: s.sig });

test("auth: SIWS challenge, single use, exact bytes, logout revokes", { skip }, async () => {
  const k = wallets[0]!;
  const s = await signIn(k);
  assert.match(s.msg, /^api\.test wants you to sign in with your Solana account:\n/);
  assert.match(s.msg, /Chain ID: solana:devnet/);

  const ok = await call("POST", "/v1/auth/verify", verifyReq(s));
  assert.equal(ok.status, 200);
  const token = ok.body.data.access_token as string;

  const replay = await call("POST", "/v1/auth/verify", verifyReq(s));
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, "ChallengeInvalid");

  // Validly signed but not the issued bytes.
  const s2 = await signIn(k);
  const altered = s2.msg.replace("Sign in to Orbshot.", "Sign in to Orbshot!");
  const sig2 = Buffer.from(nacl.sign.detached(new TextEncoder().encode(altered), k.secretKey)).toString("base64");
  assert.equal((await call("POST", "/v1/auth/verify", { wallet: s2.wallet, message: altered, signature_base64: sig2 })).body.error.code, "ChallengeInvalid");

  // Signed by another key.
  const s3 = await signIn(k);
  const forged = Buffer.from(nacl.sign.detached(new TextEncoder().encode(s3.msg), wallets[1]!.secretKey)).toString("base64");
  assert.equal((await call("POST", "/v1/auth/verify", { ...verifyReq(s3), signature_base64: forged })).body.error.code, "InvalidSignature");

  assert.equal((await call("POST", "/v1/auth/challenge", { wallet: "nope" })).status, 400);
  assert.equal((await call("POST", "/v1/auth/challenge", { wallet: W[0], extra: 1 })).status, 400);

  const out = await call("POST", "/v1/auth/logout", undefined, { authorization: `Bearer ${token}` });
  assert.deepEqual(out.body.data, { revoked: true });
  const again = await call("POST", "/v1/auth/logout", undefined, { authorization: `Bearer ${token}` });
  assert.equal(again.status, 401);
  assert.match(again.body.error.message, /revoked/);
  assert.equal((await call("POST", "/v1/auth/logout")).status, 401);
});

async function tokenFor(k: Keypair) {
  return (await call("POST", "/v1/auth/verify", verifyReq(await signIn(k)))).body.data.access_token as string;
}

// --------------------------------------------------------- templates

test("tx/join: authenticated wallet only, guarded by phase, rules hash and roster", { skip }, async () => {
  const k = wallets[0]!;
  const auth = { authorization: `Bearer ${await tokenFor(k)}` };
  const req = { round: R(4n), expected_rules_hash: RULES_HASH };

  assert.equal((await call("POST", "/v1/tx/join", req)).status, 401);
  const r = await call("POST", "/v1/tx/join", req, auth);
  assert.equal(r.status, 200);
  const t = r.body.data as TransactionTemplate;
  assert.deepEqual(t.required_signers, [W[0]]);
  const i = inspectTemplate(t, { feePayer: k.publicKey, instruction: "join_round", round: getRoundPda(4n), wallet: k.publicKey, rulesHashHex: RULES_HASH });
  assert.equal(i.accounts.wallet, W[0]);

  const conflicts: [unknown, string, Record<string, string>?][] = [
    [{ round: R(4n), expected_rules_hash: "00".repeat(32) }, "RulesMismatch"],
    [{ round: R(3n), expected_rules_hash: RULES_HASH }, "WrongPhase"],
    [req, "AlreadyJoined", { authorization: `Bearer ${await tokenFor(wallets[2]!)}` }],
  ];
  for (const [b, code, h] of conflicts) {
    const c = await call("POST", "/v1/tx/join", b, h ?? auth);
    assert.equal(c.status, 409, code);
    assert.equal(c.body.error.code, code);
  }
  assert.equal((await call("POST", "/v1/tx/join", { round: Keypair.generate().publicKey.toBase58(), expected_rules_hash: RULES_HASH }, auth)).status, 404);

  chain.nowS = T0 + 61;
  try {
    assert.equal((await call("POST", "/v1/tx/join", req, auth)).body.error.code, "LobbyExpired");
  } finally {
    chain.nowS = T0 + 5;
  }

  // Idempotency-Key: same body replays, a different body conflicts.
  const ik = { ...auth, "idempotency-key": "k1" };
  const a1 = await call("POST", "/v1/tx/join", req, ik);
  const a2 = await call("POST", "/v1/tx/join", req, ik);
  assert.equal(a1.body.data.serialized_message_base64, a2.body.data.serialized_message_base64);
  await putRound(db, chain, roundRow(5n, { lobby_deadline: String(T0 + 60) }));
  assert.equal((await call("POST", "/v1/tx/join", { ...req, round: R(5n) }, ik)).body.error.code, "IdempotencyConflict");
});

test("tx/claim: pays only the entry's own wallet, and only what is owed", { skip }, async () => {
  const payer = Keypair.generate().publicKey;
  const r = await call("POST", "/v1/tx/claim", { round: R(1n), wallet: W[1], fee_payer: payer.toBase58() });
  assert.equal(r.status, 200);
  inspectTemplate(r.body.data, { feePayer: payer, instruction: "claim_for", round: getRoundPda(1n), wallet: new PublicKey(W[1]!) });
  assert.deepEqual(r.body.data.required_signers, [payer.toBase58()]);

  const bad: [unknown, number, string][] = [
    [{ round: R(1n), wallet: W[0], fee_payer: payer.toBase58() }, 409, "NoEntitlement"],
    [{ round: R(2n), wallet: W[0], fee_payer: payer.toBase58() }, 409, "AlreadyClaimed"],
    [{ round: R(3n), wallet: W[0], fee_payer: payer.toBase58() }, 409, "NotTerminal"],
    [{ round: R(1n), wallet: Keypair.generate().publicKey.toBase58(), fee_payer: payer.toBase58() }, 404, "NotFound"],
    [{ round: R(1n), wallet: W[1], fee_payer: payer.toBase58(), recipient: W[0] }, 400, "BadRequest"],
  ];
  for (const [b, status, code] of bad) {
    const c = await call("POST", "/v1/tx/claim", b);
    assert.equal(c.status, status, code);
    assert.equal(c.body.error.code, code);
  }
});

test("tx/cancel-timeout: offered only when the program would accept it", { skip }, async () => {
  const payer = Keypair.generate().publicKey;
  const early = await call("POST", "/v1/tx/cancel-timeout", { round: R(4n), fee_payer: payer.toBase58() });
  assert.equal(early.body.error.code, "NotEligible");

  chain.nowS = T0 + 60; // lobby deadline reached with 1 of 3 players
  try {
    const r = await call("POST", "/v1/tx/cancel-timeout", { round: R(4n), fee_payer: payer.toBase58() });
    assert.equal(r.status, 200);
    inspectTemplate(r.body.data, { feePayer: payer, instruction: "cancel_timeout", round: getRoundPda(4n) });
  } finally {
    chain.nowS = T0 + 5;
  }
  assert.equal((await call("POST", "/v1/tx/cancel-timeout", { round: R(1n), fee_payer: payer.toBase58() })).body.error.code, "NotEligible");
});

test("rate limits answer 429 in the error envelope", { skip }, async () => {
  const { app: tight } = await buildApp(db, chain, config({ rateLimits: [2, 1, 1] }));
  try {
    await call("GET", "/health/live", undefined, {}, tight);
    await call("GET", "/health/live", undefined, {}, tight);
    const r = await call("GET", "/health/live", undefined, {}, tight);
    assert.equal(r.status, 429);
    assert.equal(r.body.error.retryable, true);
    await call("POST", "/v1/auth/challenge", { wallet: W[0] }, {}, tight);
    assert.equal((await call("POST", "/v1/auth/challenge", { wallet: W[0] }, {}, tight)).status, 429);
  } finally {
    await tight.close();
  }
});

test("coverage: every route in openapi.json was exercised", { skip }, () => {
  const missing = allRoutes().filter((r) => !covered.has(r));
  assert.deepEqual(missing, []);
});

void reset;

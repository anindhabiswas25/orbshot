// Production routes (ORB-ENG-004 §5.3, §6.1): the keeper executes boundary
// price proofs through Pyth Pro (HTTP), local signature/trust checks, the
// content-addressed archive and proof_refs, and seals private records on the
// PER endpoint, so no planner action is left "external" in production.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Ed25519Program, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CoreReader, EXT, launchProfile, LEN, TAG } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world } from "@orbshot/sdk/v2/testkit";
import nacl from "tweetnacl";
import { ProofArchive } from "../src/archive.ts";
import type { Db } from "../src/db.ts";
import { Keeper } from "../src/v2/keeper.ts";
import { checkSigned, oracleRoute } from "../src/v2/routes.ts";
import { hasDb, testDb } from "./helpers.ts";

let db: Db;
let server: Server;
let url = "";
const oracleKey = nacl.sign.keyPair();
const requests: { timestamp: number; priceFeedIds: number[] }[] = [];
let signWith = oracleKey;

/** Solana-format message: magic | sig | pubkey | size u16 | payload. */
function message(payload: Buffer, kp = signWith) {
  const sig = nacl.sign.detached(payload, kp.secretKey);
  const size = Buffer.alloc(2);
  size.writeUInt16LE(payload.length);
  return Buffer.concat([Buffer.from([0xb9, 0x01, 0x1a, 0x82]), sig, kp.publicKey, size, payload]);
}

before(async () => {
  if (hasDb) db = await testDb();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const q = JSON.parse(body);
      if (req.headers.authorization !== "Bearer test-key") return void res.writeHead(401).end();
      requests.push({ timestamp: q.timestamp, priceFeedIds: q.priceFeedIds });
      const payload = Buffer.from(`ts=${q.timestamp};feeds=${q.priceFeedIds.join(",")}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ solana: { data: message(payload).toString("base64") }, parsed: { timestampUs: String(q.timestamp) } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/price`;
});
after(async () => {
  await db?.end();
  server.close();
});

function pythStorage(signers: Uint8Array[], treasury: PublicKey, expires = 10n ** 12n) {
  const d = Buffer.alloc(8 + 73 + 5 * 40 + 43);
  treasury.toBuffer().copy(d, 8 + 32);
  d[8 + 72] = signers.length;
  signers.forEach((s, i) => {
    Buffer.from(s).copy(d, 8 + 73 + i * 40);
    d.writeBigInt64LE(expires, 8 + 73 + i * 40 + 32);
  });
  return d;
}

class FakeNet {
  sent: Buffer[] = [];
  async getLatestBlockhash() {
    return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 };
  }
  async sendRawTransaction(raw: Buffer) {
    this.sent.push(Buffer.from(raw));
    return "sig";
  }
  async getSignatureStatuses(sigs: string[]) {
    return { context: { slot: 1 }, value: sigs.map(() => ({ slot: 5, confirmations: 1, err: null, confirmationStatus: "confirmed" as const })) };
  }
  async getBlockHeight() {
    return 10;
  }
}

test("checkSigned: valid trusted signature passes; forged, untrusted or expired signers are refused", () => {
  const trusted = new Map([[new PublicKey(oracleKey.publicKey).toBase58(), 10n ** 12n]]);
  const m = message(Buffer.from("payload"), oracleKey);
  checkSigned(m, trusted, 1_000);
  const forged = Buffer.from(m);
  forged[forged.length - 1] = forged[forged.length - 1]! ^ 1;
  assert.throws(() => checkSigned(forged, trusted, 1_000), /signature invalid/);
  assert.throws(() => checkSigned(message(Buffer.from("p"), nacl.sign.keyPair()), trusted, 1_000), /not trusted/);
  assert.throws(() => checkSigned(m, new Map([[new PublicKey(oracleKey.publicKey).toBase58(), 999n]]), 1_000), /expired/);
});

test("keeper executes price proofs (Pyth Pro → archive → [Ed25519, submit_snapshot]) and PER sealing; nothing left external", { skip: !hasDb }, async () => {
  const rules = launchProfile();
  const payer = Keypair.generate();
  const wallets = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const W = world({ rules, admissionSigner: payer.publicKey, nextRoundId: 8n, board: { roundId: 10n, endSlot: 9_000n }, clock: { slot: 500n, unix: 2_000n }, arena: { hasActive: true, activeRound: 7n } });
  const key = W.pdas.round(7n);
  W.f.set(key, encodeRound({
    status: "SCHEDULED", flags: ["READY", "PAIR_SELECTED"], roundId: 7n, officialRound: 10n, rulesHash: W.hash, roster: wallets, rentPayer: payer.publicKey,
    t0: 1_000n, tLock: 1_012n, tEnd: 1_018n, settleDeadline: 5_000n, assets: [1, 2], masks: { funded: 0b11, shot: 0b11, delegated: 0b11 },
  }));
  wallets.forEach((w, seat) => {
    W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key, marketPaid: 0n }));
    W.f.set(W.pdas.shot(key, w), new Uint8Array(LEN.Shot), EXT.dlp); // live in the PER
  });
  const treasury = Keypair.generate().publicKey;
  const storageKey = Keypair.generate().publicKey;
  W.f.set(storageKey, pythStorage([oracleKey.publicKey], treasury), EXT.pyth);

  const dir = mkdtempSync(join(tmpdir(), "orbshot-proofs-"));
  const conn = { getAccountInfo: async (k: PublicKey) => W.f.map.get(k.toBase58()) ?? null } as any;
  const base = new FakeNet();
  const perNet = new FakeNet();
  const oracle = oracleRoute({ conn, db, cluster: "c", programId: W.pdas.programId, pyth: { cfg: { pythUrl: url, pythKey: "test-key" } }, pythStorage: storageKey, archive: new ProofArchive(dir) });
  const k = new Keeper(db, new CoreReader(W.f), base as any, { cluster: "c", programId: W.pdas.programId, payer, confirmMs: 50 }, { oracle, perNet: perNet as any });

  const r = await k.step(7n);
  assert.deepEqual(r.external, [], "every action has a production route");
  const kinds = r.results.map((x) => `${x.action.kind}:${x.action.seat ?? x.action.kind01}:${x.result.status}`).sort();
  assert.deepEqual(kinds, ["per:seal_and_return_shot:0:confirmed", "per:seal_and_return_shot:1:confirmed", "submit_snapshot:0:confirmed", "submit_snapshot:1:confirmed"]);

  // Exact boundaries and the round's pair feeds were requested.
  const feeds = [rules.assets[0]!.lazerFeedId, rules.assets[1]!.lazerFeedId];
  assert.deepEqual(requests.map((q) => q.timestamp).sort(), [1_000_000_000, 1_018_000_000]);
  assert.ok(requests.every((q) => q.priceFeedIds.join() === feeds.join()));

  // Base: [Ed25519 precompile → ix 1, submit_snapshot(ed_index 0)] carrying the fetched bytes.
  assert.equal(base.sent.length, 2);
  for (const raw of base.sent) {
    const tx = Transaction.from(raw);
    assert.ok(tx.instructions[0]!.programId.equals(Ed25519Program.programId));
    assert.equal(tx.instructions[1]!.data[0], TAG.submit_snapshot);
    assert.equal(tx.instructions[1]!.data.readUInt16LE(2), 0, "ed_index");
    assert.ok(tx.instructions[1]!.keys.some((m) => m.pubkey.equals(treasury)), "treasury read from Pyth storage");
  }
  // PER: seal_and_return_shot went to the TEE endpoint, not base.
  assert.equal(perNet.sent.length, 2);
  assert.ok(perNet.sent.every((raw) => Transaction.from(raw).instructions[0]!.data[0] === TAG.seal_and_return_shot));
  assert.equal((await db.query(`select count(*)::int n from tx_attempts where layer = 'er' and action like 'per:%'`)).rows[0].n, 2);

  // Archive + proof_refs: content-addressed objects that exist on disk.
  const refs = (await db.query(`select kind, sha256, uri from proof_refs where round_id = 7 order by kind`)).rows;
  assert.deepEqual(refs.map((x) => x.kind), ["snapshot_close", "snapshot_open"]);
  assert.ok(refs.every((x) => existsSync(x.uri) && x.uri.endsWith(`${x.sha256}.bin`)));
  rmSync(dir, { recursive: true, force: true });
});

test("an untrusted Pyth signer costs no transaction and is recorded for recovery", { skip: !hasDb }, async () => {
  const rules = launchProfile();
  const payer = Keypair.generate();
  const w = Keypair.generate().publicKey;
  const W = world({ rules, admissionSigner: payer.publicKey, nextRoundId: 9n, board: { roundId: 10n, endSlot: 9_000n }, clock: { slot: 500n, unix: 1_005n }, arena: { hasActive: true, activeRound: 8n } });
  const key = W.pdas.round(8n);
  W.f.set(key, encodeRound({ status: "SCHEDULED", flags: ["READY"], roundId: 8n, officialRound: 10n, rulesHash: W.hash, roster: [w], rentPayer: payer.publicKey, t0: 1_000n, tLock: 1_012n, tEnd: 1_018n, settleDeadline: 5_000n, assets: [1, 2], masks: { funded: 1, shot: 1, delegated: 1 } }));
  W.f.set(W.pdas.entry(key, w), encodeEntry({ seat: 0, wallet: w, round: key, marketPaid: 0n }));
  const storageKey = Keypair.generate().publicKey;
  W.f.set(storageKey, pythStorage([nacl.sign.keyPair().publicKey], Keypair.generate().publicKey), EXT.pyth);
  const dir = mkdtempSync(join(tmpdir(), "orbshot-proofs-"));
  const conn = { getAccountInfo: async (k: PublicKey) => W.f.map.get(k.toBase58()) ?? null } as any;
  const base = new FakeNet();
  const oracle = oracleRoute({ conn, db, cluster: "c2", programId: W.pdas.programId, pyth: { cfg: { pythUrl: url, pythKey: "test-key" } }, pythStorage: storageKey, archive: new ProofArchive(dir) });
  const k = new Keeper(db, new CoreReader(W.f), base as any, { cluster: "c2", programId: W.pdas.programId, payer, confirmMs: 50 }, { oracle, perNet: new FakeNet() as any });
  const r = await k.step(8n);
  const snap = r.results.find((x) => x.action.kind === "submit_snapshot")!;
  assert.equal(snap.result.status, "failed");
  assert.match(snap.result.error ?? "", /not trusted/);
  assert.equal(base.sent.length, 0, "no transaction for an untrusted payload");
  const rec = (await db.query(`select attempts, error_class, outstanding, last_error from recovery_status where cluster = 'c2' and step = 'submit_snapshot'`)).rows;
  assert.equal(rec.length, 1);
  assert.ok(rec[0].outstanding && rec[0].error_class === "retryable" && /not trusted/.test(rec[0].last_error));
  rmSync(dir, { recursive: true, force: true });
});

test("ORB-LAB-001: one keeper step delegates each record and creates its PER permission before t0 (no step in between)", { skip: !hasDb }, async () => {
  const rules = launchProfile();
  const payer = Keypair.generate();
  const wallets = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  // Chain clock 2 s before t0: the whole delegate -> permission chain must land now.
  const W = world({ rules, admissionSigner: payer.publicKey, nextRoundId: 9n, board: { roundId: 10n, endSlot: 9_000n }, clock: { slot: 500n, unix: 998n }, arena: { hasActive: true, activeRound: 8n } });
  const key = W.pdas.round(8n);
  W.f.set(key, encodeRound({
    status: "SCHEDULED", flags: ["PAIR_SELECTED"], roundId: 8n, officialRound: 10n, rulesHash: W.hash, roster: wallets, rentPayer: payer.publicKey,
    t0: 1_000n, tLock: 1_012n, tEnd: 1_018n, settleDeadline: 5_000n, assets: [1, 2], masks: { funded: 0b11, shot: 0b11, delegated: 0 },
  }));
  wallets.forEach((w, seat) => {
    W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key, marketPaid: 0n }));
    W.f.set(W.pdas.shot(key, w), new Uint8Array(LEN.Shot)); // still on the base layer, owned by the program
  });
  const base = new FakeNet();
  const perNet = new FakeNet();
  const k = new Keeper(db, new CoreReader(W.f), base as any, { cluster: "c-perm", programId: W.pdas.programId, payer, confirmMs: 50 }, { perNet: perNet as any });
  const r = await k.step(8n);
  const ok = (kind: string) => r.results.filter((x) => x.action.kind === kind && x.result.status === "confirmed").map((x) => x.action.seat).sort();
  assert.deepEqual(ok("delegate_shot"), [0, 1]);
  assert.deepEqual(ok("per:init_permission"), [0, 1], "permission follows its delegation in the same step");
  assert.equal(perNet.sent.length, 2);
  assert.ok(perNet.sent.every((raw) => Transaction.from(raw).instructions[0]!.data[0] === TAG.init_permission), "init_permission goes to the PER endpoint");
});

test("perNet: a token the PER no longer accepts is replaced and the call retried once", async () => {
  const { createServer } = await import("node:http");
  const { Keypair } = await import("@solana/web3.js");
  const { perNet, isAuthRejected } = await import("../src/v2/routes.ts");
  let logins = 0;
  const valid = new Set<string>();
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const json = (code: number, b: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
    if (u.pathname === "/auth/challenge") return json(200, { challenge: "c" });
    if (u.pathname === "/auth/login") {
      for await (const _ of req);
      const t = `t${++logins}`;
      valid.add(t);
      return json(200, { token: t, expiresAt: Date.now() + 600_000 });
    }
    let body = "";
    for await (const c of req) body += c;
    const { id } = JSON.parse(body);
    if (!valid.has(u.searchParams.get("token") ?? "")) return json(401, { jsonrpc: "2.0", id, error: { code: -32001, message: "missing or expired token" } });
    json(200, { jsonrpc: "2.0", id, result: 42 });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const net = perNet(url, Keypair.generate(), Keypair.generate().publicKey);
    assert.equal(await net.getBlockHeight(), 42);
    assert.equal(logins, 1);
    valid.clear(); // the endpoint restarted: every issued token is gone
    assert.equal(await net.getBlockHeight(), 42, "re-authenticated and retried");
    assert.equal(logins, 2);
    assert.ok(isAuthRejected(new Error("failed to get recent blockhash: Error: 401 Unauthorized")));
    assert.ok(!isAuthRejected(new Error("fetch failed")));
  } finally {
    srv.close();
  }
});

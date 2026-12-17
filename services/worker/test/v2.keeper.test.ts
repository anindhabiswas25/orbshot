// Settlement keeper / transaction engine (ORB-ENG-004 §6.1, §8): actions
// keyed by cluster:program:round:op:seat:official; a key whose attempt may
// still land is re-broadcast with identical bytes, never rebuilt; confirmed
// effects are projected into settlement_components.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { CoreReader, decodeRound, launchProfile, TAG } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world, type RoundInit } from "@orbshot/sdk/v2/testkit";
import { Keeper, signGrant } from "../src/v2/keeper.ts";
import type { Db } from "../src/db.ts";
import { hasDb, testDb } from "./helpers.ts";
import nacl from "tweetnacl";

let db: Db;
before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

const wallets = Array.from({ length: 3 }, () => Keypair.generate().publicKey);
const payer = Keypair.generate();

class FakeNet {
  sent: Buffer[] = [];
  status: "none" | "confirmed" = "none";
  async getLatestBlockhash() {
    return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 };
  }
  async sendRawTransaction(raw: Buffer) {
    this.sent.push(Buffer.from(raw));
    return "sig";
  }
  async getSignatureStatuses(sigs: string[]) {
    return { context: { slot: 1 }, value: sigs.map(() => (this.status === "confirmed" ? { slot: 5, confirmations: 1, err: null, confirmationStatus: "confirmed" as const } : null)) };
  }
  async getBlockHeight() {
    return 10;
  }
}

test("keeper: one attempt per action key; pending attempts are re-broadcast, not rebuilt", { skip: !hasDb }, async () => {
  const W = world({ rules: launchProfile(), admissionSigner: payer.publicKey, nextRoundId: 6n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 2_000n }, arena: { hasActive: true, activeRound: 5n } });
  const key = W.pdas.round(5n);
  const base: RoundInit = { status: "CANCELLED", roundId: 5n, officialRound: 9n, rulesHash: W.hash, roster: wallets, rentPayer: payer.publicKey, masks: { funded: 0b111, market: 0b011, release: 0b111, resolved: 0b111, no_deploy: 0b111 } };
  W.f.set(key, encodeRound(base));
  wallets.forEach((w, seat) => W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key, marketPaid: seat < 2 ? 100_000_000n : 0n })));

  const net = new FakeNet();
  const k = new Keeper(db, new CoreReader(W.f), net as any, { cluster: "c", programId: W.pdas.programId, payer, confirmMs: 50 });
  const r1 = await k.step(5n);
  assert.deepEqual(r1.results.map((x) => [x.action.kind, x.action.seat, x.result.status]), [["claim_for", 2, "pending"]]);
  assert.equal(net.sent.length, 1);
  const tx = (await db.query("select action_key, raw_tx from tx_attempts")).rows;
  assert.equal(tx.length, 1);
  assert.equal(tx[0].action_key, `c:${W.pdas.programId.toBase58()}:5:claim_for:2:9`);

  // Same plan again: the attempt may still land → identical bytes, no new signature.
  const r2 = await k.step(5n);
  assert.equal(r2.results[0]!.result.status, "pending");
  assert.equal((await db.query("select count(*)::int n from tx_attempts")).rows[0].n, 1, "no second transaction built");
  assert.ok(net.sent.length >= 2 && net.sent.every((b) => b.equals(net.sent[0]!)), "re-broadcast of identical signed bytes");

  // It lands; the chain shows the seat paid; projection reflects it.
  net.status = "confirmed";
  W.f.set(key, encodeRound({ ...base, masks: { ...base.masks, market: 0b111 } }));
  W.f.set(W.pdas.entry(key, wallets[2]!), encodeEntry({ seat: 2, wallet: wallets[2]!, round: key, marketPaid: 100_000_000n }));
  const r3 = await k.step(5n);
  assert.deepEqual(r3.actions.map((a) => a.kind), ["publish_result"]);
  const comps = (await db.query("select wallet, component, amount_paid, resolved from settlement_components where round_id = 5 order by wallet")).rows;
  assert.equal(comps.length, 3);
  assert.ok(comps.every((c) => c.component === "market" && c.resolved && c.amount_paid === "100000000"));
  assert.equal(decodeRound(W.f.map.get(key.toBase58())!.data).masks.market, 0b111);
  assert.equal(r1.results[0]!.action.kind === "claim_for" && TAG.claim_for, 36);
});

test("keeper: a dropped broadcast is re-sent (identical bytes) during the first confirmation wait", { skip: !hasDb }, async () => {
  const W = world({ rules: launchProfile(), admissionSigner: payer.publicKey, nextRoundId: 7n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 2_000n }, arena: { hasActive: true, activeRound: 6n } });
  const key = W.pdas.round(6n);
  const base: RoundInit = { status: "CANCELLED", roundId: 6n, officialRound: 9n, rulesHash: W.hash, roster: wallets, rentPayer: payer.publicKey, masks: { funded: 0b111, market: 0b011, release: 0b111, resolved: 0b111, no_deploy: 0b111 } };
  W.f.set(key, encodeRound(base));
  wallets.forEach((w, seat) => W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key, marketPaid: seat < 2 ? 100_000_000n : 0n })));
  const net = new FakeNet();
  // The first broadcast is lost; it lands only once a re-send reaches the leader.
  const send = net.sendRawTransaction.bind(net);
  net.sendRawTransaction = async (raw: Buffer) => {
    const r = await send(raw);
    if (net.sent.length >= 2) net.status = "confirmed";
    return r;
  };
  const k = new Keeper(db, new CoreReader(W.f), net as any, { cluster: "c-drop", programId: W.pdas.programId, payer, confirmMs: 6_000 });
  const t = Date.now();
  const r = await k.step(6n, 1);
  assert.equal(r.results[0]!.result.status, "confirmed");
  assert.ok(Date.now() - t < 5_000, "landed on the re-send, not at the timeout");
  assert.ok(net.sent.length >= 2 && net.sent.every((b) => b.equals(net.sent[0]!)), "same signed bytes");
});

test("grant signature verifies under the admission key", () => {
  const admission = Keypair.generate();
  const g = {
    programId: new Uint8Array(32).fill(1), cluster: new Uint8Array(32).fill(2), arena: 0, roundId: 7n, officialRound: 9n, wallet: wallets[0]!.toBytes(),
    seat: 3, extras: 1, nonce: 5n, expiresAt: 100n, rulesHash: new Uint8Array(32).fill(4), maxDebit: 1n, sessionSigner: new Uint8Array(32),
  };
  const { bytes, signature } = signGrant(admission, g);
  assert.equal(bytes.length, 219);
  assert.ok(nacl.sign.detached.verify(bytes, signature, admission.publicKey.toBytes()));
});

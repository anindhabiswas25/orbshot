// Rent reclaim: an idle worker steps finished rounds through the planner's
// close actions; a round whose account is gone is remembered as closed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CoreReader, launchProfile } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world } from "@orbshot/sdk/v2/testkit";
import type { Db } from "../src/db.ts";
import { Keeper } from "../src/v2/keeper.ts";
import { sweepClosures } from "../src/v2/scheduler.ts";
import { enqueueCleanup } from "../src/v2/arena.ts";
import { hasDb, testDb } from "./helpers.ts";

let db: Db;
before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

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

test("idle sweep: a COMPLETED round's rent is reclaimed; a closed round is skipped afterwards", { skip: !hasDb }, async () => {
  const payer = Keypair.generate();
  const wallets = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const W = world({ rules: launchProfile(), admissionSigner: payer.publicKey, nextRoundId: 12n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 9_000n } });
  const key = W.pdas.round(11n);
  W.f.set(key, encodeRound({ status: "FINALIZED", flags: ["COMPLETED"], roundId: 11n, officialRound: 9n, rulesHash: W.hash, roster: wallets, rentPayer: payer.publicKey, masks: { funded: 0b11, market: 0b11, release: 0b11, resolved: 0b11, no_deploy: 0b11 } }));
  wallets.forEach((w, seat) => W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key })));
  const k = { cluster: "c-sweep", programId: W.pdas.programId.toBase58() };
  // Round 10 never reached the chain (abandoned create_round); round 11 is finished.
  for (const [id, state] of [[10, "cancelled"], [11, "completed"]] as const) {
    await db.query(
      `insert into arena_rounds (cluster, program_id, round_id, official_round, rules_hash, epoch, offer_deadline, deploy_before_slot, state) values ($1,$2,$3,$3,'ab',1,now(),0,$4)`,
      [k.cluster, k.programId, id, state],
    );
    await enqueueCleanup(db, k, BigInt(id), state);
  }
  const net = new FakeNet();
  const reader = new CoreReader(W.f);
  const keeper = new Keeper(db, reader, net as any, { cluster: k.cluster, programId: W.pdas.programId, payer, confirmMs: 50 });
  const d = { db, key: k, reader, keeper } as any;
  const r1: any = await sweepClosures(d);
  assert.equal(r1.round, "11");
  assert.ok(r1.actions.some((a: string) => a.startsWith("close_entry")), JSON.stringify(r1.actions));
  assert.ok(net.sent.length >= 2, "close transactions were sent");
  // The round account disappears once every child is closed: it is not stepped again.
  W.f.map.delete(key.toBase58());
  const r2: any = await sweepClosures(d);
  assert.deepEqual(r2, { closed: ["11"] });
  assert.equal(await sweepClosures(d), null);
  const arch = (await db.query(`select round_id::int id, commitment from round_archive where cluster=$1`, [k.cluster])).rows;
  assert.deepEqual(arch, [{ id: 11, commitment: "confirmed" }], "archived before closing; no finalized reader here, so labelled confirmed");
  const q = (await db.query(`select round_id::int id, state from round_cleanup where cluster=$1 order by 1`, [k.cluster])).rows;
  assert.deepEqual(q, [{ id: 10, state: "done" }, { id: 11, state: "done" }], "the queue is durable: both rounds are recorded done");
});

test("idle sweep: a restart right after publication still reclaims (queue survives the process)", { skip: !hasDb }, async () => {
  const payer = Keypair.generate();
  const w = Keypair.generate().publicKey;
  const W = world({ rules: launchProfile(), admissionSigner: payer.publicKey, nextRoundId: 31n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 9_000n } });
  const key = W.pdas.round(30n);
  W.f.set(key, encodeRound({ status: "CANCELLED", flags: ["COMPLETED"], roundId: 30n, officialRound: 9n, rulesHash: W.hash, roster: [w], rentPayer: payer.publicKey, masks: { funded: 0b1, market: 0b1, release: 0b1, resolved: 0b1, no_deploy: 0b1 } }));
  W.f.set(W.pdas.entry(key, w), encodeEntry({ seat: 0, wallet: w, round: key }));
  const k = { cluster: "c-restart", programId: W.pdas.programId.toBase58() };
  // Publication queued the round; the process then died before any sweep ran.
  await enqueueCleanup(db, k, 30n, "completed");
  const net = new FakeNet();
  const fresh = { db, key: k, reader: new CoreReader(W.f), keeper: new Keeper(db, new CoreReader(W.f), net as any, { cluster: k.cluster, programId: W.pdas.programId, payer, confirmMs: 50 }) } as any;
  const r: any = await sweepClosures(fresh);
  assert.equal(r.round, "30");
  assert.ok(r.actions.some((a: string) => a.startsWith("close_entry")));
});

test("idle sweep: a round nothing can close is marked blocked and alerted, not retried forever", { skip: !hasDb }, async () => {
  const payer = Keypair.generate();
  const w = Keypair.generate().publicKey;
  const W = world({ rules: launchProfile(), admissionSigner: payer.publicKey, nextRoundId: 41n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 9_000n } });
  const key = W.pdas.round(40n);
  // A record still delegated but never scheduled (t_end 0): no seal is possible.
  W.f.set(key, encodeRound({ status: "CANCELLED", flags: ["COMPLETED"], roundId: 40n, officialRound: 9n, rulesHash: W.hash, roster: [w], rentPayer: payer.publicKey, masks: { funded: 0b1, market: 0b1, release: 0b1, resolved: 0b1, no_deploy: 0b1, closed: 0b1 } }));
  W.f.set(W.pdas.shot(key, w), new Uint8Array(250), new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh"));
  const k = { cluster: "c-blocked", programId: W.pdas.programId.toBase58() };
  await enqueueCleanup(db, k, 40n, "completed");
  const d = { db, key: k, reader: new CoreReader(W.f), keeper: new Keeper(db, new CoreReader(W.f), new FakeNet() as any, { cluster: k.cluster, programId: W.pdas.programId, payer, confirmMs: 50 }) } as any;
  await sweepClosures(d);
  const row = (await db.query(`select state from round_cleanup where cluster=$1`, [k.cluster])).rows[0];
  assert.equal(row.state, "blocked");
  assert.equal((await db.query(`select count(*)::int n from alerts where kind='cleanup_blocked'`)).rows[0].n >= 1, true);
});

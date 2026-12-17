// Rent reclaim: an idle worker steps finished rounds through the planner's
// close actions; a round whose account is gone is remembered as closed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { CoreReader, launchProfile } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world } from "@orbshot/sdk/v2/testkit";
import type { Db } from "../src/db.ts";
import { Keeper } from "../src/v2/keeper.ts";
import { sweepClosures } from "../src/v2/scheduler.ts";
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
});

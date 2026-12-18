// T20: restart after a sent-but-unconfirmed transaction. A fake network
// lets us stop at every point of the send path and prove that recovery
// never sends a second transaction while the first could still land.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import type { Db } from "../src/db.ts";
import { lease, release, syncJobs, type Job } from "../src/jobs.ts";
import { Sender, type Net } from "../src/tx.ts";
import { hasDb, testDb } from "./helpers.ts";

class FakeNet {
  height = 100;
  sent: string[] = [];
  landed = new Map<string, { err: unknown }>();
  failSend: string | null = null;
  async getLatestBlockhash() {
    return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: this.height + 150 };
  }
  async sendRawTransaction(raw: Buffer) {
    if (this.failSend) throw new Error(this.failSend);
    const sig = anchor.utils.bytes.bs58.encode(Transaction.from(raw).signature!);
    this.sent.push(sig);
    return sig;
  }
  async getSignatureStatuses(sigs: string[]) {
    return {
      context: { slot: 1 },
      value: sigs.map((s) => {
        const l = this.landed.get(s);
        return l ? { slot: 1, confirmations: null, err: l.err, confirmationStatus: "confirmed" as const } : null;
      }),
    };
  }
  async getBlockHeight() {
    return this.height;
  }
}

let db: Db;
const payer = Keypair.generate();
const ix = () => SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });

before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

async function oneJob(round: string, kind = "seal_lobby"): Promise<Job> {
  await syncJobs(db, round, [{ kind: kind as any }]);
  const [j] = await lease(db, "w1", 10, round);
  assert.ok(j, "job leased");
  return j!;
}

test("signature is persisted and linked to the job before the network sees it", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const net = new FakeNet();
  net.failSend = "socket hang up"; // the send itself never happens
  const s = new Sender(db, net as unknown as Net, "base");
  const job = await oneJob("R-persist");
  await assert.rejects(s.send({ jobId: job.id, round: "R-persist", action: "seal_lobby", ixs: [ix()], payer }));
  const row = (await db.query("select tx_sig from jobs where id = $1", [job.id])).rows[0];
  const att = (await db.query("select status from tx_attempts where signature = $1", [row.tx_sig])).rows[0];
  assert.ok(row.tx_sig, "signature linked before sending");
  assert.equal(att.status, "failed");
});

test("crash after send: no resend while the signature can still land", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const net = new FakeNet();
  const s = new Sender(db, net as unknown as Net, "base");
  const job = await oneJob("R-crash");
  const sig = await s.send({ jobId: job.id, round: "R-crash", action: "seal_lobby", ixs: [ix()], payer });
  // -- process dies here: lease never released --

  // Restart: the expired lease makes the job leasable again, with its signature.
  await db.query("update jobs set lease_until = now() - interval '1 second' where id = $1", [job.id]);
  const [again] = await lease(db, "w2", 10, "R-crash");
  assert.equal(again!.tx_sig, sig, "recovered job still holds the in-flight signature");
  const s2 = new Sender(db, net as unknown as Net, "base");
  assert.equal(await s2.status(sig), "pending", "unknown but blockhash still valid");
  assert.equal(net.sent.length, 1, "nothing resent while pending");

  // It lands: confirmed, still exactly one transaction.
  net.landed.set(sig, { err: null });
  assert.equal(await s2.status(sig), "confirmed");
  assert.equal(net.sent.length, 1);
  await release(db, again!, "w2", { state: "sent" });
});

test("crash after send, transaction dropped: resend only after expiry", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const net = new FakeNet();
  const s = new Sender(db, net as unknown as Net, "base");
  const job = await oneJob("R-drop");
  const sig = await s.send({ jobId: job.id, round: "R-drop", action: "seal_lobby", ixs: [ix()], payer });
  assert.equal(await s.status(sig), "pending");
  net.height += 151; // past lastValidBlockHeight: it can never land now
  assert.equal(await s.status(sig), "expired");
  const sig2 = await s.send({ jobId: job.id, round: "R-drop", action: "seal_lobby", ixs: [ix()], payer });
  assert.notEqual(sig2, sig);
  const heights = (await db.query("select last_valid_height from tx_attempts where round_pubkey = 'R-drop' order by created_at")).rows;
  assert.ok(Number(heights[1].last_valid_height) > Number(heights[0].last_valid_height), "the retry uses a fresh blockhash, not the cached one");
  assert.equal(net.sent.length, 2, "exactly one resend, after expiry");
  const attempts = (await db.query("select status from tx_attempts where round_pubkey = 'R-drop' order by created_at")).rows;
  assert.deepEqual(attempts.map((r) => r.status), ["expired", "sent"]);
});

test("dropped but still valid: the same signed bytes are re-broadcast, never a new transaction", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const net = new FakeNet();
  const s = new Sender(db, net as unknown as Net, "base");
  const job = await oneJob("R-rebroadcast");
  const sig = await s.send({ jobId: job.id, round: "R-rebroadcast", action: "delegate_shot", ixs: [ix()], payer });
  assert.equal(await s.status(sig), "pending");
  assert.equal(await s.rebroadcast(sig), true);
  assert.equal(await s.rebroadcast(sig), true);
  assert.deepEqual(net.sent, [sig, sig, sig], "identical signature every time: it can land at most once");
  // Lands: nothing more is re-broadcast.
  net.landed.set(sig, { err: null });
  assert.equal(await s.status(sig), "confirmed");
  assert.equal(await s.rebroadcast(sig), false);
  // A second attempt that never lands: no re-broadcast once its blockhash expired.
  const job2 = await oneJob("R-rebroadcast-2");
  const sig2 = await s.send({ jobId: job2.id, round: "R-rebroadcast-2", action: "delegate_shot", ixs: [ix()], payer });
  net.height += 151;
  assert.equal(await s.rebroadcast(sig2), false);
  assert.equal(net.sent.filter((x) => x === sig2).length, 1);
  const row = (await db.query("select broadcasts from tx_attempts where signature = $1", [sig])).rows[0];
  assert.equal(row.broadcasts, 3);
});

test("jobs: planned opens, unplanned closes, concurrent leases are disjoint", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const round = "R-jobs";
  await syncJobs(db, round, [
    { kind: "claim_for", seat: 0 },
    { kind: "claim_for", seat: 1 },
    { kind: "claim_for", seat: 2 },
  ]);
  await syncJobs(db, round, [
    { kind: "claim_for", seat: 0 },
    { kind: "claim_for", seat: 1 },
    { kind: "claim_for", seat: 2 },
  ]); // idempotent
  assert.equal((await db.query("select count(*)::int as n from jobs where round_pubkey = $1", [round])).rows[0].n, 3);

  const [a, b] = await Promise.all([lease(db, "A", 2, round), lease(db, "B", 2, round)]);
  const ids = [...a, ...b].map((j) => j.id);
  assert.equal(new Set(ids).size, ids.length, "no job leased twice");
  assert.equal(ids.length, 3);

  // Chain shows seat 1 claimed: the planner drops it and its job closes,
  // even while leased; the stale lease can't reopen it.
  await syncJobs(db, round, [
    { kind: "claim_for", seat: 0 },
    { kind: "claim_for", seat: 2 },
  ]);
  const seat1 = (await db.query("select * from jobs where round_pubkey = $1 and seat_key = '1'", [round])).rows[0];
  assert.equal(seat1.state, "done");
  await release(db, { ...seat1, payload: seat1.payload } as Job, seat1.lease_owner ?? "A", { state: "pending" });
  assert.equal((await db.query("select state from jobs where id = $1", [seat1.id])).rows[0].state, "done");

  // Planned again later (e.g. a rollback): reopened with a clean slate.
  await syncJobs(db, round, [{ kind: "claim_for", seat: 1 }]);
  const re = (await db.query("select state, attempts, tx_sig from jobs where id = $1", [seat1.id])).rows[0];
  assert.deepEqual(re, { state: "pending", attempts: 0, tx_sig: null });
});

test("preflight 'Blockhash not found' (lagging RPC node) is retried at once, never left to a backoff", { skip: !hasDb && "no DATABASE_URL" }, async () => {
  const net = new FakeNet();
  let calls = 0;
  const orig = net.sendRawTransaction.bind(net);
  net.sendRawTransaction = async (raw: Buffer) => {
    if (calls++ === 0) throw new Error("Simulation failed. Message: Transaction simulation failed: Blockhash not found. Logs: [].");
    return orig(raw);
  };
  const s = new Sender(db, net as unknown as Net, "base");
  const sig = await s.send({ jobId: null, round: "R-bh", action: "delegate_shot", ixs: [ix()], payer, actionKey: "R-bh:delegate_shot" });
  assert.equal(calls, 2);
  assert.deepEqual(net.sent, [sig], "one signature reached the network");
  const rows = (await db.query("select signature, status from tx_attempts where action_key = 'R-bh:delegate_shot'")).rows;
  assert.equal(rows.length, 1, "same blockhash: identical bytes re-sent, no second attempt row");
  assert.equal(rows[0].status, "sent");
  // A second lagging rejection is a real failure.
  calls = 0;
  net.sendRawTransaction = async () => {
    calls++;
    throw new Error("Transaction simulation failed: Blockhash not found");
  };
  await assert.rejects(s.send({ jobId: null, round: "R-bh2", action: "delegate_shot", ixs: [ix()], payer }), /rejected/);
  assert.equal(calls, 2);
});

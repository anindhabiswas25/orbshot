// T21 (unit part): duplicate ingestion is idempotent; provisional events
// whose transaction never became canonical are rolled back, finalized ones
// promoted. The devnet replay check is in scripts/src/devnet-step6.ts.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import anchor from "@coral-xyz/anchor";
import { Chain, idl, loadConfig } from "../src/chain.ts";
import type { Db } from "../src/db.ts";
import { Indexer, type StatusSource } from "../src/indexer.ts";
import { hasDb, testDb } from "./helpers.ts";

const run = hasDb && !!process.env.SOLANA_RPC_URL;
let db: Db;
let chain: Chain;

before(async () => {
  if (!run) return;
  db = await testDb();
  chain = new Chain(loadConfig());
});
after(async () => db?.end());

/** Program logs carrying one encoded event, as the runtime emits them. */
function logsWith(name: string, data: Record<string, unknown>): string[] {
  const ev = idl.events.find((e: any) => e.name === name);
  // The Program coder camelCases IDL type names.
  const body = (chain.coder.types as any).encode(name[0]!.toLowerCase() + name.slice(1), data) as Buffer;
  const b64 = Buffer.concat([Buffer.from(ev.discriminator), body]).toString("base64");
  const id = chain.cfg.programId.toBase58();
  return [`Program ${id} invoke [1]`, `Program data: ${b64}`, `Program ${id} success`];
}

class FakeStatuses implements Partial<StatusSource> {
  constructor(private s: Record<string, "finalized" | "confirmed" | null>) {}
  getSlot = (async () => 1_000) as any;
  getSignatureStatuses = (async (sigs: string[]) => ({
    context: { slot: 1_000 },
    value: sigs.map((sig) => {
      const st = this.s[sig];
      return st ? { slot: 10, confirmations: null, err: null, confirmationStatus: st } : null;
    }),
  })) as any;
}

test("events: duplicate ingestion stores each event once", { skip: !run && "needs DATABASE_URL and SOLANA_RPC_URL" }, async () => {
  const ix = new Indexer(db, chain);
  const logs = logsWith("RoundReady", { version: 1, roundId: new anchor.BN(7) });
  assert.equal(await ix.ingest("sigA", 10, null, logs), 1);
  assert.equal(await ix.ingest("sigA", 10, null, logs), 0, "replay is a no-op");
  const row = (await db.query("select type, data, commitment from chain_events where signature = 'sigA'")).rows[0];
  assert.deepEqual(row, { type: "roundReady", data: { version: 1, roundId: "7" }, commitment: "confirmed" });
  assert.ok(ix.touched.has(chain.roundPda(7n).toBase58()), "round marked for re-projection");
});

test("finality: promote canonical, roll back vanished provisional rows", { skip: !run && "needs DATABASE_URL and SOLANA_RPC_URL" }, async () => {
  const logs = logsWith("RoundReady", { version: 1, roundId: new anchor.BN(8) });
  const ix = new Indexer(db, chain, new FakeStatuses({ sigA: "finalized", sigKeep: "finalized", sigDropped: null, sigLater: "confirmed" }) as StatusSource);
  await ix.ingest("sigKeep", 10, null, logs);
  await ix.ingest("sigDropped", 11, null, logs);
  await ix.ingest("sigLater", 12, null, logs);
  ix.touched.clear();
  const r = await ix.finality();
  assert.deepEqual(r, { finalized: 2, rolledBack: 1 });
  const rows = (await db.query("select signature, commitment from chain_events where signature like 'sig%' and signature <> 'sigA' order by signature")).rows;
  assert.deepEqual(rows, [
    { signature: "sigKeep", commitment: "finalized" },
    { signature: "sigLater", commitment: "confirmed" },
  ]);
  assert.ok(ix.touched.has(chain.roundPda(8n).toBase58()), "rolled-back round is re-projected from accounts");
});

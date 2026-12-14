// T21 replay check. For the given rounds:
//   1. snapshot the live projection (rounds, entries, snapshots, event counts);
//   2. wipe events, projection and cursor; re-index all program history;
//   3. require replay == live projection == a fresh chain account read.
// Also prints the tx_attempts summary per (action, seat) for T20 review.
//   tsx src/replay.ts <round> [<round>...]
import { PublicKey } from "@solana/web3.js";
import { Chain, loadConfig } from "./chain.ts";
import { connect, json, type Db } from "./db.ts";
import { Indexer } from "./indexer.ts";

const rounds = process.argv.slice(2);
if (!rounds.length) throw new Error("usage: replay <round>...");

const VOLATILE = new Set(["updated_at", "last_slot", "commitment", "finalized_phase", "finalized_slot"]);
const strip = (rows: any[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !VOLATILE.has(k))));

async function snapshot(db: Db) {
  const q = async (sql: string) => strip((await db.query(sql, [rounds])).rows);
  return {
    rounds: await q("select * from rounds where round_pubkey = any($1) order by round_pubkey"),
    entries: await q("select * from entries where round_pubkey = any($1) order by round_pubkey, seat"),
    snapshots: await q("select * from snapshots where round_pubkey = any($1) order by round_pubkey, kind"),
    events: (
      await db.query(
        `select type, count(*)::int as n from chain_events
         where (data->>'roundId') in (select round_id::text from rounds where round_pubkey = any($1))
         group by type order by type`,
        [rounds],
      )
    ).rows,
  };
}

const cfg = loadConfig();
const db = connect();
const chain = new Chain(cfg);
const indexer = new Indexer(db, chain);

const attempts = (
  await db.query(
    `select t.action, coalesce(j.seat_key, '-') as seat, t.status, count(*)::int as n
     from tx_attempts t left join jobs j on j.id = t.job_id
     where t.round_pubkey = any($1) group by 1, 2, 3 order by 1, 2, 3`,
    [rounds],
  )
).rows;

// The worker may stop before its 3 s indexer loop reaches the last
// transaction: catch the live index up to head the same way the loop does.
const catchUp = await indexer.backfill();
await indexer.projectTouched(rounds);
const live = await snapshot(db);
await db.query("truncate chain_events, entries, snapshots, rounds cascade");
await db.query("delete from index_cursors where source = $1", [indexer.source]);
const start = Date.now();
const events = await indexer.backfill(100);
const all = (await chain.allRounds()).map((r) => r.pubkey.toBase58());
await indexer.projectTouched(all);
const replayed = await snapshot(db);

// Fresh chain read, independent of the indexer's own projection code path.
const chainView = [];
for (const k of rounds) {
  const read = (await chain.readRound(new PublicKey(k), "confirmed"))!;
  const r = read.round;
  chainView.push({
    round_pubkey: k,
    phase: Object.keys(r.status)[0],
    gross: r.grossDeposits.toString(),
    claimed: r.claimedTotal.toString(),
    valid_bitmap: String(r.validBitmap),
    winner_bitmap: String(r.winnerBitmap),
    vault_closed: !read.vault,
    entries: read.entries.map((e: any) => ({ claimed: e.claimed, claimed_lamports: e.claimedLamports.toString() })),
  });
}
const fromDb = replayed.rounds.map((r: any) => ({
  round_pubkey: r.round_pubkey,
  phase: r.phase,
  gross: r.gross,
  claimed: r.claimed,
  valid_bitmap: r.valid_bitmap,
  winner_bitmap: r.winner_bitmap,
  vault_closed: r.vault_closed,
  entries: replayed.entries
    .filter((e: any) => e.round_pubkey === r.round_pubkey)
    .map((e: any) => ({ claimed: e.claimed, claimed_lamports: e.claimed_lamports })),
}));

const sameAsLive = json(live) === json(replayed);
const sameAsChain = json(fromDb) === json(chainView);
console.log(
  json({
    liveCatchUpEvents: catchUp,
    replay: { events, ms: Date.now() - start, roundsProjected: all.length },
    sameAsLive,
    sameAsChain,
    eventCounts: replayed.events,
    txAttempts: attempts,
    ...(sameAsLive ? {} : { live, replayed }),
    ...(sameAsChain ? {} : { fromDb, chainView }),
  }),
);
await db.end();
process.exitCode = sameAsLive && sameAsChain ? 0 : 1;

// /metrics: state gauges computed from the DB (and a stubbed chain), the
// in-process counters, and no wallet/cell labels.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Chain } from "../src/chain.ts";
import type { Db } from "../src/db.ts";
import { actionFailures, registerStateMetrics, serveMetrics, txSent, vaultDiscrepancy } from "../src/metrics.ts";
import { hasDb, testDb } from "./helpers.ts";

let db: Db;
before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

const round = (id: number, phase: string, o: Record<string, unknown> = {}) => {
  const r: Record<string, unknown> = {
    round_pubkey: Keypair.generate().publicKey.toBase58(), round_id: id, phase, cancel_reason: null, rules_version: 2, rules_hash: "00",
    entry_lamports: 100_000_000, min_players: 3, max_players: 20, entry_count: 3, lobby_deadline: 0, prep_deadline: null,
    t0: null, t_end: null, settle_deadline: null, ready: false, valid_bitmap: 0, winner_bitmap: 0, vault: "v", vault_closed: false,
    gross: 300_000_000, claimed: 0, refund_liability: 0, prize_liability: 0, last_slot: 1, commitment: "confirmed", ...o,
  };
  const cols = Object.keys(r);
  return db.query(`insert into rounds (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`, Object.values(r));
};

test("state gauges, counters and no private labels", { skip: !hasDb }, async () => {
  const now = Math.floor(Date.now() / 1000);
  await round(1, "finalized", { prize_liability: 300_000_000, claimed: 150_000_000, t_end: now - 100 });
  await round(0, "cancelled", { cancel_reason: 6034, refund_liability: 300_000_000, claimed: 300_000_000, vault_closed: true });
  await round(3, "open", { lobby_deadline: now - 600 }); // abandoned lobby: overdue
  for (const [type, t] of [["pairRequested", now - 160], ["pairSelected", now - 157], ["roundScheduled", now - 150], ["roundReady", now - 140], ["roundFinalized", now - 87]] as const)
    await db.query(
      `insert into chain_events (cluster, signature, event_index, slot, block_time, type, data, commitment)
       values ('devnet', $1, 0, 1, $2, $3, '{"roundId":"1"}', 'confirmed')`,
      [Keypair.generate().publicKey.toBase58(), t, type],
    );
  await db.query("insert into index_cursors (source, last_slot) values ('base', 990)");
  await db.query("insert into alerts (kind, severity, message) values ('pyth_auth', 'critical', 'x')");

  const keeper = Keypair.generate();
  const chain = {
    conn: { getBalance: async () => 42 },
    cfg: { keeper, sponsor: Keypair.generate() },
  } as unknown as Chain;
  registerStateMetrics(db, chain);
  txSent.inc({ action: "claim_for", layer: "base" });
  actionFailures.inc({ action: "submit_open" });
  vaultDiscrepancy.set({ round_id: "1" }, 0);

  const server = serveMetrics(0);
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  server.close();
  const has = (line: string) => assert.ok(text.split("\n").includes(line), `missing: ${line}`);

  has('orbshot_rounds{phase="finalized",cancel_reason=""} 1');
  has('orbshot_rounds{phase="cancelled",cancel_reason="6034"} 1');
  has("orbshot_rounds_overdue 1");
  has("orbshot_pending_liability_lamports 150000000");
  has('orbshot_open_alerts{kind="pyth_auth",severity="critical"} 1');
  assert.match(text, /^orbshot_index_staleness_seconds \d/m);
  has('orbshot_balance_lamports{key="keeper"} 42');
  has('orbshot_last_round_seconds{stage="vrf"} 3');
  has('orbshot_last_round_seconds{stage="ready"} 10');
  has('orbshot_last_round_seconds{stage="terminal"} 13');
  has('orbshot_tx_sent_total{action="claim_for",layer="base"} 1');
  has('orbshot_action_failures_total{action="submit_open"} 1');
  has('orbshot_vault_discrepancy_lamports{round_id="1"} 0');
  assert.ok(!text.includes(keeper.publicKey.toBase58()), "no keys or wallets in labels");
  assert.ok(!/cells|wallet|session/.test(text.split("\n").filter((l) => l.startsWith("orbshot_") && !l.startsWith("orbshot_worker_")).join("\n")));
});

test("finished rounds: scoped alerts resolved, leftover jobs retired; others untouched", { skip: !hasDb }, async () => {
  const { finishRounds } = await import("../src/db.ts");
  await db.query(
    `insert into alerts (kind, severity, round_pubkey, message) values
       ('stuck_submit_open', 'warning', 'done-round', 'x'), ('stuck_delegation', 'warning', 'live-round', 'x'),
       ('vault_missing', 'critical', 'done-round', 'x'), ('liability_mismatch', 'critical', 'done-round', 'x')`,
  );
  await db.query(
    `insert into jobs (round_pubkey, action, seat_key, payload, state) values
       ('done-round', 'close_vault', '-', '{}', 'pending'), ('live-round', 'close_vault', '-', '{}', 'pending')`,
  );
  await finishRounds(db, ["done-round"]);
  const open = (await db.query("select kind, round_pubkey from alerts where resolved_at is null and round_pubkey is not null order by kind")).rows;
  // Accounting alerts on the finished round are never auto-resolved.
  assert.deepEqual(open.map((r) => [r.kind, r.round_pubkey]), [
    ["liability_mismatch", "done-round"],
    ["stuck_delegation", "live-round"],
    ["vault_missing", "done-round"],
  ]);
  const jobs = (await db.query("select round_pubkey, state from jobs where action = 'close_vault' order by round_pubkey")).rows;
  assert.deepEqual(jobs.map((j) => [j.round_pubkey, j.state]), [["done-round", "done"], ["live-round", "pending"]]);
});

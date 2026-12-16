// v2 /metrics: arena, lease, outstanding actions, unresolved liabilities and
// unreplicated proofs, all read at scrape time and scoped to one deployment.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Db } from "../src/db.ts";
import { registry } from "../src/metrics.ts";
import { registerV2Metrics, ticks } from "../src/v2/metrics.ts";
import { hasDb, testDb } from "./helpers.ts";

let db: Db;
before(async () => {
  if (hasDb) db = await testDb();
});
after(async () => db?.end());

const value = (text: string, line: string) => {
  const m = text.split("\n").find((l) => l.startsWith(line + " "));
  return m === undefined ? undefined : Number(m.slice(line.length + 1));
};

test("v2 gauges reflect the deployment's tables only", { skip: !hasDb }, async () => {
  const key = { cluster: "c-metrics", programId: "P1" };
  await db.query(`insert into arena_state (cluster, program_id, epoch, leader, lease_until, phase, blocking_reason) values ($1, $2, 7, 'w1', now() + interval '20 seconds', 'awaiting_ore', 'ore_round_open')`, [key.cluster, key.programId]);
  for (const [prog, step, seat, attempts] of [["P1", "checkpoint", 0, 3], ["P1", "checkpoint", 1, 9], ["P1", "claim_for", 2, 1], ["OTHER", "checkpoint", 0, 50]] as const)
    await db.query(`insert into recovery_status (cluster, program_id, round_id, step, seat, attempts) values ($1, $2, 4, $3, $4, $5)`, [key.cluster, prog, step, seat, attempts]);
  await db.query(`insert into recovery_status (cluster, program_id, round_id, step, seat, attempts, outstanding) values ($1, 'P1', 3, 'claim_ore', 0, 2, false)`, [key.cluster]);
  for (const [w, c, resolved] of [["a", "mining_sol", false], ["b", "mining_sol", false], ["a", "ore", false], ["c", "market", true]] as const)
    await db.query(`insert into settlement_components (cluster, program_id, round_id, wallet, component, resolved) values ($1, 'P1', 4, $2, $3, $4)`, [key.cluster, w, c, resolved]);
  await db.query(`insert into proof_refs (cluster, program_id, round_id, kind, sha256) values ($1, 'P1', 4, 'snapshot_open', $2), ($1, 'P1', 4, 'snapshot_close', $3)`, [key.cluster, "a".repeat(64), "b".repeat(64)]);
  await db.query(`update proof_refs set replicated = true where kind = 'snapshot_open'`);

  registerV2Metrics(db, key);
  ticks.inc({ outcome: "waiting" });
  const text = await registry.metrics();

  assert.equal(value(text, `orbshot_v2_arena_phase{phase="awaiting_ore",blocking_reason="ore_round_open"}`), 1);
  assert.equal(value(text, "orbshot_v2_leader_epoch"), 7);
  const lease = value(text, "orbshot_v2_leader_lease_remaining_seconds")!;
  assert.ok(lease > 0 && lease <= 20, `lease ${lease}`);
  assert.equal(value(text, `orbshot_v2_recovery_outstanding{step="checkpoint"}`), 2, "other program's rows excluded");
  assert.equal(value(text, `orbshot_v2_recovery_max_attempts{step="checkpoint"}`), 9);
  assert.equal(value(text, `orbshot_v2_recovery_outstanding{step="claim_ore"}`), undefined, "resolved actions not counted");
  assert.equal(value(text, `orbshot_v2_unresolved_settlement_components{component="mining_sol"}`), 2);
  assert.equal(value(text, `orbshot_v2_unresolved_settlement_components{component="market"}`), undefined);
  assert.equal(value(text, "orbshot_v2_proof_refs_unreplicated"), 1);
  assert.equal(value(text, `orbshot_v2_scheduler_ticks_total{outcome="waiting"}`), 1);
  assert.ok(!/wallet=/.test(text), "no wallet labels");
});

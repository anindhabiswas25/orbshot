// Publisher against Postgres: market_latest upsert, the NOTIFY payload the
// API's stream hub consumes, per-round seq, and the > 2 s stale alert.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { migrate } from "../../worker/src/db.ts";
import { connect, type Db } from "../src/db.ts";
import type { MarketTick } from "../src/orb.ts";
import { Publisher, STALE_ALERT_MS } from "../src/publish.ts";

const skip = !process.env.DATABASE_URL && "needs DATABASE_URL";
let db: Db;

before(async () => {
  if (skip) return;
  const base = new URL(process.env.DATABASE_URL!);
  const name = `${base.pathname.slice(1)}_gw_test`;
  const admin = new pg.Client({ connectionString: base.toString() });
  await admin.connect();
  if (!(await admin.query("select 1 from pg_database where datname = $1", [name])).rowCount) await admin.query(`create database "${name}"`);
  await admin.end();
  base.pathname = `/${name}`;
  db = connect(base.toString());
  await migrate(db);
  await db.query("truncate market_latest, alerts");
});
after(async () => db?.end());

const axis = (asset_id: number, mantissa: string) => ({
  asset_id, symbol: "BTC", mantissa, exponent: -8, coordinate: "0", return_ppb: "0", cell_step_ppb: "200000",
  source_slot: null, source_timestamp_us: "1000", source_age_ms: 0, received_ms: "1", age_ms: 0,
});
const tick = (m: string): MarketTick => ({
  schema_version: 2, x: axis(1, m), y: axis(3, "100"), quality: "LIVE", quality_reasons: [], source: "pyth_pro", baseline_proven: true,
  baseline_evidence_hash: null, coordinate_status: "indicative", pair_skew_ms: 0, observed_at_ms: "1", phase: "active",
});

test("publish: latest row, NOTIFY payload and per-round seq", { skip }, async () => {
  const listener = await db.connect();
  const got: any[] = [];
  listener.on("notification", (n) => n.channel === "orb_market" && got.push(JSON.parse(n.payload!)));
  await listener.query("LISTEN orb_market");
  try {
    const p = new Publisher(db);
    assert.equal(await p.publish("R1", "1", tick("10")), 1n);
    assert.equal(await p.publish("R1", "1", tick("11")), 2n);
    assert.equal(await p.publish("R2", "2", tick("12")), 1n);
    const row = (await db.query("select epoch, seq, tick from market_latest where round_pubkey = 'R1'")).rows[0];
    assert.deepEqual(row, { epoch: p.epoch, seq: "2", tick: tick("11") });
    for (let i = 0; i < 50 && got.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(got, [{ round_id: "1", tick: tick("10") }, { round_id: "1", tick: tick("11") }, { round_id: "2", tick: tick("12") }]);
  } finally {
    await listener.query("UNLISTEN orb_market");
    listener.release();
  }
});

test("health: market_stale after 2 s mid-round, once, resolved on recovery", { skip }, async () => {
  const p = new Publisher(db);
  const open = async () => (await db.query("select severity from alerts where kind = 'market_stale' and round_pubkey = 'R9' and resolved_at is null")).rows;
  await p.health("R9", { quality: "STALE", phase: "pre_start" }, 0);
  await p.health("R9", { quality: "STALE", phase: "pre_start" }, 10_000);
  assert.equal((await open()).length, 0, "only during active/locked");

  await p.health("R9", { quality: "STALE", phase: "active" }, 20_000);
  await p.health("R9", { quality: "UNAVAILABLE", phase: "active" }, 20_000 + STALE_ALERT_MS - 1);
  assert.equal((await open()).length, 0);
  await p.health("R9", { quality: "STALE", phase: "locked" }, 20_000 + STALE_ALERT_MS);
  await p.health("R9", { quality: "STALE", phase: "locked" }, 30_000);
  assert.deepEqual(await open(), [{ severity: "warning" }]);

  await p.health("R9", { quality: "LIVE", phase: "locked" }, 31_000);
  assert.equal((await open()).length, 0);
});

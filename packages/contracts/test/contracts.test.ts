import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

const dir = new URL("../schemas/", import.meta.url);
const ajv = new Ajv2020({ strict: true, allErrors: true });
for (const f of readdirSync(dir)) ajv.addSchema(JSON.parse(readFileSync(new URL(f, dir), "utf8")));
const v = (ref: string) => ajv.getSchema(`https://orbshot.dev/schemas/${ref}`)!;

test("all schemas compile and refs resolve", () => {
  for (const f of readdirSync(dir)) {
    const s = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
    for (const name of Object.keys(s.$defs)) assert.ok(v(`${f}#/$defs/${name}`), `${f}#${name}`);
  }
});

test("PRD §12.2 example round response validates", () => {
  const example = {
    data: {
      round_id: "42", status: "ACTIVE", network: "devnet",
      entry_lamports: "100000000", gross_lamports: "400000000",
      participant_count: 4, min_players: 3, max_players: 20,
      grid_size: 9, max_shots: 2,
      asset_x: { symbol: "BTC/USD", cell_step_ppb: "200000" },
      asset_y: { symbol: "SOL/USD", cell_step_ppb: "500000" },
      t0_unix_s: "1797206400", lock_unix_s: "1797206412",
      end_unix_s: "1797206418", settle_deadline_unix_s: "1797206538",
      market_quality: "LIVE", platform_fee_bps: 0,
    },
    meta: { request_id: "example", as_of_slot: "123", commitment: "confirmed", stale: false },
  };
  const round = v("domain.schema.json#/$defs/RoundSummary");
  assert.ok(round(example.data), JSON.stringify(round.errors));
  assert.ok(v("common.schema.json#/$defs/Meta")(example.meta));
});

test("money fields must be decimal strings, not numbers", () => {
  const u64 = v("common.schema.json#/$defs/U64String");
  assert.ok(u64("100000000"));
  for (const bad of [100000000, "-1", "01", "1.5", "123456789012345678901"]) assert.equal(u64(bad), false, String(bad));
});

test("fixture rules validate as the RulesConfig wire form", () => {
  const vectors = JSON.parse(readFileSync(new URL("../../../fixtures/scoring_vectors.json", import.meta.url), "utf8"));
  const rules = v("domain.schema.json#/$defs/RulesConfig");
  for (const { rules: r } of vectors.config_hash) {
    const wire = {
      ...r,
      entry_lamports: String(r.entry_lamports),
      max_staleness_us: String(r.max_staleness_us),
      max_price_mantissa: String(r.max_price_mantissa),
      max_abs_return_ppb: String(r.max_abs_return_ppb),
      assets: r.assets.map((a: any) => ({ ...a, cell_step_ppb: String(a.cell_step_ppb) })),
    };
    assert.ok(rules(wire), JSON.stringify(rules.errors));
  }
});

test("WebSocket envelopes", () => {
  const ev = v("ws.schema.json#/$defs/ServerEvent");
  const axis = (asset_id: number, mantissa: string, coordinate: string | null) => ({
    asset_id, mantissa, exponent: -8, coordinate, source_slot: "1327331523", source_timestamp_us: null, received_ms: "1797206401000", age_ms: 40,
  });
  const tick = {
    version: 1, type: "market.tick", round_id: "42", epoch: "e1", seq: "7", server_time_ms: "1797206401000", commitment: "confirmed",
    data: { x: axis(1, "10000000000000", "-250000"), y: axis(3, "15000000000", "1200000"), quality: "LIVE", baseline_proven: true, phase: "active" },
  };
  assert.ok(ev(tick), JSON.stringify(ev.errors));
  assert.equal(ev({ ...tick, data: { ...tick.data, cells: [40] } }), false, "extra fields such as cells are rejected");
  const synthesized = { ...tick, data: { ...tick.data, x: { ...tick.data.x, source_timestamp_us: "1797206401000000" } } };
  assert.equal(ev(synthesized), false, "no synthesized source timestamp");
  const hb = { ...tick, type: "heartbeat", round_id: null, data: {} };
  assert.ok(ev(hb), JSON.stringify(ev.errors));
  assert.equal(ev({ ...hb, data: { shots: 2 } }), false, "heartbeat carries nothing");
  assert.equal(ev({ ...tick, type: "roster.changed", data: { participant_count: 3, wallets: [], shot_counts: [1, 2, 0] } }), false, "no opponent shot counts");
  assert.ok(v("ws.schema.json#/$defs/ClientMessage")({ type: "subscribe", round_id: "42", after_seq: "0" }));
});

test("openapi.json is generated and current", () => {
  execFileSync(process.execPath, ["--import", "tsx", new URL("../scripts/build-openapi.ts", import.meta.url).pathname, "--check"], { stdio: "inherit" });
  const doc = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
  assert.equal(doc.openapi, "3.1.0");
  for (const [path, ops] of Object.entries<any>(doc.paths)) {
    for (const op of Object.values<any>(ops)) {
      assert.ok(op.responses["400"], `${path} has error shape`);
      for (const p of op.parameters ?? []) if (p.in === "path") assert.ok(path.includes(`{${p.name}}`));
    }
  }
});

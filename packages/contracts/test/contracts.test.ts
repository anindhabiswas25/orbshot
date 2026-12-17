import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const dir = new URL("../schemas/", import.meta.url);
const ajv = new Ajv2020({ strict: true, allErrors: true });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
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
    asset_id, symbol: asset_id === 1 ? "BTC" : "SOL", mantissa, exponent: -8, coordinate, return_ppb: coordinate === null ? null : "-50000",
    cell_step_ppb: "200000", source_slot: null, source_timestamp_us: "1797206400800000", source_age_ms: 200, received_ms: "1797206401000", age_ms: 40,
  });
  const live = {
    schema_version: 2, x: axis(1, "10000000000000", "-250000"), y: axis(3, "15000000000", "1200000"), quality: "LIVE", quality_reasons: [],
    source: "pyth_pro", baseline_proven: true, baseline_evidence_hash: "ab".repeat(32), coordinate_status: "indicative", pair_skew_ms: 0,
    observed_at_ms: "1797206401000", phase: "active",
  };
  const tick = {
    version: 1, type: "market.tick", round_id: "42", epoch: "e1", seq: "7", server_time_ms: "1797206401000", commitment: "confirmed", data: live,
  };
  const ok = (data: object, why: string) => assert.ok(ev({ ...tick, data }), `${why}: ${JSON.stringify(ev.errors)}`);
  const bad = (data: object, why: string) => assert.equal(ev({ ...tick, data }), false, why);
  ok(live, "LIVE tick");
  bad({ ...live, cells: [40] }, "extra fields such as cells are rejected");

  // ER source: no source time, never LIVE.
  const erAxis = (a: any) => ({ ...a, source_slot: "1327331523", source_timestamp_us: null, source_age_ms: null });
  const er = { ...live, source: "magicblock_er", quality: "INDICATIVE", quality_reasons: ["no_source_timestamp"], x: erAxis(live.x), y: erAxis(live.y), pair_skew_ms: null };
  ok(er, "INDICATIVE ER tick");
  bad({ ...er, x: { ...er.x, source_timestamp_us: "1797206401000000" } }, "no synthesized source timestamp on an ER tick");
  bad({ ...er, quality: "LIVE", quality_reasons: [] }, "ER data is never LIVE");
  bad({ ...live, x: { ...live.x, source_timestamp_us: null, source_age_ms: null } }, "LIVE needs a source time");

  // No coordinate until the opening is verified.
  const pendingAxis = (a: any) => ({ ...a, coordinate: null, return_ppb: null });
  const pending = {
    ...live, quality: "BASELINE_PENDING", quality_reasons: ["baseline_not_verified"], baseline_proven: false, baseline_evidence_hash: null,
    coordinate_status: "unavailable", x: pendingAxis(live.x), y: pendingAxis(live.y),
  };
  ok(pending, "BASELINE_PENDING tick");
  bad({ ...pending, x: live.x }, "no provisional coordinate");
  bad({ ...pending, coordinate_status: "indicative" }, "pending is never an indicative coordinate");

  // verified_close only with VERIFIED_CLOSE from the signed close.
  const closeAxis = (a: any) => ({ ...a, source_timestamp_us: "1797206418000000", source_age_ms: null });
  const closed = {
    ...live, quality: "VERIFIED_CLOSE", source: "signed_close", coordinate_status: "verified_close", phase: "ended",
    x: closeAxis(live.x), y: closeAxis(live.y),
  };
  ok(closed, "VERIFIED_CLOSE tick");
  bad({ ...live, coordinate_status: "verified_close" }, "a live value is never a verified close");
  bad({ ...closed, quality: "VERIFYING_RESULT", quality_reasons: ["awaiting_close_evidence"] }, "VERIFYING_RESULT is not verified_close");
  ok({ ...live, quality: "VERIFYING_RESULT", quality_reasons: ["awaiting_close_evidence"], phase: "ended" }, "frozen indicative while verifying");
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

// ------------------------------------------------------------ ORB-ENG-004 /v2

test("openapi-v2.json and v2 schemas are generated and current", () => {
  execFileSync(process.execPath, ["--import", "tsx", new URL("../scripts/build-openapi-v2.ts", import.meta.url).pathname, "--check"], { stdio: "inherit" });
});

test("every /v2 route the API registers is documented, and nothing undocumented is claimed", () => {
  const src = readFileSync(new URL("../../../services/api/src/v2.ts", import.meta.url), "utf8");
  const registered = new Set<string>();
  for (const m of src.matchAll(/app\.(get|post|delete)\("(\/v2\/[^"]+)"/g)) registered.add(`${m[1]} ${m[2]!.replace(/:(\w+)/g, "{$1}")}`);
  const tx = src.match(/const RECOVERY[^{]*\{([^}]+)\}/)![1]!;
  for (const m of tx.matchAll(/"?([a-z-]+)"?:\s*\[/g)) registered.add(`post /v2/tx/${m[1]}`);
  registered.delete("get /v2/stream"); // WebSocket: ws-v2.schema.json
  const doc = JSON.parse(readFileSync(new URL("../openapi-v2.json", import.meta.url), "utf8"));
  const documented = new Set(Object.entries<any>(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`)));
  assert.deepEqual([...registered].sort(), [...documented].sort());
  for (const [path, ops] of Object.entries<any>(doc.paths)) {
    for (const [m, op] of Object.entries<any>(ops)) {
      if (m !== "get") assert.ok(op.parameters?.some((p: any) => p.name === "Idempotency-Key") || path === "/v2/queue/heartbeat", `${m} ${path} requires Idempotency-Key`);
    }
  }
});

test("v2 schemas: money is a decimal string; events and stream messages validate", () => {
  const u64 = v("v2.schema.json#/$defs/U64");
  assert.ok(u64("18446744073709551615"));
  assert.equal(u64(100000000), false);
  assert.equal(u64("01"), false);
  const quote = v("v2.schema.json#/$defs/Quote");
  assert.equal(quote({}), false);
  const ev = v("v2.schema.json#/$defs/TypedEvent");
  const base = { schema_version: 2, event_id: "3f1f0c39-2d7a-4a59-9a49-5e1a4f4f2b11", topic: "arena", sequence: "4", round_id: "7", server_time_ms: 1, stage: "signing", commitment: "confirmed", source_slot: null, signature: null };
  assert.ok(ev({ ...base, type: "round.offering", payload: { seats: 5, offer_deadline: "2026-12-16T00:00:15.000Z" } }), JSON.stringify(ev.errors));
  assert.ok(ev({ ...base, type: "arena.awaiting_ore", payload: { blocking_reason: "ORE round 12 not resolved" } }), JSON.stringify(ev.errors));
  assert.ok(ev({ ...base, type: "arena.recovery", payload: { blocking_reason: "ORE_OUTCOME_CAPTURE_OVERDUE" } }), JSON.stringify(ev.errors));
  assert.equal(ev({ ...base, type: "seat.offered", payload: { seat: 3 } }), false, "seat.offered needs its offer");
  assert.equal(ev({ ...base, type: "nope", payload: {} }), false);
  const client = v("ws-v2.schema.json#/$defs/ClientMessage");
  assert.ok(client({ op: "subscribe", topic: "round:7", after: "0" }));
  assert.ok(client({ op: "auth", token: "t" }));
  assert.equal(client({ op: "subscribe", topic: "queue.me:not-a-key" }), false);
});

// ------------------------------------------------------------ ORB-LAB-001 market tick (frozen v1)

test("MarketTick: frozen examples validate; stream topic and server message include market ticks", () => {
  const ex = JSON.parse(readFileSync(new URL("../examples/market-tick.json", import.meta.url), "utf8"));
  const tick = v("v2.schema.json#/$defs/MarketTick");
  for (const k of ["live", "baseline_pending", "verified_close"]) assert.ok(tick(ex[k]), `${k}: ${JSON.stringify(tick.errors)}`);
  assert.equal(tick({ ...ex.live, wallet: "x" }), false, "no extra (private) fields");
  assert.equal(tick({ ...ex.live, sequence: 42 }), false, "sequence is a decimal string");
  assert.equal(tick({ ...ex.live, x: { ...ex.live.x, coordinate: 1800000 } }), false, "large integers are strings");
  const market = v("v2.schema.json#/$defs/Market");
  assert.ok(market({ asset_x: 3, asset_y: 4, open_prices: null, close_prices: null, x: null, y: null, status: "BASELINE_PENDING", latest_tick: ex.baseline_pending }), JSON.stringify(market.errors));
  const client = v("ws-v2.schema.json#/$defs/ClientMessage");
  assert.ok(client({ op: "subscribe", topic: "market:17" }));
  assert.equal(client({ op: "subscribe", topic: "market:abc" }), false);
  const server = v("ws-v2.schema.json#/$defs/ServerMessage");
  assert.ok(server(ex.live), JSON.stringify(server.errors));
});

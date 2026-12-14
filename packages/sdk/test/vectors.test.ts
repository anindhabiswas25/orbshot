// Golden vectors from fixtures/reference_model.py. The SDK must match exactly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Address } from "@solana/kit";
import {
  CONFIG_DOMAIN,
  EMPTY_WINNER_SET,
  MAX_PRICE,
  MAX_STEP_PPB,
  MIN_STEP_PPB,
  OrbshotError,
  R,
  U,
  cancelledEntitlement,
  cellCenter,
  configHash,
  coordinate,
  encodeRules,
  entryScore,
  finalizedEntitlement,
  foldWinner,
  type RulesConfig,
  type WinnerSet,
} from "../src/index.ts";

// JSON numbers in the fixture stay below 2^53; assert it rather than trust it.
const V = JSON.parse(readFileSync(new URL("../../../fixtures/scoring_vectors.json", import.meta.url), "utf8"), (_k, v) => {
  if (typeof v === "number") assert.ok(Number.isSafeInteger(v), `unsafe integer in fixture: ${v}`);
  return v;
});

const big = (v: number) => BigInt(v);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

type Expect = { ok?: unknown; error?: string };
function check<T>(fn: () => T, expect: Expect, ok: (got: T, want: any) => void, ctx: string) {
  if (expect.error) {
    assert.throws(fn, (e: unknown) => e instanceof OrbshotError && e.code === expect.error, ctx);
  } else {
    ok(fn(), expect.ok);
  }
}

test("constants", () => {
  const c = V.constants;
  assert.equal(big(c.R), R);
  assert.equal(big(c.U), U);
  assert.equal(big(c.max_price), MAX_PRICE);
  assert.equal(big(c.min_step_ppb), MIN_STEP_PPB);
  assert.equal(big(c.max_step_ppb), MAX_STEP_PPB);
  assert.equal(c.config_domain, CONFIG_DOMAIN);
});

test("coordinate", () => {
  for (const v of V.coordinate) {
    check(() => coordinate(big(v.open), big(v.close), big(v.step_ppb)), v.expect, (g, w) => assert.equal(g, big(w)), JSON.stringify(v));
  }
});

test("cell_center", () => {
  for (const v of V.cell_center) {
    check(() => cellCenter(v.cell), v.expect, (g, w) => assert.deepEqual(g, [big(w[0]), big(w[1])]), JSON.stringify(v));
  }
});

test("entry_score", () => {
  for (const v of V.entry_score) {
    check(() => entryScore(v.cells, big(v.x), big(v.y)), v.expect, (g, w) => assert.equal(g, big(w)), JSON.stringify(v));
  }
});

test("entitlements", () => {
  for (const v of V.entitlements) {
    const bitmap = (bs: boolean[]) => bs.reduce((m, b, i) => (b ? (m | (1 << i)) >>> 0 : m), 0);
    for (let seat = 0; seat < v.n; seat++) {
      const got = finalizedEntitlement(seat, v.n, big(v.entry), bitmap(v.valid), bitmap(v.winners));
      assert.equal(got, big(v.expect[seat]), `${JSON.stringify(v)} seat ${seat}`);
    }
  }
});

test("rounds", () => {
  for (const v of V.rounds) {
    const e = v.expect;
    const n: number = v.seats.length;
    const entry = big(v.entry_lamports);
    const refundAll = () => {
      for (let s = 0; s < n; s++) assert.equal(big(e.entitlements[s]), cancelledEntitlement(entry), v.name);
    };
    if (n < v.min_players) {
      assert.equal(e.cancel_reason, "InsufficientPlayers", v.name);
      refundAll();
      continue;
    }
    let x: bigint, y: bigint;
    try {
      x = coordinate(big(v.asset_a.open), big(v.asset_a.close), big(v.asset_a.step_ppb));
      y = coordinate(big(v.asset_b.open), big(v.asset_b.close), big(v.asset_b.step_ppb));
    } catch (err) {
      assert.ok(err instanceof OrbshotError, v.name);
      assert.equal(e.status, "cancelled", v.name);
      assert.equal(err.code, e.cancel_reason, v.name);
      refundAll();
      continue;
    }
    assert.deepEqual([x, y], [big(e.x), big(e.y)], v.name);
    let set: WinnerSet = EMPTY_WINNER_SET;
    let valid = 0;
    v.seats.forEach((cells: number[], seat: number) => {
      if (cells.length === 0) {
        assert.equal(e.scores[seat], null, v.name);
        return;
      }
      const s = entryScore(cells, x, y);
      assert.equal(s, big(e.scores[seat]), `${v.name} seat ${seat}`);
      valid = (valid | (1 << seat)) >>> 0;
      set = foldWinner(set, seat, s);
    });
    if (e.status === "cancelled") {
      assert.equal(e.cancel_reason, "InsufficientPlayers", v.name);
      refundAll();
      continue;
    }
    assert.equal(set.bestScore, big(e.best_score), v.name);
    assert.equal(valid, e.valid_bitmap, v.name);
    assert.equal(set.winnerBitmap, e.winner_bitmap, v.name);
    let total = 0n;
    for (let seat = 0; seat < n; seat++) {
      const got = finalizedEntitlement(seat, n, entry, valid, set.winnerBitmap);
      assert.equal(got, big(e.entitlements[seat]), `${v.name} seat ${seat}`);
      total += got;
    }
    assert.equal(total, BigInt(n) * entry, `${v.name}: entitlements sum to deposits`);
  }
});

export function rulesFromFixture(r: any): RulesConfig {
  return {
    version: r.version,
    programVersion: r.program_version,
    entryLamports: big(r.entry_lamports),
    minPlayers: r.min_players,
    maxPlayers: r.max_players,
    lobbyTimeoutS: r.lobby_timeout_s,
    prepTimeoutS: r.prep_timeout_s,
    startLeadS: r.start_lead_s,
    predictionS: r.prediction_s,
    suspenseS: r.suspense_s,
    settlementWindowS: r.settlement_window_s,
    gridCols: r.grid_cols,
    gridRows: r.grid_rows,
    maxShots: r.max_shots,
    feeBps: r.fee_bps,
    channel: r.channel,
    maxStalenessUs: big(r.max_staleness_us),
    maxConfBps: r.max_conf_bps,
    maxPriceMantissa: big(r.max_price_mantissa),
    maxAbsReturnPpb: big(r.max_abs_return_ppb),
    assets: r.assets.map((a: any) => ({
      assetId: a.asset_id,
      ticker: a.ticker,
      lazerFeedId: a.lazer_feed_id,
      exponent: a.exponent,
      cellStepPpb: big(a.cell_step_ppb),
      erFeed: a.er_feed as Address,
      erFeedOwner: a.er_feed_owner as Address,
      profileVersion: a.profile_version,
    })),
  };
}

test("config_hash", () => {
  for (const v of V.config_hash) {
    const rules = rulesFromFixture(v.rules);
    assert.equal(hex(encodeRules(rules)), v.borsh_hex);
    assert.equal(hex(configHash(rules)), v.hash_hex);
  }
});

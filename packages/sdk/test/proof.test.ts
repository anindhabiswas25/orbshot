import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  configHash, coordinate, entryScore, finalizedEntitlement, lazerPayloadHash, rulesToWire, selectPair, verifyResult,
  type ProofBundle, type RulesConfig,
} from "../src/index.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const A = "11111111111111111111111111111111" as Address;
const rules: RulesConfig = {
  version: 1, programVersion: 1, entryLamports: 100_000_000n, minPlayers: 3, maxPlayers: 20,
  lobbyTimeoutS: 60, prepTimeoutS: 120, startLeadS: 30, predictionS: 12, suspenseS: 6, settlementWindowS: 120,
  gridCols: 9, gridRows: 9, maxShots: 2, feeBps: 0, channel: 1, maxStalenessUs: 1_000_000n, maxConfBps: 100,
  maxPriceMantissa: 1_000_000_000_000_000n, maxAbsReturnPpb: 1_000_000_000n,
  assets: [1, 2, 6].map((id) => ({
    assetId: id, ticker: `T${id}`, lazerFeedId: id, exponent: -8, cellStepPpb: 200_000n, erFeed: A, erFeedOwner: A, profileVersion: 1,
  })),
};

function lazerMessage(payload: Uint8Array) {
  const m = new Uint8Array(102 + payload.length);
  m[100] = payload.length & 0xff;
  m[101] = payload.length >> 8;
  m.set(payload, 102);
  return m;
}

function bundle(): ProofBundle {
  const roundBytes = sha256(new TextEncoder().encode("round"));
  const round = getAddressDecoder().decode(roundBytes);
  const randomness = sha256(new TextEncoder().encode("vrf"));
  const [ax, ay] = selectPair(roundBytes, randomness, [1, 2, 6])!;
  const open: [bigint, bigint] = [4_681_758_768_140n, 144_920_353_380n];
  const close: [bigint, bigint] = [4_681_900_000_000n, 144_900_000_000n];
  const x = coordinate(open[0], close[0], 200_000n);
  const y = coordinate(open[1], close[1], 200_000n);
  const cells = [[40], [40], [0, 80]];
  const scores = cells.map((c) => entryScore(c, x, y));
  const best = scores.reduce((a, b) => (b < a ? b : a));
  const winners = scores.reduce((m, s, i) => (s === best ? m | (1 << i) : m), 0);
  const om = lazerMessage(new TextEncoder().encode("open-payload"));
  const cm = lazerMessage(new TextEncoder().encode("close-payload"));
  const snap = (kind: "open" | "close", p: [bigint, bigint], m: Uint8Array) => ({
    kind, timestamp_us: "1", prices: [String(p[0]), String(p[1])] as [string, string], exponents: [-8, -8] as [number, number],
    payload_hash: lazerPayloadHash(m), message_base64: Buffer.from(m).toString("base64"), artifact_uri: null, signature: null,
  });
  return {
    schema_version: 1, network: "devnet", genesis_hash: "g", program_id: A, idl_sha256: "0".repeat(64),
    round, round_id: "1", status: "FINALIZED", cancel_reason: null,
    rules_hash: hex(configHash(rules)), rules: rulesToWire(rules), entry_lamports: "100000000", entry_count: 3,
    vrf: { randomness_hex: hex(randomness), asset_x: ax, asset_y: ay, request_signature: null, callback_signature: null },
    snapshots: { open: snap("open", open, om), close: snap("close", close, cm) },
    outcome: { x: String(x), y: String(y), valid_bitmap: 7, winner_bitmap: winners, best_score: String(best), finalize_signature: null },
    seats: cells.map((c, i) => {
      const e = finalizedEntitlement(i, 3, 100_000_000n, 7, winners);
      return { seat: i, wallet: A, cells: c, best_score: String(scores[i]), entitlement_lamports: String(e), claimed: e > 0n, claimed_lamports: String(e), claim_signature: null };
    }),
    gross_lamports: "300000000",
    claimed_lamports: String(cells.reduce((a, _c, i) => a + finalizedEntitlement(i, 3, 100_000_000n, 7, winners), 0n)),
    incomplete: [],
  };
}

const failures = (b: ProofBundle) => verifyResult(b).checks.filter((c) => c.status === "fail").map((c) => c.name);

test("an honest bundle verifies with every check passing", () => {
  const r = verifyResult(bundle());
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status !== "pass")));
  assert.equal(r.checks.filter((c) => c.status === "skipped").length, 0);
});

test("tampering is caught", () => {
  let b = bundle();
  b.rules!.entry_lamports = "1";
  assert.ok(failures(b).includes("rules_hash"));
  b = bundle();
  b.outcome.winner_bitmap = 4;
  assert.ok(failures(b).includes("winner_bitmap"));
  b = bundle();
  b.snapshots.close!.prices[0] = "4690000000000";
  assert.ok(failures(b).includes("orb_x"));
  b = bundle();
  b.snapshots.open!.payload_hash = "00".repeat(32);
  assert.ok(failures(b).includes("open_payload_hash"));
  b = bundle();
  b.vrf.asset_x = b.vrf.asset_y;
  assert.ok(failures(b).includes("vrf_pair"));
  b = bundle();
  b.seats[2]!.entitlement_lamports = "300000000";
  assert.ok(failures(b).includes("seat_2_entitlement"));
});

test("missing evidence is skipped, not passed", () => {
  const b = bundle();
  b.snapshots.open!.message_base64 = null;
  b.rules = null;
  const r = verifyResult(b);
  assert.ok(r.checks.some((c) => c.name === "open_payload_hash" && c.status === "skipped"));
  assert.ok(r.checks.some((c) => c.name === "rules_hash" && c.status === "skipped"));
});

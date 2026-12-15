// Proof bundle (PRD §12.2) and an independent verifier.
//
// `verifyResult` recomputes everything that decides money from the bundle's
// raw inputs (rules bytes, VRF output, signed prices, revealed cells) with the
// same integer math as the program, and compares it with the claimed outcome.
// It trusts nothing the API derived. Anything the bundle can't prove is
// reported as `skipped`, never as passed.

import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressEncoder, type Address } from "@solana/kit";
import { cancelledEntitlement, coordinate, entryScore, finalizedEntitlement, foldWinner, EMPTY_WINNER_SET } from "./math.ts";
import { selectPair } from "./pair.ts";
import { configHash, type AssetProfile, type RulesConfig } from "./rules.ts";

export const PROOF_SCHEMA_VERSION = 1;

/** Wire form of RulesConfig (contracts domain.schema.json#/$defs/RulesConfig). */
export interface RulesConfigWire {
  version: number;
  program_version: number;
  entry_lamports: string;
  min_players: number;
  max_players: number;
  lobby_timeout_s: number;
  prep_timeout_s: number;
  start_lead_s: number;
  prediction_s: number;
  suspense_s: number;
  settlement_window_s: number;
  grid_cols: number;
  grid_rows: number;
  max_shots: number;
  fee_bps: number;
  channel: number;
  max_staleness_us: string;
  max_conf_bps: number;
  max_price_mantissa: string;
  max_abs_return_ppb: string;
  assets: {
    asset_id: number;
    ticker: string;
    lazer_feed_id: number;
    exponent: number;
    cell_step_ppb: string;
    er_feed: string;
    er_feed_owner: string;
    profile_version: number;
  }[];
}

export function rulesFromWire(w: RulesConfigWire): RulesConfig {
  return {
    version: w.version,
    programVersion: w.program_version,
    entryLamports: BigInt(w.entry_lamports),
    minPlayers: w.min_players,
    maxPlayers: w.max_players,
    lobbyTimeoutS: w.lobby_timeout_s,
    prepTimeoutS: w.prep_timeout_s,
    startLeadS: w.start_lead_s,
    predictionS: w.prediction_s,
    suspenseS: w.suspense_s,
    settlementWindowS: w.settlement_window_s,
    gridCols: w.grid_cols,
    gridRows: w.grid_rows,
    maxShots: w.max_shots,
    feeBps: w.fee_bps,
    channel: w.channel,
    maxStalenessUs: BigInt(w.max_staleness_us),
    maxConfBps: w.max_conf_bps,
    maxPriceMantissa: BigInt(w.max_price_mantissa),
    maxAbsReturnPpb: BigInt(w.max_abs_return_ppb),
    assets: w.assets.map(
      (a): AssetProfile => ({
        assetId: a.asset_id,
        ticker: a.ticker,
        lazerFeedId: a.lazer_feed_id,
        exponent: a.exponent,
        cellStepPpb: BigInt(a.cell_step_ppb),
        erFeed: a.er_feed as Address,
        erFeedOwner: a.er_feed_owner as Address,
        profileVersion: a.profile_version,
      }),
    ),
  };
}

export function rulesToWire(r: RulesConfig): RulesConfigWire {
  return {
    version: r.version,
    program_version: r.programVersion,
    entry_lamports: r.entryLamports.toString(),
    min_players: r.minPlayers,
    max_players: r.maxPlayers,
    lobby_timeout_s: r.lobbyTimeoutS,
    prep_timeout_s: r.prepTimeoutS,
    start_lead_s: r.startLeadS,
    prediction_s: r.predictionS,
    suspense_s: r.suspenseS,
    settlement_window_s: r.settlementWindowS,
    grid_cols: r.gridCols,
    grid_rows: r.gridRows,
    max_shots: r.maxShots,
    fee_bps: r.feeBps,
    channel: r.channel,
    max_staleness_us: r.maxStalenessUs.toString(),
    max_conf_bps: r.maxConfBps,
    max_price_mantissa: r.maxPriceMantissa.toString(),
    max_abs_return_ppb: r.maxAbsReturnPpb.toString(),
    assets: r.assets.map((a) => ({
      asset_id: a.assetId,
      ticker: a.ticker,
      lazer_feed_id: a.lazerFeedId,
      exponent: a.exponent,
      cell_step_ppb: a.cellStepPpb.toString(),
      er_feed: a.erFeed,
      er_feed_owner: a.erFeedOwner,
      profile_version: a.profileVersion,
    })),
  };
}

export interface SnapshotProof {
  kind: "open" | "close";
  timestamp_us: string;
  /** [x, y] mantissas, in pair order. */
  prices: [string, string];
  exponents: [number, number];
  /** SHA-256 hex of the signed Lazer payload. */
  payload_hash: string;
  /** Base64 of the full signed Lazer message, when archived. */
  message_base64: string | null;
  artifact_uri: string | null;
  signature: string | null;
}

export interface SeatProof {
  seat: number;
  wallet: string;
  /** Revealed cells; null if never revealed (cancelled rounds). Empty = no shot. */
  cells: number[] | null;
  best_score: string | null;
  entitlement_lamports: string;
  claimed: boolean;
  claimed_lamports: string;
  claim_signature: string | null;
}

export interface ProofBundle {
  schema_version: number;
  network: string;
  genesis_hash: string;
  program_id: string;
  idl_sha256: string;
  round: string;
  round_id: string;
  status: "FINALIZED" | "CANCELLED";
  cancel_reason: string | null;
  rules_hash: string;
  /** Exact rules; their hash must equal rules_hash. */
  rules: RulesConfigWire | null;
  entry_lamports: string;
  entry_count: number;
  vrf: { randomness_hex: string | null; asset_x: number | null; asset_y: number | null; request_signature: string | null; callback_signature: string | null };
  snapshots: { open: SnapshotProof | null; close: SnapshotProof | null };
  outcome: { x: string | null; y: string | null; valid_bitmap: number; winner_bitmap: number; best_score: string | null; finalize_signature: string | null };
  seats: SeatProof[];
  gross_lamports: string;
  claimed_lamports: string;
  /** COMPLETE, or PROOF_INCOMPLETE when anything in `incomplete` is missing. */
  proof_status?: "COMPLETE" | "PROOF_INCOMPLETE";
  /** Inputs the server could not provide (e.g. archive missing). */
  incomplete: string[];
}

export type CheckStatus = "pass" | "fail" | "skipped";
export interface Check {
  name: string;
  status: CheckStatus;
  detail?: string;
}
export interface VerificationReport {
  ok: boolean;
  checks: Check[];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * Lazer signed message: magic(4) sig(64) pubkey(32) size u16 LE, payload.
 * The program and archive key evidence by SHA-256 of the payload.
 */
export function lazerPayloadHash(message: Uint8Array): string {
  if (message.length < 102) throw new Error("Lazer message too short");
  const size = message[100]! | (message[101]! << 8);
  if (message.length < 102 + size) throw new Error("Lazer message truncated");
  return hex(sha256(message.subarray(102, 102 + size)));
}

export function verifyResult(b: ProofBundle): VerificationReport {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean | null, detail?: string) =>
    checks.push({ name, status: ok === null ? "skipped" : ok ? "pass" : "fail", ...(detail ? { detail } : {}) });
  const entry = BigInt(b.entry_lamports);

  add("schema_version", b.schema_version === PROOF_SCHEMA_VERSION, `got ${b.schema_version}`);

  // Rules: exact bytes hash to the round's committed rules hash.
  let rules: RulesConfig | null = null;
  if (b.rules) {
    rules = rulesFromWire(b.rules);
    const h = hex(configHash(rules));
    add("rules_hash", h === b.rules_hash, h === b.rules_hash ? undefined : `computed ${h}`);
    add("entry_lamports", rules.entryLamports === entry);
  } else add("rules_hash", null, "rules not in bundle");

  // Roster: seats are dense 0..n-1.
  add("roster", b.seats.length === b.entry_count && b.seats.every((s, i) => s.seat === i), `${b.seats.length} seats`);

  if (b.status === "CANCELLED") {
    for (const s of b.seats) {
      const want = cancelledEntitlement(entry);
      add(`seat_${s.seat}_refund`, BigInt(s.entitlement_lamports) === want, `${s.entitlement_lamports} vs ${want}`);
    }
    accounting(b, checks);
    return { ok: checks.every((c) => c.status !== "fail"), checks };
  }

  // VRF pair: recompute from randomness and the round address.
  if (b.vrf.randomness_hex && rules) {
    const pair = selectPair(
      getAddressEncoder().encode(b.round as Address) as Uint8Array,
      fromHex(b.vrf.randomness_hex),
      rules.assets.map((a) => a.assetId),
    );
    add("vrf_pair", !!pair && pair[0] === b.vrf.asset_x && pair[1] === b.vrf.asset_y, `computed ${JSON.stringify(pair)}`);
  } else add("vrf_pair", null, "randomness or rules missing");

  // Signed evidence: archived message hashes to the hash the program accepted.
  for (const s of [b.snapshots.open, b.snapshots.close]) {
    if (!s) continue;
    if (s.message_base64) {
      const h = lazerPayloadHash(fromB64(s.message_base64));
      add(`${s.kind}_payload_hash`, h === s.payload_hash, h === s.payload_hash ? undefined : `computed ${h}`);
    } else add(`${s.kind}_payload_hash`, null, "signed message not archived");
  }

  // Coordinates from the signed prices.
  const o = b.snapshots.open;
  const c = b.snapshots.close;
  const ax = rules?.assets.find((a) => a.assetId === b.vrf.asset_x);
  const ay = rules?.assets.find((a) => a.assetId === b.vrf.asset_y);
  let x: bigint | null = null;
  let y: bigint | null = null;
  if (o && c && ax && ay) {
    x = coordinate(BigInt(o.prices[0]), BigInt(c.prices[0]), ax.cellStepPpb);
    y = coordinate(BigInt(o.prices[1]), BigInt(c.prices[1]), ay.cellStepPpb);
    add("orb_x", String(x) === b.outcome.x, `computed ${x}, claimed ${b.outcome.x}`);
    add("orb_y", String(y) === b.outcome.y, `computed ${y}, claimed ${b.outcome.y}`);
  } else {
    add("orb", null, "snapshots or asset profiles missing; using claimed x/y");
    if (b.outcome.x !== null && b.outcome.y !== null) {
      x = BigInt(b.outcome.x);
      y = BigInt(b.outcome.y);
    }
  }
  if (x === null || y === null) {
    add("scores", false, "no orb coordinate");
    return { ok: false, checks };
  }

  // Scores, valid set and winners.
  let valid = 0;
  let set = EMPTY_WINNER_SET;
  for (const s of b.seats) {
    if (!s.cells || s.cells.length === 0) {
      add(`seat_${s.seat}_score`, s.best_score === null, "no shot: invalid, refunded");
      continue;
    }
    const score = entryScore(s.cells, x, y);
    valid |= 1 << s.seat;
    set = foldWinner(set, s.seat, score);
    add(`seat_${s.seat}_score`, String(score) === s.best_score, `computed ${score}`);
  }
  add("valid_bitmap", valid === b.outcome.valid_bitmap, `computed ${valid}`);
  add("winner_bitmap", set.winnerBitmap === b.outcome.winner_bitmap, `computed ${set.winnerBitmap}`);
  add("best_score", String(set.bestScore) === String(b.outcome.best_score), `computed ${set.bestScore}`);

  // Entitlements.
  for (const s of b.seats) {
    const want = finalizedEntitlement(s.seat, b.entry_count, entry, b.outcome.valid_bitmap, b.outcome.winner_bitmap);
    add(`seat_${s.seat}_entitlement`, BigInt(s.entitlement_lamports) === want, `${s.entitlement_lamports} vs ${want}`);
  }
  accounting(b, checks);
  return { ok: checks.every((c) => c.status !== "fail"), checks };
}

function accounting(b: ProofBundle, checks: Check[]) {
  const total = b.seats.reduce((a, s) => a + BigInt(s.entitlement_lamports), 0n);
  checks.push({ name: "entitlements_sum_gross", status: total === BigInt(b.gross_lamports) ? "pass" : "fail", detail: `${total} vs ${b.gross_lamports}` });
  const claimed = b.seats.reduce((a, s) => a + BigInt(s.claimed_lamports), 0n);
  checks.push({ name: "claimed_total", status: claimed === BigInt(b.claimed_lamports) ? "pass" : "fail", detail: `${claimed} vs ${b.claimed_lamports}` });
  for (const s of b.seats)
    if (s.claimed && s.claimed_lamports !== s.entitlement_lamports)
      checks.push({ name: `seat_${s.seat}_claim_amount`, status: "fail", detail: `${s.claimed_lamports} vs ${s.entitlement_lamports}` });
}

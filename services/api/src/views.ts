import { createHash } from "node:crypto";
// Read model: Postgres projection (written by the worker's indexer) to the
// contract shapes in packages/contracts. Pure functions of rows + clock.
//
// Privacy: `entries.revealed_cells` is set only after a seat's record came back
// from the PER and was registered on base (after t_end). Nothing here reads PER
// state, and cells are additionally withheld until the round is SETTLING.
import { readFileSync, existsSync } from "node:fs";
import { errorName, publicStatus, type ChainPhase, type ProofBundle, type RulesConfigWire } from "@orbshot/sdk";
import type { Db } from "./db.ts";

export interface RoundRow {
  round_pubkey: string;
  round_id: string;
  phase: ChainPhase;
  cancel_reason: number | null;
  rules_version: number;
  rules_hash: string;
  entry_lamports: string;
  min_players: number;
  max_players: number;
  entry_count: number;
  asset_x: number | null;
  asset_y: number | null;
  lobby_deadline: string;
  prep_deadline: string | null;
  t0: string | null;
  t_lock: string | null;
  t_end: string | null;
  settle_deadline: string | null;
  ready: boolean;
  x: string | null;
  y: string | null;
  best_score: string | null;
  valid_bitmap: string;
  winner_bitmap: string;
  vault: string;
  vault_closed: boolean;
  gross: string;
  claimed: string;
  refund_liability: string;
  prize_liability: string;
  last_slot: string;
  commitment: string;
  finalized_phase: string | null;
  randomness: string | null;
  updated_at: Date;
}

export interface EntryRow {
  round_pubkey: string;
  wallet: string;
  seat: number;
  deposit: string;
  revealed_cells: number[] | null;
  score: string | null;
  entitlement: string | null;
  claimed: boolean;
  claimed_lamports: string;
  last_slot: string;
}

export const TERMINAL = new Set<ChainPhase>(["finalized", "cancelled"]);
const num = (v: string | null) => (v === null ? null : Number(v));
const popcount = (n: number) => n.toString(2).replace(/0/g, "").length;

/** Projection older than this for a live round is reported stale. */
export const STALE_AFTER_MS = 15_000;

export function meta(requestId: string, rows: { last_slot: string; commitment?: string; finalized_phase?: string | null; phase?: string; updated_at?: Date }[], nowMs = Date.now()) {
  const slot = rows.reduce((m, r) => (BigInt(r.last_slot) > m ? BigInt(r.last_slot) : m), 0n);
  const finalized = rows.length > 0 && rows.every((r) => r.finalized_phase && r.finalized_phase === r.phase);
  const stale = rows.some((r) => r.phase && !TERMINAL.has(r.phase as ChainPhase) && r.updated_at && nowMs - r.updated_at.getTime() > STALE_AFTER_MS);
  return { request_id: requestId, as_of_slot: slot.toString(), commitment: finalized ? "finalized" : "confirmed", stale };
}

function axis(rules: RulesConfigWire | null, id: number | null) {
  if (id === null) return undefined;
  const a = rules?.assets.find((x) => x.asset_id === id);
  return { asset_id: id, symbol: a ? `${a.ticker}/USD` : String(id), cell_step_ppb: a?.cell_step_ppb ?? "0" };
}

export function roundSummary(r: RoundRow, rules: RulesConfigWire | null, now: number, network: string, quality?: string) {
  const status = publicStatus({ phase: r.phase, ready: r.ready, t0: num(r.t0), tEnd: num(r.t_end) }, now);
  const s: Record<string, unknown> = {
    round_id: r.round_id,
    round: r.round_pubkey,
    status,
    phase: r.phase,
    network,
    rules_hash: r.rules_hash,
    entry_lamports: r.entry_lamports,
    gross_lamports: r.gross,
    claimed_lamports: r.claimed,
    participant_count: r.entry_count,
    min_players: r.min_players,
    max_players: r.max_players,
    grid_size: 9,
    max_shots: rules?.max_shots ?? 2,
    ready: r.ready,
    lobby_deadline_unix_s: r.lobby_deadline,
    platform_fee_bps: 0,
  };
  const ax = axis(rules, r.asset_x);
  const ay = axis(rules, r.asset_y);
  if (ax) s.asset_x = ax;
  if (ay) s.asset_y = ay;
  if (r.t0) s.t0_unix_s = r.t0;
  if (r.t_lock) s.lock_unix_s = r.t_lock;
  if (r.t_end) s.end_unix_s = r.t_end;
  if (r.settle_deadline) s.settle_deadline_unix_s = r.settle_deadline;
  if (quality) s.market_quality = quality;
  return s;
}

/** Cells are public once revealed on base, and never before the round is past t_end. */
function publicCells(r: RoundRow, e: EntryRow, now: number) {
  const pastEnd = r.t_end !== null && now >= Number(r.t_end);
  return (TERMINAL.has(r.phase) || r.phase === "settling" || pastEnd) && e.revealed_cells ? e.revealed_cells : null;
}

export function publicEntry(r: RoundRow, e: EntryRow, now: number, claimSig: string | null) {
  return {
    round: r.round_pubkey,
    round_id: r.round_id,
    seat: e.seat,
    wallet: e.wallet,
    deposit_lamports: e.deposit,
    cells: publicCells(r, e, now),
    best_score: e.score,
    entitlement_lamports: e.entitlement,
    claimed: e.claimed,
    claimed_lamports: e.claimed_lamports,
    claim_signature: claimSig,
    round_status: publicStatus({ phase: r.phase, ready: r.ready, t0: num(r.t0), tEnd: num(r.t_end) }, now),
  };
}

/** Event signatures for a round, keyed by type (and seat where relevant). */
export async function eventSignatures(db: Db, roundId: string) {
  const rows = (
    await db.query(
      `select type, signature, data from chain_events where data->>'roundId' = $1 order by slot, signature, event_index`,
      [roundId],
    )
  ).rows as { type: string; signature: string; data: any }[];
  const first = (t: string) => rows.find((r) => r.type === t)?.signature ?? null;
  const bySeat = (t: string) => new Map(rows.filter((r) => r.type === t).map((r) => [Number(r.data.seat), r.signature]));
  const snap = (k: number) => rows.find((r) => r.type === "snapshotAccepted" && Number(r.data.kind) === k)?.signature ?? null;
  return {
    pairRequested: first("pairRequested"),
    pairSelected: first("pairSelected"),
    finalized: first("roundFinalized"),
    cancelled: first("roundCancelled"),
    open: snap(0),
    close: snap(1),
    claims: bySeat("claimPaid"),
    reveals: bySeat("revealRegistered"),
  };
}

export function roundResult(r: RoundRow, entries: EntryRow[], snaps: SnapshotRow[], claimSigs: Map<number, string>, now: number) {
  const valid = Number(r.valid_bitmap);
  const winners = Number(r.winner_bitmap);
  const finalized = r.phase === "finalized";
  const open = snaps.find((s) => s.kind === "open");
  const close = snaps.find((s) => s.kind === "close");
  const ret = (i: number) => {
    if (!open || !close) return undefined;
    const o = BigInt(open.prices[i]!);
    return (((BigInt(close.prices[i]!) - o) * 1_000_000_000n) / o).toString();
  };
  const out: Record<string, unknown> = {
    round_id: r.round_id,
    status: finalized ? "FINALIZED" : "CANCELLED",
    cancel_reason: r.cancel_reason ? (errorName(r.cancel_reason) ?? `Code${r.cancel_reason}`) : null,
    valid_count: popcount(valid),
    winners: finalized ? entries.filter((e) => winners & (1 << e.seat)).map((e) => e.seat) : [],
    seats: entries.map((e) => ({
      seat: e.seat,
      wallet: e.wallet,
      valid: finalized && (valid & (1 << e.seat)) !== 0,
      cells: publicCells(r, e, now) ?? [],
      best_score: finalized && valid & (1 << e.seat) ? e.score : null,
      winner: finalized && (winners & (1 << e.seat)) !== 0,
      entitlement_lamports: e.entitlement ?? "0",
      claim_status: e.claimed ? (r.finalized_phase === r.phase ? "finalized" : "confirmed") : BigInt(e.entitlement ?? "0") > 0n ? "entitled" : "none",
      claim_signature: claimSigs.get(e.seat) ?? null,
    })),
    gross_lamports: r.gross,
    refund_lamports: r.refund_liability,
    prize_lamports: r.prize_liability,
    claimed_lamports: r.claimed,
    outstanding_lamports: (BigInt(r.refund_liability) + BigInt(r.prize_liability) - BigInt(r.claimed)).toString(),
  };
  if (finalized && r.x !== null && r.y !== null) {
    out.x = r.x;
    out.y = r.y;
    const rx = ret(0);
    const ry = ret(1);
    if (rx) out.return_x_ppb = rx;
    if (ry) out.return_y_ppb = ry;
  }
  return out;
}

export interface SnapshotRow {
  kind: "open" | "close";
  timestamp_us: string;
  payload_hash: string;
  artifact_uri: string | null;
  prices: string[];
  exponents: number[];
}

/**
 * Proof bundle (PRD §12.2). Built only from chain-derived rows and the local
 * evidence archive; missing pieces go to `incomplete`, never invented.
 */
export function proofBundle(args: {
  r: RoundRow;
  entries: EntryRow[];
  snaps: SnapshotRow[];
  sigs: Awaited<ReturnType<typeof eventSignatures>>;
  rules: RulesConfigWire | null;
  rulesHashOk: boolean;
  network: string;
  genesis: string;
  programId: string;
  idlSha256: string;
  now: number;
}): ProofBundle {
  const { r, entries, snaps, sigs } = args;
  const incomplete: string[] = [];
  const snap = (kind: "open" | "close") => {
    const s = snaps.find((x) => x.kind === kind);
    if (!s) return null;
    // Re-hashed on every read: bytes that do not match the payload hash the
    // program accepted are reported missing, never served (ORB-ENG-002 §6.4).
    let message: string | null = null;
    if (s.artifact_uri && existsSync(s.artifact_uri)) {
      const bytes = readFileSync(s.artifact_uri);
      if (signedPayloadHash(bytes) === s.payload_hash) message = bytes.toString("base64");
      else incomplete.push(`${kind}_signed_message_mismatch`);
    } else incomplete.push(`${kind}_signed_message`);
    return {
      kind,
      timestamp_us: s.timestamp_us,
      prices: [s.prices[0]!, s.prices[1]!] as [string, string],
      exponents: [s.exponents[0]!, s.exponents[1]!] as [number, number],
      payload_hash: s.payload_hash,
      message_base64: message,
      // Local archive paths are not public URIs.
      artifact_uri: null,
      signature: kind === "open" ? sigs.open : sigs.close,
    };
  };
  if (!args.rules || !args.rulesHashOk) incomplete.push("rules");
  const finalized = r.phase === "finalized";
  const open = snap("open");
  const close = snap("close");
  if (finalized && (!open || !close)) incomplete.push("snapshots");
  if (finalized && !r.randomness) incomplete.push("vrf_randomness");
  return {
    schema_version: 1,
    network: args.network,
    genesis_hash: args.genesis,
    program_id: args.programId,
    idl_sha256: args.idlSha256,
    round: r.round_pubkey,
    round_id: r.round_id,
    status: finalized ? "FINALIZED" : "CANCELLED",
    cancel_reason: r.cancel_reason ? (errorName(r.cancel_reason) ?? `Code${r.cancel_reason}`) : null,
    rules_hash: r.rules_hash,
    rules: args.rulesHashOk ? args.rules : null,
    entry_lamports: r.entry_lamports,
    entry_count: r.entry_count,
    vrf: {
      randomness_hex: r.randomness,
      asset_x: r.asset_x,
      asset_y: r.asset_y,
      request_signature: sigs.pairRequested,
      callback_signature: sigs.pairSelected,
    },
    snapshots: { open, close },
    outcome: {
      x: finalized ? r.x : null,
      y: finalized ? r.y : null,
      valid_bitmap: Number(r.valid_bitmap),
      winner_bitmap: Number(r.winner_bitmap),
      best_score: finalized ? r.best_score : null,
      finalize_signature: sigs.finalized ?? sigs.cancelled,
    },
    seats: entries.map((e) => ({
      seat: e.seat,
      wallet: e.wallet,
      cells: publicCells(r, e, args.now),
      best_score: finalized && Number(r.valid_bitmap) & (1 << e.seat) ? e.score : null,
      entitlement_lamports: e.entitlement ?? "0",
      claimed: e.claimed,
      claimed_lamports: e.claimed_lamports,
      claim_signature: sigs.claims.get(e.seat) ?? null,
    })),
    gross_lamports: r.gross,
    claimed_lamports: r.claimed,
    proof_status: incomplete.length ? "PROOF_INCOMPLETE" : "COMPLETE",
    incomplete,
  };
}

/** SHA-256 of the signed payload of a Solana-format Lazer message, or null if malformed. */
export function signedPayloadHash(m: Buffer): string | null {
  if (m.length < 102) return null;
  const size = m.readUInt16LE(100);
  if (m.length < 102 + size) return null;
  return createHash("sha256").update(m.subarray(102, 102 + size)).digest("hex");
}

// orbshot-core account decoders (layout v1). Offsets are pinned against
// fixtures/orbshot-core/parity.json (generated from the Rust structs with
// `offset_of!`) by test/v2.parity.test.ts.

import { PublicKey } from "@solana/web3.js";
import { readLe } from "./bytes.ts";
import type { SeatMasks } from "./spec.ts";

export const ACCOUNT_TAG = { Config: 1, Arena: 2, Rules: 3, Round: 4, Vault: 5, Entry: 6, Shot: 7, Evidence: 8, WalletMiner: 9, Allow: 10 } as const;
export const LEN = { Config: 248, Arena: 80, Rules: 328, Round: 1264, Vault: 72, Entry: 336, Shot: 220, Evidence: 248, WalletMiner: 112, Allow: 80 } as const;

export const OFFSETS = {
  Config: { pause: 3, admin: 8, pending_admin: 40, admission_signer: 72, cluster: 104, active_rules: 136, next_round_id: 168, ore_program_slot: 176, ore_programdata: 184 },
  Arena: { has_active: 3, last_kind: 4, active_round: 8, binding_high_water: 16, last_result_round: 24, completed: 32, cancelled: 40 },
  Round: {
    status: 4, flags: 5, aux: 6, cancel_reason: 7, round_id: 8, official_round: 16, rules_hash: 24, created_slot: 56, offer_deadline: 64,
    prep_deadline: 72, sealed_at: 80, t0: 88, t_lock: 96, t_end: 104, settle_deadline: 112, asset_x: 120, asset_y: 122, entry_count: 124,
    valid_count: 125, winner_count: 126, winning_square: 127, pair_randomness: 128, open_prices: 160, close_prices: 176, open_ts: 192,
    close_ts: 200, x: 208, y: 216, best_score: 224, m: 232, gross_deposits: 296, refund_liability: 304, prize_liability: 312,
    claimed_total: 320, mining_reserved: 328, mining_deployed: 336, mining_released: 344, mining_sol_paid: 352, ore_paid: 360,
    selection_commit: 368, map: 400, map_seed: 432, ore_entropy: 464, ore_winner: 496, rent_payer: 528, roster: 560,
  },
  Masks: { funded: 0, shot: 4, delegated: 8, registered: 12, scored: 16, valid: 20, winner: 24, mining: 28, market: 32, release: 36, resolved: 40, no_deploy: 44, checkpoint: 48, sol: 52, ore: 56, closed: 60 },
  Entry: {
    seat: 3, extras: 4, flags: 5, mining_state: 6, skip_reason: 7, wallet: 8, round: 40, session_signer: 72, rent_payer: 104, grant_nonce: 136,
    max_debit: 144, deposit: 152, joined_at: 160, market: 168, extra_cells: 170, auth_bump: 173, cells_n: 174, score: 176, market_paid: 184,
    cap: 192, unit: 200, setup_cap: 208, setup_actual: 216, floor: 224, pre_balance: 232, requested_mask: 240, executed_mask: 244,
    deployed: 248, released: 256, recovered: 264, sol_paid: 272, ore_paid: 280, ore_gross: 288, checkpoint_slot: 296,
  },
  Shot: { seat: 3, armed: 4, sealed: 5, extras: 6, round: 8, wallet: 40, session_signer: 72, rules_hash: 104, t0: 136, t_lock: 144, t_end: 152, revision: 160, market: 164, extra_cells: 166, last_accepted_at: 172, sealed_at: 180, rent_payer: 188 },
  Evidence: { kind: 3, channel: 4, round: 8, timestamp_us: 40, feed_ids: 48, prices: 56, exponents: 72, confidences: 80, feed_update_us: 96, payload_hash: 112, signer: 144, submitter: 176, submitted_slot: 208, rent_payer: 216 },
  Allow: { allowed: 3, wallet: 8, updated_slot: 40, rent_payer: 48 },
  WalletMiner: { auth_bump: 3, open: 4, wallet: 8, open_round: 40, rounds: 48, total_deployed: 56, total_sol_paid: 64, total_ore_paid: 72, rent_payer: 80 },
} as const;

export const STATUS = ["OPEN", "PREPARING", "SCHEDULED", "SETTLING", "FINALIZED", "CANCELLED"] as const;
export type RoundStatus = (typeof STATUS)[number];
/** Round aux bits (programs/orbshot-core/src/state.rs `aux`). */
export const RAUX = { VAULT_CLOSED: 1, EVIDENCE_OPEN_CLOSED: 2, EVIDENCE_CLOSE_CLOSED: 4, OUTCOME_EMPTY: 8, EVIDENCE_OPEN: 16, EVIDENCE_CLOSE: 32, OUTCOME_MISSING: 64 } as const;
export const RFLAG = { READY: 1, PAIR_REQUESTED: 2, PAIR_SELECTED: 4, HAS_BEST: 8, MAP_REQUESTED: 16, MAPPED: 32, OUTCOME: 64, COMPLETED: 128 } as const;
export const MINING_STATE = ["DISABLED", "RESERVED", "DEPLOYED", "SKIPPED", "CHECKPOINTED", "SETTLED"] as const;
export const SKIP_REASON = ["NONE", "MARKET_CANCELLED", "NO_VALID_SHOT", "NO_MAPPED_PICK", "WINDOW_CLOSED", "BOARD_MOVED", "DEPLOYMENTS_PAUSED", "PROVIDER_CHANGED"] as const;

class R {
  constructor(readonly d: Uint8Array) {}
  u8 = (o: number) => this.d[o]!;
  u16 = (o: number) => Number(readLe(this.d, o, 2));
  u32 = (o: number) => Number(readLe(this.d, o, 4));
  u64 = (o: number) => readLe(this.d, o, 8);
  i64 = (o: number) => readLe(this.d, o, 8, true);
  key = (o: number) => new PublicKey(this.d.slice(o, o + 32));
  b = (o: number, n: number) => this.d.slice(o, o + n);
}

function check(d: Uint8Array, kind: keyof typeof ACCOUNT_TAG): R {
  if (d.length !== LEN[kind] || d[0] !== ACCOUNT_TAG[kind] || d[1] !== 1) throw new Error(`not an orbshot-core ${kind} v1 account`);
  return new R(d);
}

const isZero = (b: Uint8Array) => b.every((x) => x === 0);

export function decodeConfig(d: Uint8Array) {
  const r = check(d, "Config");
  const o = OFFSETS.Config;
  return {
    pause: r.u8(o.pause), admin: r.key(o.admin), pendingAdmin: isZero(r.b(o.pending_admin, 32)) ? null : r.key(o.pending_admin),
    admissionSigner: r.key(o.admission_signer), cluster: r.b(o.cluster, 32), activeRules: r.b(o.active_rules, 32),
    nextRoundId: r.u64(o.next_round_id), oreProgramSlot: r.u64(o.ore_program_slot), oreProgramData: r.key(o.ore_programdata),
  };
}

export function decodeArena(d: Uint8Array) {
  const r = check(d, "Arena");
  const o = OFFSETS.Arena;
  return {
    hasActive: r.u8(o.has_active) === 1, lastKind: (["NONE", "NORMAL", "CANCELLED"] as const)[r.u8(o.last_kind)] ?? "NONE",
    activeRound: r.u64(o.active_round), bindingHighWater: r.u64(o.binding_high_water), lastResultRound: r.u64(o.last_result_round),
    completed: r.u64(o.completed), cancelled: r.u64(o.cancelled),
  };
}

export interface RoundMasks extends SeatMasks {
  shot: number;
  delegated: number;
  registered: number;
  scored: number;
  valid: number;
  winner: number;
  mining: number;
  closed: number;
}

export function decodeRound(d: Uint8Array) {
  const r = check(d, "Round");
  const o = OFFSETS.Round;
  const mo = (k: keyof typeof OFFSETS.Masks) => r.u32(o.m + OFFSETS.Masks[k]);
  const flags = r.u8(o.flags);
  const masks: RoundMasks = {
    funded: mo("funded"), shot: mo("shot"), delegated: mo("delegated"), registered: mo("registered"), scored: mo("scored"), valid: mo("valid"),
    winner: mo("winner"), mining: mo("mining"), market: mo("market"), release: mo("release"), resolved: mo("resolved"), noDeploy: mo("no_deploy"),
    checkpoint: mo("checkpoint"), sol: mo("sol"), ore: mo("ore"), closed: mo("closed"),
  };
  const roster: (PublicKey | null)[] = [];
  for (let s = 0; s < 20; s++) roster.push(masks.funded & (1 << s) ? r.key(o.roster + 32 * s) : null);
  return {
    status: STATUS[r.u8(o.status)] ?? ("UNKNOWN" as const), flags, aux: r.u8(o.aux), cancelReason: r.u8(o.cancel_reason),
    has: (f: keyof typeof RFLAG) => (flags & RFLAG[f]) !== 0,
    roundId: r.u64(o.round_id), officialRound: r.u64(o.official_round), rulesHash: r.b(o.rules_hash, 32), createdSlot: r.u64(o.created_slot),
    offerDeadline: r.i64(o.offer_deadline), prepDeadline: r.i64(o.prep_deadline), sealedAt: r.i64(o.sealed_at),
    t0: r.i64(o.t0), tLock: r.i64(o.t_lock), tEnd: r.i64(o.t_end), settleDeadline: r.i64(o.settle_deadline),
    assetX: r.u16(o.asset_x), assetY: r.u16(o.asset_y), entryCount: r.u8(o.entry_count), validCount: r.u8(o.valid_count),
    winnerCount: r.u8(o.winner_count), winningSquare: r.u8(o.winning_square) === 255 ? null : r.u8(o.winning_square),
    openPrices: [r.i64(o.open_prices), r.i64(o.open_prices + 8)], closePrices: [r.i64(o.close_prices), r.i64(o.close_prices + 8)],
    x: r.i64(o.x), y: r.i64(o.y), bestScore: r.u64(o.best_score), masks,
    grossDeposits: r.u64(o.gross_deposits), claimedTotal: r.u64(o.claimed_total), miningReserved: r.u64(o.mining_reserved),
    miningDeployed: r.u64(o.mining_deployed), miningReleased: r.u64(o.mining_released), miningSolPaid: r.u64(o.mining_sol_paid),
    orePaid: r.u64(o.ore_paid), selectionCommit: r.b(o.selection_commit, 32), map: Array.from(r.b(o.map, 25)),
    mapSeed: r.b(o.map_seed, 32), oreEntropy: r.b(o.ore_entropy, 32), rentPayer: r.key(o.rent_payer), roster,
  };
}
export type RoundAccount = ReturnType<typeof decodeRound>;

export function decodeEntry(d: Uint8Array) {
  const r = check(d, "Entry");
  const o = OFFSETS.Entry;
  const flags = r.u8(o.flags);
  return {
    seat: r.u8(o.seat), extras: r.u8(o.extras), flags, revealed: (flags & 1) !== 0, scored: (flags & 2) !== 0, marketPaidFlag: (flags & 4) !== 0,
    miningState: MINING_STATE[r.u8(o.mining_state)] ?? ("UNKNOWN" as const), skipReason: SKIP_REASON[r.u8(o.skip_reason)] ?? ("UNKNOWN" as const),
    wallet: r.key(o.wallet), round: r.key(o.round), sessionSigner: isZero(r.b(o.session_signer, 32)) ? null : r.key(o.session_signer),
    rentPayer: r.key(o.rent_payer), grantNonce: r.u64(o.grant_nonce), maxDebit: r.u64(o.max_debit), deposit: r.u64(o.deposit),
    joinedAt: r.i64(o.joined_at), market: Array.from(r.b(o.market, 2)), extraCells: Array.from(r.b(o.extra_cells, 3)),
    authBump: r.u8(o.auth_bump), cellsN: r.u8(o.cells_n), score: r.u64(o.score), marketPaid: r.u64(o.market_paid),
    cap: r.u64(o.cap), unit: r.u64(o.unit), setupCap: r.u64(o.setup_cap), setupActual: r.u64(o.setup_actual), floor: r.u64(o.floor),
    preBalance: r.u64(o.pre_balance), requestedMask: r.u32(o.requested_mask), executedMask: r.u32(o.executed_mask),
    deployed: r.u64(o.deployed), released: r.u64(o.released), recovered: r.u64(o.recovered), solPaid: r.u64(o.sol_paid),
    orePaid: r.u64(o.ore_paid), oreGross: r.u64(o.ore_gross), checkpointSlot: r.u64(o.checkpoint_slot),
  };
}
export type EntryAccount = ReturnType<typeof decodeEntry>;

export function decodeShot(d: Uint8Array) {
  const r = check(d, "Shot");
  const o = OFFSETS.Shot;
  return {
    seat: r.u8(o.seat), armed: r.u8(o.armed) === 1, sealed: r.u8(o.sealed) === 1, extras: r.u8(o.extras), round: r.key(o.round),
    wallet: r.key(o.wallet), t0: r.i64(o.t0), tLock: r.i64(o.t_lock), tEnd: r.i64(o.t_end), revision: r.u32(o.revision),
    market: Array.from(r.b(o.market, 2)), extraCells: Array.from(r.b(o.extra_cells, 3)), lastAcceptedAt: r.i64(o.last_accepted_at),
    sealedAt: r.i64(o.sealed_at), rentPayer: r.key(o.rent_payer),
  };
}

export function decodeEvidence(d: Uint8Array) {
  const r = check(d, "Evidence");
  const o = OFFSETS.Evidence;
  return {
    kind: r.u8(o.kind) === 0 ? ("OPEN" as const) : ("CLOSE" as const), channel: r.u8(o.channel), round: r.key(o.round),
    timestampUs: r.u64(o.timestamp_us), feedIds: [r.u32(o.feed_ids), r.u32(o.feed_ids + 4)], prices: [r.i64(o.prices), r.i64(o.prices + 8)],
    exponents: [Number(readLe(d, o.exponents, 2, true)), Number(readLe(d, o.exponents + 2, 2, true))],
    confidences: [r.i64(o.confidences), r.i64(o.confidences + 8)], payloadHash: r.b(o.payload_hash, 32), signer: r.key(o.signer),
    submitter: r.key(o.submitter), submittedSlot: r.u64(o.submitted_slot),
  };
}

export function decodeWalletMiner(d: Uint8Array) {
  const r = check(d, "WalletMiner");
  const o = OFFSETS.WalletMiner;
  return {
    open: r.u8(o.open) === 1, wallet: r.key(o.wallet), openRound: r.u64(o.open_round), rounds: r.u64(o.rounds),
    totalDeployed: r.u64(o.total_deployed), totalSolPaid: r.u64(o.total_sol_paid), totalOrePaid: r.u64(o.total_ore_paid),
  };
}

/** Official ORE board / miner / round reads (layouts @ 0dcb5c7). */
export const ORE_LAYOUT = {
  board: { len: 40, disc: 105, roundId: 8, startSlot: 16, endSlot: 24 },
  miner: { len: 752, disc: 103, authority: 8, checkpointId: 48, checkpointFee: 56, sol: 64, roundId: 664, oreRefined: 696, oreUnrefined: 704 },
  round: { len: 952, disc: 109, id: 8, entropy: 616, closesAt: 648, winner: 920 },
} as const;

export function decodeBoard(d: Uint8Array) {
  const L = ORE_LAYOUT.board;
  if (d.length !== L.len || d[0] !== L.disc) throw new Error("not an ORE board");
  return { roundId: readLe(d, L.roundId, 8), startSlot: readLe(d, L.startSlot, 8), endSlot: readLe(d, L.endSlot, 8) };
}

export function decodeOreMiner(d: Uint8Array) {
  const L = ORE_LAYOUT.miner;
  if (d.length !== L.len || d[0] !== L.disc) throw new Error("not an ORE miner");
  return {
    authority: new PublicKey(d.slice(L.authority, L.authority + 32)), checkpointId: readLe(d, L.checkpointId, 8),
    checkpointFee: readLe(d, L.checkpointFee, 8), roundId: readLe(d, L.roundId, 8),
    sol: Array.from({ length: 25 }, (_, i) => readLe(d, L.sol + 8 * i, 8)),
    oreRefined: readLe(d, L.oreRefined, 8), oreUnrefined: readLe(d, L.oreUnrefined, 8),
  };
}

// Test kit: encode orbshot-core / ORE / sysvar accounts from plain objects
// with the parity-pinned offsets, and serve them through an AccountSource.
// For service and CLI tests only (exported as @orbshot/sdk/v2/testkit).

import { PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { le } from "./bytes.ts";
import { CORE_PROGRAM_ID, CorePdas, EXT, ore } from "./ids.ts";
import { ACCOUNT_TAG, LEN, MINING_STATE, OFFSETS, ORE_LAYOUT, RFLAG, STATUS, type RoundStatus } from "./layout.ts";
import type { AccountInfoLite, AccountSource } from "./read.ts";
import { encodeRules, rulesHash, type RulesV2 } from "./rules.ts";

class W {
  readonly d: Uint8Array;
  constructor(len: number, tag?: number) {
    this.d = new Uint8Array(len);
    if (tag !== undefined) {
      this.d[0] = tag;
      this.d[1] = 1;
    }
  }
  n(off: number, v: bigint | number, size: number, signed = false) {
    this.d.set(le(BigInt(v), size, signed), off);
    return this;
  }
  b(off: number, v: Uint8Array | readonly number[]) {
    this.d.set(v, off);
    return this;
  }
  k(off: number, v: PublicKey | null | undefined) {
    if (v) this.d.set(v.toBytes(), off);
    return this;
  }
}

export interface ConfigInit {
  pause?: number;
  admin?: PublicKey;
  admissionSigner: PublicKey;
  cluster?: Uint8Array;
  activeRules: Uint8Array;
  nextRoundId: bigint;
  oreProgramSlot: bigint;
}
export function encodeConfig(c: ConfigInit) {
  const o = OFFSETS.Config;
  return new W(LEN.Config, ACCOUNT_TAG.Config).n(o.pause, c.pause ?? 0, 1).k(o.admin, c.admin ?? PublicKey.default).k(o.admission_signer, c.admissionSigner)
    .b(o.cluster, c.cluster ?? new Uint8Array(32)).b(o.active_rules, c.activeRules).n(o.next_round_id, c.nextRoundId, 8)
    .n(o.ore_program_slot, c.oreProgramSlot, 8).k(o.ore_programdata, ore.programData()).d;
}

export function encodeArena(a: { hasActive: boolean; activeRound?: bigint; bindingHighWater?: bigint; lastResultRound?: bigint; lastKind?: number }) {
  const o = OFFSETS.Arena;
  return new W(LEN.Arena, ACCOUNT_TAG.Arena).n(o.has_active, a.hasActive ? 1 : 0, 1).n(o.last_kind, a.lastKind ?? 0, 1)
    .n(o.active_round, a.activeRound ?? 0n, 8).n(o.binding_high_water, a.bindingHighWater ?? 0n, 8).n(o.last_result_round, a.lastResultRound ?? 0n, 8).d;
}

export function encodeRulesAccount(r: RulesV2) {
  const bytes = encodeRules(r);
  return new W(LEN.Rules, ACCOUNT_TAG.Rules).b(8, rulesHash(bytes)).b(40, bytes).d;
}

export interface RoundInit {
  status: RoundStatus;
  flags?: (keyof typeof RFLAG)[];
  /** Raw aux bits (RAUX). */
  aux?: number;
  roundId: bigint;
  officialRound: bigint;
  rulesHash: Uint8Array;
  offerDeadline?: bigint;
  prepDeadline?: bigint;
  t0?: bigint;
  tLock?: bigint;
  tEnd?: bigint;
  settleDeadline?: bigint;
  assets?: [number, number];
  masks?: Partial<Record<keyof typeof OFFSETS.Masks, number>>;
  roster?: (PublicKey | null)[];
  grossDeposits?: bigint;
  rentPayer?: PublicKey;
  winningSquare?: number | null;
  selectionCommit?: Uint8Array;
  map?: number[];
  mapSeed?: Uint8Array;
  claimedTotal?: bigint;
}
export function encodeRound(r: RoundInit) {
  const o = OFFSETS.Round;
  const w = new W(LEN.Round, ACCOUNT_TAG.Round)
    .n(o.status, STATUS.indexOf(r.status), 1).n(o.flags, (r.flags ?? []).reduce((a, f) => a | RFLAG[f], 0), 1).n(o.aux, r.aux ?? 0, 1)
    .n(o.round_id, r.roundId, 8).n(o.official_round, r.officialRound, 8).b(o.rules_hash, r.rulesHash)
    .n(o.offer_deadline, r.offerDeadline ?? 0n, 8, true).n(o.prep_deadline, r.prepDeadline ?? 0n, 8, true).n(o.t0, r.t0 ?? 0n, 8, true)
    .n(o.t_lock, r.tLock ?? 0n, 8, true).n(o.t_end, r.tEnd ?? 0n, 8, true).n(o.settle_deadline, r.settleDeadline ?? 0n, 8, true)
    .n(o.asset_x, r.assets?.[0] ?? 0, 2).n(o.asset_y, r.assets?.[1] ?? 0, 2).n(o.gross_deposits, r.grossDeposits ?? 0n, 8)
    .n(o.winning_square, r.winningSquare ?? 255, 1).k(o.rent_payer, r.rentPayer ?? PublicKey.default)
    .b(o.selection_commit, r.selectionCommit ?? new Uint8Array(32)).b(o.map_seed, r.mapSeed ?? new Uint8Array(32)).n(o.claimed_total, r.claimedTotal ?? 0n, 8);
  if (r.map) w.b(o.map, r.map);
  const roster = r.roster ?? [];
  w.n(o.entry_count, roster.filter(Boolean).length, 1);
  roster.forEach((k, seat) => w.k(o.roster + 32 * seat, k));
  for (const [m, v] of Object.entries(r.masks ?? {})) w.n(o.m + OFFSETS.Masks[m as keyof typeof OFFSETS.Masks], v ?? 0, 4);
  return w.d;
}

export interface EntryInit {
  seat: number;
  wallet: PublicKey;
  round: PublicKey;
  extras?: number;
  miningState?: (typeof MINING_STATE)[number];
  deposit?: bigint;
  market?: [number, number];
  extraCells?: [number, number, number];
  marketPaid?: bigint;
  cap?: bigint;
  score?: bigint;
  /** bit0 revealed, bit1 scored, bit2 market paid */
  flags?: number;
}
export function encodeEntry(e: EntryInit) {
  const o = OFFSETS.Entry;
  return new W(LEN.Entry, ACCOUNT_TAG.Entry).n(o.seat, e.seat, 1).n(o.extras, e.extras ?? 0, 1).n(o.mining_state, MINING_STATE.indexOf(e.miningState ?? "DISABLED"), 1)
    .k(o.wallet, e.wallet).k(o.round, e.round).k(o.rent_payer, e.wallet).n(o.deposit, e.deposit ?? 100_000_000n, 8)
    .b(o.market, e.market ?? [255, 255]).b(o.extra_cells, e.extraCells ?? [255, 255, 255]).n(o.market_paid, e.marketPaid ?? 0n, 8).n(o.cap, e.cap ?? 0n, 8)
    .n(o.score, e.score ?? 0n, 8).n(o.flags, e.flags ?? 0, 1).d;
}

export function encodeBoard(b: { roundId: bigint; startSlot?: bigint; endSlot: bigint }) {
  const L = ORE_LAYOUT.board;
  return new W(L.len).n(0, L.disc, 1).n(L.roundId, b.roundId, 8).n(L.startSlot, b.startSlot ?? 0n, 8).n(L.endSlot, b.endSlot, 8).d;
}

export function encodeClock(slot: bigint, unix: bigint) {
  return new W(40).n(0, slot, 8).n(32, unix, 8, true).d;
}

/** Rent sysvar; default 2,575 lamports/byte × 1.0 (the rate LiteSVM / Agave 4 report). */
export function encodeRent(lamportsPerByte = 2_575n, threshold = 1.0) {
  const w = new W(17).n(0, lamportsPerByte, 8);
  new DataView(w.d.buffer).setFloat64(8, threshold, true);
  return w.d;
}

export function encodeProgramData(slot: bigint) {
  return new W(45).n(0, 3, 4).n(4, slot, 8).d;
}

export function encodeAllow(wallet: PublicKey, allowed = true) {
  const o = OFFSETS.Allow;
  return new W(LEN.Allow, ACCOUNT_TAG.Allow).n(o.allowed, allowed ? 1 : 0, 1).k(o.wallet, wallet).k(o.rent_payer, wallet).d;
}

/** In-memory AccountSource for tests. */
export class FakeAccounts implements AccountSource {
  readonly map = new Map<string, AccountInfoLite>();
  set(key: PublicKey, data: Uint8Array, owner: PublicKey = CORE_PROGRAM_ID, lamports = 1_000_000) {
    this.map.set(key.toBase58(), { data, owner, lamports });
    return this;
  }
  del(key: PublicKey) {
    this.map.delete(key.toBase58());
  }
  async getMultipleAccountsInfo(keys: PublicKey[]) {
    return keys.map((k) => this.map.get(k.toBase58()) ?? null);
  }
}

/** A minimal consistent world: config, arena, rules, board, clock, ORE pin. */
export function world(p: { rules: RulesV2; admissionSigner: PublicKey; nextRoundId: bigint; board: { roundId: bigint; endSlot: bigint }; clock: { slot: bigint; unix: bigint }; arena?: Parameters<typeof encodeArena>[0]; pause?: number }) {
  const pdas = new CorePdas();
  const hash = rulesHash(p.rules);
  const f = new FakeAccounts()
    .set(pdas.config(), encodeConfig({ admissionSigner: p.admissionSigner, activeRules: hash, nextRoundId: p.nextRoundId, oreProgramSlot: 123n, pause: p.pause }))
    .set(pdas.arena(), encodeArena(p.arena ?? { hasActive: false }))
    .set(pdas.rules(hash), encodeRulesAccount(p.rules))
    .set(EXT.oreBoard, encodeBoard(p.board), EXT.ore)
    .set(SYSVAR_CLOCK_PUBKEY, encodeClock(p.clock.slot, p.clock.unix), PublicKey.default)
    .set(ore.programData(), encodeProgramData(123n), EXT.loader)
    .set(SYSVAR_RENT_PUBKEY, encodeRent(), PublicKey.default);
  const allow = (wallet: PublicKey | string, allowed = true) => {
    const k = typeof wallet === "string" ? new PublicKey(wallet) : wallet;
    f.set(pdas.allow(k), encodeAllow(k, allowed));
  };
  return { f, pdas, hash, allow };
}

export function encodeEvidence(e: { kind: 0 | 1; round: PublicKey; timestampUs: bigint; feedIds: [number, number]; prices: [bigint, bigint]; payloadHash: Uint8Array; signer: PublicKey; rentPayer: PublicKey }) {
  const o = OFFSETS.Evidence;
  return new W(LEN.Evidence, ACCOUNT_TAG.Evidence)
    .n(o.kind, e.kind, 1).n(o.channel, 1, 1).k(o.round, e.round).n(o.timestamp_us, e.timestampUs, 8)
    .n(o.feed_ids, e.feedIds[0], 4).n(o.feed_ids + 4, e.feedIds[1], 4).n(o.prices, e.prices[0], 8, true).n(o.prices + 8, e.prices[1], 8, true)
    .b(o.payload_hash, e.payloadHash).k(o.signer, e.signer).k(o.rent_payer, e.rentPayer).d;
}

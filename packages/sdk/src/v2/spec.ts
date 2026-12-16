// TypeScript mirror of crates/orbshot-spec: the ORE map, VRF seeds, pair
// selection, selections, mining terms, completion barrier and entitlements.
// Parity: test/v2.parity.test.ts against fixtures/orbshot-core/parity.json.

import { concat, hashv, le, readLe, u32, u64, utf8 } from "./bytes.ts";

export const CELLS = 81;
export const NO_CELL = 255;
export const TILES = 25;
export const MAX_SEATS = 20;
export const MAX_MARKET_SHOTS = 2;
export const MAX_EXTRAS = 3;
export const ENTRY_LAMPORTS = 100_000_000n;
export const EXTRA_UNIT_LAMPORTS = 10_000_000n;
export const MAP_MAX_WORDS = 512;

// ------------------------------------------------------------------ ORE map

export interface MapInput {
  programId: Uint8Array;
  cluster: Uint8Array;
  orbshotRound: bigint;
  officialRound: bigint;
  rulesHash: Uint8Array;
  vrfOutput: Uint8Array;
}

export const mapSeed = (m: MapInput) =>
  hashv(utf8("orbshot:ore-map:v1"), m.programId, m.cluster, u64(m.orbshotRound), u64(m.officialRound), m.rulesHash, m.vrfOutput);

/** `map[i]` = Orbshot cell for official tile i; null if the rejection bound is exhausted. */
export function mapFromSeed(seed: Uint8Array): number[] | null {
  const cells = Array.from({ length: CELLS }, (_, i) => i);
  let block = new Uint8Array(32);
  let counter = 0;
  let word = 8;
  let used = 0;
  for (let i = 0; i < TILES; i++) {
    const range = BigInt(CELLS - i);
    const limit = ((1n << 32n) / range) * range;
    let j: number;
    for (;;) {
      if (used >= MAP_MAX_WORDS) return null;
      if (word === 8) {
        block = hashv(seed, u32(counter));
        counter++;
        word = 0;
      }
      const x = readLe(block, word * 4, 4);
      word++;
      used++;
      if (x < limit) {
        j = i + Number(x % range);
        break;
      }
    }
    [cells[i], cells[j]] = [cells[j]!, cells[i]!];
  }
  return cells.slice(0, TILES);
}

export const oreMap = (m: MapInput) => mapFromSeed(mapSeed(m));

export function tileMask(map: readonly number[], cells: readonly number[]): number {
  let m = 0;
  map.forEach((c, i) => {
    if (cells.some((x) => x !== NO_CELL && x === c)) m |= 1 << i;
  });
  return m >>> 0;
}

// ------------------------------------------------------------------ seeds and pair

export const vrfCallerSeed = (round: Uint8Array, rulesHash: Uint8Array) => hashv(utf8("orbshot:vrf:v1"), round, rulesHash);
export const mapCallerSeed = (round: Uint8Array, officialRound: bigint, selections: Uint8Array) =>
  hashv(utf8("orbshot:map-request:v1"), round, u64(officialRound), selections);
export const foldSelection = (prev: Uint8Array, seat: number, market: readonly number[], extras: readonly number[]) =>
  hashv(utf8("orbshot:selections:v1"), prev, Uint8Array.of(seat), Uint8Array.from(market), Uint8Array.from(extras));

/**
 * Uniform ordered pair (X, Y) of distinct assets: each of the n(n-1) ordered
 * pairs is equally likely (30 for six assets). Mirrors
 * `orbshot_spec::pair::select_ordered_pair` (domain `orbshot:pair:v2`).
 */
export function selectOrderedPair(round: Uint8Array, randomness: Uint8Array, assetIds: readonly number[]): [number, number] | null {
  const n = BigInt(assetIds.length);
  if (n < 2n) return null;
  const m = n * (n - 1n);
  const limit = ((1n << 64n) / m) * m;
  for (let counter = 0; counter < 32; counter++) {
    const h = hashv(utf8("orbshot:pair:v2"), round, randomness, u32(counter));
    const w = readLe(h, 0, 8);
    if (w >= limit) continue;
    const idx = w % m;
    const i = idx / (n - 1n);
    let j = idx % (n - 1n);
    if (j >= i) j += 1n;
    return [assetIds[Number(i)]!, assetIds[Number(j)]!];
  }
  return null;
}

// ------------------------------------------------------------------ selections

export interface Selection {
  market: [number, number];
  extras: [number, number, number];
}

function groupCount(g: readonly number[]): number {
  const n = g.findIndex((c) => c === NO_CELL);
  const k = n < 0 ? g.length : n;
  if (g.slice(k).some((c) => c !== NO_CELL)) throw new Error("INVALID_SELECTION");
  for (let i = 0; i < k; i++) {
    if (!Number.isInteger(g[i]) || g[i]! < 0 || g[i]! >= CELLS) throw new Error("INVALID_SELECTION");
    if (i > 0 && g[i - 1]! >= g[i]!) throw new Error(g[i - 1] === g[i] ? "DUPLICATE_CELL" : "INVALID_SELECTION");
  }
  return k;
}

/** Canonicalize: each group ascending, NO_CELL padded; extras cleared below two market shots. */
export function canonicalSelection(market: number[], extras: number[] = []): Selection {
  const m = [...market].sort((a, b) => a - b);
  const e = m.length < MAX_MARKET_SHOTS ? [] : [...extras].sort((a, b) => a - b);
  if (m.length > MAX_MARKET_SHOTS || e.length > MAX_EXTRAS) throw new Error("INVALID_SELECTION");
  const pad = <T extends number[]>(a: number[], n: number) => [...a, ...Array(n - a.length).fill(NO_CELL)] as T;
  return { market: pad(m, 2), extras: pad(e, 3) };
}

/** Same rules as `selection::validate` on chain. */
export function validateSelection(s: Selection, k: number): { market: number; extras: number } {
  if (k > MAX_EXTRAS) throw new Error("INVALID_SELECTION");
  const m = groupCount(s.market);
  const e = groupCount(s.extras);
  if (e > k || (e > 0 && m < MAX_MARKET_SHOTS)) throw new Error("INVALID_SELECTION");
  for (const x of s.extras.slice(0, e)) if (s.market.slice(0, m).includes(x)) throw new Error("DUPLICATE_CELL");
  return { market: m, extras: e };
}

// ------------------------------------------------------------------ money

export interface MiningTerms {
  extras: number;
  cells: number;
  cap: bigint;
  unit: bigint;
  dust: bigint;
}

export function miningTerms(extras: number, extraUnit = EXTRA_UNIT_LAMPORTS): MiningTerms {
  if (!Number.isInteger(extras) || extras < 0 || extras > MAX_EXTRAS) throw new Error("INVALID_SELECTION");
  if (extras === 0) return { extras: 0, cells: MAX_MARKET_SHOTS, cap: 0n, unit: 0n, dust: 0n };
  const cells = MAX_MARKET_SHOTS + extras;
  const cap = BigInt(extras) * extraUnit;
  const unit = cap / BigInt(cells);
  return { extras, cells, cap, unit, dust: cap - unit * BigInt(cells) };
}

/** ORE setup an authority must fund before its first deploy (from chain reads). */
export function setupCost(p: { minerExists: boolean; minerCheckpointFee: bigint; authorityLamports: bigint; minerRent: bigint; checkpointFee: bigint; authorityFloorRent: bigint }): bigint {
  let s = 0n;
  if (!p.minerExists) s += p.minerRent + p.checkpointFee;
  else if (p.minerCheckpointFee === 0n) s += p.checkpointFee;
  // The program funds the authority up to its rent floor.
  if (p.authorityLamports < p.authorityFloorRent) s += p.authorityFloorRent - p.authorityLamports;
  return s;
}

/** Market entitlement of `seat` in a finalized round (sparse roster). */
export function finalizedEntitlement(seat: number, funded: number, entry: bigint, valid: number, winners: number): bigint {
  const bit = 1 << seat;
  if (!(funded & bit) || winners === 0) throw new Error("INVALID_ROSTER");
  if (!(valid & bit)) return entry;
  if (!(winners & bit)) return 0n;
  const pool = BigInt(popcount(valid)) * entry;
  const w = BigInt(popcount(winners));
  const q = pool / w;
  const r = pool % w;
  let rank = 0n;
  for (let s = 0; s < seat; s++) if (winners & (1 << s)) rank++;
  return q + (rank < r ? 1n : 0n);
}

export function popcount(x: number): number {
  let n = 0;
  for (let v = x >>> 0; v; v &= v - 1) n++;
  return n;
}

// ------------------------------------------------------------------ completion barrier (PRD §4.4)

export interface SeatMasks {
  funded: number;
  market: number;
  release: number;
  resolved: number;
  noDeploy: number;
  checkpoint: number;
  sol: number;
  ore: number;
}

export const clearedSeats = (m: SeatMasks) => (m.funded & m.market & m.release & m.resolved & (m.noDeploy | (m.checkpoint & m.sol & m.ore))) >>> 0;
export const outstandingSeats = (m: SeatMasks) => (m.funded & ~clearedSeats(m)) >>> 0;

export function seatList(mask: number): number[] {
  const out: number[] = [];
  for (let s = 0; s < MAX_SEATS; s++) if (mask & (1 << s)) out.push(s);
  return out;
}

export const _internal = { le, concat };

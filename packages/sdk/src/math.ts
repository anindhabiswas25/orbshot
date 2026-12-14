// Deterministic scoring and payout math (PRD §9.1, §10.1). Mirrors
// programs/orbshot/src/math.rs operation for operation. BigInt division
// truncates toward zero, like Rust i128.

import { OrbshotError } from "./errors.ts";

export const R = 1_000_000_000n; // parts per billion
export const U = 1_000_000n; // micro-cells per cell
export const GRID = 9;
export const CELLS = GRID * GRID;
export const MAX_PRICE = 1_000_000_000_000_000n; // 10^15
export const MIN_STEP_PPB = 5_000n;
export const MAX_STEP_PPB = 2_000_000n;
export const MAX_SHOTS = 2;
export const MAX_SEATS = 20;

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Orb coordinate on one axis, micro-cells. */
export function coordinate(open: bigint, close: bigint, stepPpb: bigint): bigint {
  if (!(0n < open && open <= MAX_PRICE && 0n < close && close <= MAX_PRICE)) {
    throw new OrbshotError("InvalidPrice");
  }
  if (stepPpb < MIN_STEP_PPB || stepPpb > MAX_STEP_PPB) throw new OrbshotError("InvalidStep");
  const delta = close - open;
  if (abs(delta) > open) throw new OrbshotError("InvalidPrice"); // v1 max 100% return
  return (delta * R * U) / (open * stepPpb);
}

/** Center of a 0-based row-major cell in micro-cells. Cell 40 is (0, 0). */
export function cellCenter(cell: number): [bigint, bigint] {
  if (!Number.isInteger(cell) || cell < 0 || cell >= CELLS) throw new OrbshotError("InvalidCell");
  return [BigInt((cell % GRID) - 4) * U, BigInt(4 - Math.floor(cell / GRID)) * U];
}

/** Canonical shot list: 1–2 cells, each < 81, strictly ascending. */
export function validateCells(cells: readonly number[]): void {
  if (cells.length < 1 || cells.length > MAX_SHOTS) throw new OrbshotError("InvalidShotCount");
  if (cells.some((c) => !Number.isInteger(c) || c < 0 || c >= CELLS)) throw new OrbshotError("InvalidCell");
  if (cells.length === 2) {
    if (cells[0] === cells[1]) throw new OrbshotError("DuplicateCell");
    if (cells[0]! > cells[1]!) throw new OrbshotError("InvalidCell");
  }
}

export function cellScore(cell: number, x: bigint, y: bigint): bigint {
  const [cx, cy] = cellCenter(cell);
  return abs(cx - x) + abs(cy - y);
}

export function entryScore(cells: readonly number[], x: bigint, y: bigint): bigint {
  validateCells(cells);
  return cells.map((c) => cellScore(c, x, y)).reduce((a, b) => (b < a ? b : a));
}

export interface WinnerSet {
  bestScore: bigint | null;
  winnerBitmap: number;
}

export const EMPTY_WINNER_SET: WinnerSet = { bestScore: null, winnerBitmap: 0 };

/** Fold one scored seat into the running winner set (order-independent). */
export function foldWinner(set: WinnerSet, seat: number, score: bigint): WinnerSet {
  const bit = (1 << seat) >>> 0;
  if (set.bestScore !== null && score > set.bestScore) return set;
  if (set.bestScore !== null && score === set.bestScore) {
    return { bestScore: score, winnerBitmap: (set.winnerBitmap | bit) >>> 0 };
  }
  return { bestScore: score, winnerBitmap: bit };
}

const popcount = (v: number) => {
  let n = 0;
  for (let b = v >>> 0; b; b &= b - 1) n++;
  return n;
};

const lowMask = (count: number) => (count >= 32 ? 0xffff_ffff : ((1 << count) >>> 0) - 1);

/** Lamports owed to `seat` in a finalized round (PRD §9.1). */
export function finalizedEntitlement(
  seat: number,
  entryCount: number,
  entryLamports: bigint,
  validBitmap: number,
  winnerBitmap: number,
): bigint {
  if (seat < 0 || seat >= entryCount || entryCount > MAX_SEATS) throw new OrbshotError("InvalidRoster");
  const mask = lowMask(entryCount);
  if ((validBitmap & ~mask) !== 0 || (winnerBitmap & ~validBitmap) !== 0 || winnerBitmap === 0) {
    throw new OrbshotError("InvalidRoster");
  }
  const bit = (1 << seat) >>> 0;
  if ((validBitmap & bit) === 0) return entryLamports;
  if ((winnerBitmap & bit) === 0) return 0n;
  const pool = BigInt(popcount(validBitmap)) * entryLamports;
  const w = BigInt(popcount(winnerBitmap));
  const q = pool / w;
  const r = pool % w;
  const rank = BigInt(popcount(winnerBitmap & (bit - 1)));
  return q + (rank < r ? 1n : 0n);
}

export function cancelledEntitlement(entryLamports: bigint): bigint {
  return entryLamports;
}

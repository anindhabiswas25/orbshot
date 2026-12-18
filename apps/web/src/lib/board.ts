// Board geometry (ORB-UX-001 §5). Pure, unit tested.
//
// Cells are row-major 0..80, cell 40 is the centre (row 4, column 4). Each
// axis is a signed integer in millionths of one cell, X right and Y up.
// For board size S and cell width W = S/9:
//   screenX = S/2 + W · x / 1,000,000
//   screenY = S/2 − W · y / 1,000,000
// Native precision is kept until this conversion. Display never clips the
// score: a point outside the board becomes an edge marker with the raw value.

export const GRID = 9;
export const CELLS = GRID * GRID;
export const CENTER = 40;
export const MICRO = 1_000_000n;

export const rowOf = (cell: number) => Math.floor(cell / GRID);
export const colOf = (cell: number) => cell % GRID;
export const cellAt = (row: number, col: number) => row * GRID + col;

/** Centre of a cell in micro-cells: ((col − 4)·10^6, (4 − row)·10^6). */
export function cellCenterMicro(cell: number): { x: bigint; y: bigint } {
  if (!Number.isInteger(cell) || cell < 0 || cell >= CELLS) throw new Error(`cell ${cell} out of range`);
  return { x: BigInt(colOf(cell) - 4) * MICRO, y: BigInt(4 - rowOf(cell)) * MICRO };
}

/**
 * Screen position of a coordinate. Uses bigint → number only at the very
 * end (the division by 10^6 is done on the scaled product so 1-micro steps
 * are preserved for any realistic board size).
 */
export function toScreen(size: number, xMicro: bigint, yMicro: bigint): { x: number; y: number } {
  const w = size / GRID;
  return { x: size / 2 + (w * Number(xMicro)) / 1e6, y: size / 2 - (w * Number(yMicro)) / 1e6 };
}

/** Half the board in micro-cells (4.5 cells). */
export const HALF_MICRO = 4_500_000n;

export type EdgeSide = "left" | "right" | "top" | "bottom";

/**
 * Inside the 9×9 board, or which edges it is beyond. A point exactly on the
 * outer edge counts as inside (drawn on the border).
 */
export function placement(xMicro: bigint, yMicro: bigint): { inside: boolean; sides: EdgeSide[] } {
  const sides: EdgeSide[] = [];
  if (xMicro < -HALF_MICRO) sides.push("left");
  if (xMicro > HALF_MICRO) sides.push("right");
  if (yMicro > HALF_MICRO) sides.push("top");
  if (yMicro < -HALF_MICRO) sides.push("bottom");
  return { inside: sides.length === 0, sides };
}

/** Where to draw an off-board marker: the point clamped to the edge, for DISPLAY only. */
export function edgeMarker(size: number, xMicro: bigint, yMicro: bigint, inset = 0): { x: number; y: number } {
  const p = toScreen(size, xMicro, yMicro);
  return { x: Math.min(size - inset, Math.max(inset, p.x)), y: Math.min(size - inset, Math.max(inset, p.y)) };
}

/** Cell under a coordinate (for "nearest cell" text), or null when off board. Never used for scoring. */
export function cellUnder(xMicro: bigint, yMicro: bigint): number | null {
  if (!placement(xMicro, yMicro).inside) return null;
  // round half away from zero in cell units
  const r = (v: bigint) => {
    const q = (v < 0n ? -v : v) + MICRO / 2n;
    const c = Number(q / MICRO);
    return v < 0n ? -c : c;
  };
  const col = Math.min(4, Math.max(-4, r(xMicro))) + 4;
  const row = 4 - Math.min(4, Math.max(-4, r(yMicro)));
  return cellAt(row, col);
}

/** Manhattan distance in micro-cells between a coordinate and a cell centre (as the program scores). */
export function distanceMicro(cell: number, xMicro: bigint, yMicro: bigint): bigint {
  const c = cellCenterMicro(cell);
  const dx = xMicro - c.x;
  const dy = yMicro - c.y;
  return (dx < 0n ? -dx : dx) + (dy < 0n ? -dy : dy);
}

export const ROW_LABELS = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
export const cellName = (cell: number) => `${ROW_LABELS[rowOf(cell)]}${colOf(cell) + 1}`;

/** Roving focus: arrow-key neighbour within the grid (no wrap). */
export function moveFocus(cell: number, key: string): number {
  const r = rowOf(cell);
  const c = colOf(cell);
  switch (key) {
    case "ArrowUp": return r > 0 ? cell - GRID : cell;
    case "ArrowDown": return r < GRID - 1 ? cell + GRID : cell;
    case "ArrowLeft": return c > 0 ? cell - 1 : cell;
    case "ArrowRight": return c < GRID - 1 ? cell + 1 : cell;
    case "Home": return cellAt(r, 0);
    case "End": return cellAt(r, GRID - 1);
    default: return cell;
  }
}

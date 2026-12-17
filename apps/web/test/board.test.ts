import { describe, expect, it } from "vitest";
import { cellCenterMicro, cellName, cellUnder, distanceMicro, edgeMarker, moveFocus, placement, toScreen, CENTER } from "../src/lib/board.ts";

describe("board geometry (ORB-UX-001 §5)", () => {
  const S = 900; // W = 100

  it("centre cell 40 maps to the board centre", () => {
    expect(cellCenterMicro(CENTER)).toEqual({ x: 0n, y: 0n });
    expect(toScreen(S, 0n, 0n)).toEqual({ x: 450, y: 450 });
  });

  it("all four corner cells map to their cell centres", () => {
    // cell 0 = top-left (row 0, col 0): (-4, +4) cells
    expect(cellCenterMicro(0)).toEqual({ x: -4_000_000n, y: 4_000_000n });
    expect(toScreen(S, -4_000_000n, 4_000_000n)).toEqual({ x: 50, y: 50 });
    // cell 8 = top-right
    expect(cellCenterMicro(8)).toEqual({ x: 4_000_000n, y: 4_000_000n });
    expect(toScreen(S, 4_000_000n, 4_000_000n)).toEqual({ x: 850, y: 50 });
    // cell 72 = bottom-left
    expect(cellCenterMicro(72)).toEqual({ x: -4_000_000n, y: -4_000_000n });
    expect(toScreen(S, -4_000_000n, -4_000_000n)).toEqual({ x: 50, y: 850 });
    // cell 80 = bottom-right
    expect(cellCenterMicro(80)).toEqual({ x: 4_000_000n, y: -4_000_000n });
    expect(toScreen(S, 4_000_000n, -4_000_000n)).toEqual({ x: 850, y: 850 });
  });

  it("outer board corners are exactly the screen corners (X right, Y up)", () => {
    expect(toScreen(S, -4_500_000n, 4_500_000n)).toEqual({ x: 0, y: 0 });
    expect(toScreen(S, 4_500_000n, -4_500_000n)).toEqual({ x: 900, y: 900 });
  });

  it("keeps one-micro precision until rendering", () => {
    const a = toScreen(S, 1n, 0n).x;
    expect(a).toBeGreaterThan(450);
    expect(a - 450).toBeCloseTo(0.0001, 10);
  });

  it("off-board points are flagged with their sides, edge marker is display-only", () => {
    expect(placement(4_500_000n, 0n).inside).toBe(true);
    expect(placement(4_500_001n, 0n)).toEqual({ inside: false, sides: ["right"] });
    expect(placement(-9_000_000n, -9_000_000n)).toEqual({ inside: false, sides: ["left", "bottom"] });
    expect(edgeMarker(S, 12_000_000n, 0n, 10)).toEqual({ x: 890, y: 450 });
    // scoring uses the raw value, never the clipped marker
    expect(distanceMicro(8, 12_000_000n, 4_000_000n)).toBe(8_000_000n);
  });

  it("scores with Manhattan distance to the cell centre", () => {
    expect(distanceMicro(40, 1_250_000n, -750_000n)).toBe(2_000_000n);
    expect(distanceMicro(41, 1_250_000n, -750_000n)).toBe(1_000_000n);
  });

  it("names cells and finds the cell under a point", () => {
    expect(cellName(0)).toBe("A1");
    expect(cellName(40)).toBe("E5");
    expect(cellName(80)).toBe("I9");
    expect(cellUnder(0n, 0n)).toBe(40);
    expect(cellUnder(-4_400_000n, 4_400_000n)).toBe(0);
    expect(cellUnder(5_000_000n, 0n)).toBeNull();
  });

  it("roving focus moves within the grid without wrapping", () => {
    expect(moveFocus(40, "ArrowUp")).toBe(31);
    expect(moveFocus(40, "ArrowRight")).toBe(41);
    expect(moveFocus(0, "ArrowLeft")).toBe(0);
    expect(moveFocus(0, "ArrowUp")).toBe(0);
    expect(moveFocus(80, "ArrowDown")).toBe(80);
    expect(moveFocus(44, "Home")).toBe(36);
    expect(moveFocus(36, "End")).toBe(44);
  });
});

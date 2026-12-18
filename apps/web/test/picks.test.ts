import { describe, expect, it } from "vitest";
import { initialPicks, markerFor, needsSend, nextRevision, picksReducer as R, type PickState } from "../src/state/picks.ts";

const tap = (s: PickState, cell: number, tool: "market" | "extra" = "market") => R(s, { type: "tap", cell, tool });

describe("pick rules (ORB-UX-001 §5)", () => {
  it("places two numbered market shots, then requires an explicit replace", () => {
    let s = tap(tap(initialPicks(0), 10), 20);
    expect(s.desired.market).toEqual([10, 20]);
    s = tap(s, 30);
    expect(s.desired.market).toEqual([10, 20]); // never silently replaced
    expect(s.notice).toMatch(/Select shot 1 or 2/);
    s = R(s, { type: "select-replace", group: "market", index: 0 });
    s = tap(s, 30);
    expect(s.desired.market).toEqual([30, 20]);
  });

  it("tapping your own marker selects it instead of duplicating", () => {
    let s = tap(tap(initialPicks(0), 10), 20);
    s = tap(s, 20);
    expect(s.desired.market).toEqual([10, 20]);
    expect(s.replace).toEqual({ group: "market", index: 1 });
    s = tap(s, 21);
    expect(s.desired.market).toEqual([10, 21]);
  });

  it("refuses extras in the lab (k = 0)", () => {
    const s = tap(tap(tap(initialPicks(0), 10), 20), 30, "extra");
    expect(s.desired.extras).toEqual([]);
    expect(s.notice).toMatch(/not part of this round/);
  });

  it("requires both market shots before extras, up to k", () => {
    let s = tap(initialPicks(2), 10);
    s = tap(s, 30, "extra");
    expect(s.desired.extras).toEqual([]);
    s = tap(s, 20);
    s = tap(tap(s, 30, "extra"), 31, "extra");
    expect(s.desired.extras).toEqual([30, 31]);
    s = tap(s, 32, "extra");
    expect(s.desired.extras).toEqual([30, 31]);
  });

  it("rejects a duplicate cell across groups", () => {
    let s = tap(tap(initialPicks(3), 10), 20);
    s = tap(s, 10, "extra"); // selects market shot 1, does not add an extra
    expect(s.desired.extras).toEqual([]);
    expect(s.replace?.group).toBe("market");
  });

  it("removing a market shot with extras asks first, then clears extras atomically", () => {
    let s = tap(tap(tap(initialPicks(1), 10), 20), 30, "extra");
    s = R(s, { type: "remove", group: "market", index: 0 });
    expect(s.confirmClear).toEqual({ cell: 10 });
    expect(s.desired.extras).toEqual([30]);
    s = R(s, { type: "confirm-clear", yes: true });
    expect(s.desired).toEqual({ market: [20], extras: [] });
  });

  it("tracks pending vs confirmed revisions and ignores stale acks", () => {
    let s = tap(tap(initialPicks(0), 10), 20);
    expect(needsSend(s)).toBe(true);
    expect(nextRevision(s)).toBe(1);
    s = R(s, { type: "sent", rev: { revision: 1, market: [10, 20], extras: [] } });
    expect(markerFor(s, 10)?.state).toBe("pending");
    s = R(s, { type: "acked", revision: 7 }); // stale
    expect(s.confirmed).toBeNull();
    s = R(s, { type: "acked", revision: 1 });
    expect(s.confirmed?.revision).toBe(1);
    expect(markerFor(s, 10)?.state).toBe("confirmed");
    expect(needsSend(s)).toBe(false);
    s = R(s, { type: "select-replace", group: "market", index: 1 });
    s = tap(s, 21);
    expect(markerFor(s, 10)?.state).toBe("confirmed");
    expect(markerFor(s, 21)?.state).toBe("pending");
    expect(nextRevision(s)).toBe(2);
  });

  it("keeps a refused last-second edit visible", () => {
    let s = tap(tap(initialPicks(0), 10), 20);
    s = R(s, { type: "sent", rev: { revision: 1, market: [10, 20], extras: [] } });
    s = R(s, { type: "rejected", revision: 1, reason: "Locked at t12" });
    expect(s.lost).toEqual({ revision: 1, reason: "Locked at t12" });
    expect(s.inflight).toBeNull();
  });

  it("owner read-back restores only a newer revision", () => {
    let s = R(initialPicks(0), { type: "restore", rev: { revision: 4, market: [1, 2], extras: [] } });
    expect(s.desired.market).toEqual([1, 2]);
    s = R(s, { type: "restore", rev: { revision: 3, market: [5, 6], extras: [] } });
    expect(s.confirmed?.market).toEqual([1, 2]);
  });
});

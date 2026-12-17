// Private pick editing (ORB-UX-001 §5). Pure reducer: no I/O, no storage.
//
// * Two numbered market shots; extras (mining-only) only after both market
//   shots and only up to the signed package k (always 0 in the lab).
// * No duplicate cell within one wallet, across both groups.
// * When full, the player explicitly selects a marker to replace: a market
//   shot is never replaced silently.
// * Dropping to one market shot clears every extra in the same revision;
//   the reducer asks for confirmation first when extras exist.
// * `desired` is what the player wants; `confirmed` is the last revision the
//   PER accepted (solid marker); `inflight` is the revision being sent
//   (dashed marker). Only `desired` changes on a tap.

export type Group = "market" | "extra";
export interface Sel {
  market: number[];
  extras: number[];
}
export interface Rev extends Sel {
  revision: number;
}

export interface PickState {
  k: number;
  desired: Sel;
  confirmed: Rev | null;
  inflight: Rev | null;
  replace: { group: Group; index: number } | null;
  confirmClear: { cell: number } | null;
  notice: string | null;
  /** The last edit that did not land, kept visible (e.g. a last-second edit refused at t12). */
  lost: { revision: number; reason: string } | null;
}

export type PickAction =
  | { type: "tap"; cell: number; tool: Group }
  | { type: "select-replace"; group: Group; index: number }
  | { type: "cancel-replace" }
  | { type: "remove"; group: Group; index: number; confirmed?: boolean }
  | { type: "confirm-clear"; yes: boolean }
  | { type: "sent"; rev: Rev }
  | { type: "acked"; revision: number }
  | { type: "rejected"; revision: number; reason: string }
  | { type: "restore"; rev: Rev }
  | { type: "reset"; k: number };

export const initialPicks = (k: number): PickState => ({
  k, desired: { market: [], extras: [] }, confirmed: null, inflight: null, replace: null, confirmClear: null, notice: null, lost: null,
});

const has = (s: Sel, cell: number) => s.market.includes(cell) || s.extras.includes(cell);
const same = (a: Sel, b: Sel) => key(a) === key(b);
export const key = (s: Sel) => `${[...s.market].sort((x, y) => x - y).join(",")}|${[...s.extras].sort((x, y) => x - y).join(",")}`;

function removeAt(s: Sel, group: Group, index: number): Sel {
  if (group === "extra") return { market: s.market, extras: s.extras.filter((_, i) => i !== index) };
  const market = s.market.filter((_, i) => i !== index);
  // Fewer than two market shots: extras are cleared atomically in the same revision.
  return { market, extras: market.length < 2 ? [] : s.extras };
}

export function picksReducer(st: PickState, a: PickAction): PickState {
  switch (a.type) {
    case "reset":
      return initialPicks(a.k);
    case "tap": {
      const d = st.desired;
      if (!Number.isInteger(a.cell) || a.cell < 0 || a.cell > 80) return st;
      // Tapping your own marker selects it (for removal or replacement); it never duplicates.
      const mi = d.market.indexOf(a.cell);
      const ei = d.extras.indexOf(a.cell);
      if (mi >= 0) return { ...st, replace: { group: "market", index: mi }, notice: `Shot ${mi + 1} selected. Tap another cell to move it, or remove it.` };
      if (ei >= 0) return { ...st, replace: { group: "extra", index: ei }, notice: `Extra ${ei + 1} selected. Tap another cell to move it, or remove it.` };
      if (st.replace) {
        const { group, index } = st.replace;
        if (group === "market") {
          const market = [...d.market];
          market[index] = a.cell;
          return { ...st, desired: { market, extras: d.extras }, replace: null, notice: `Shot ${index + 1} moved.` };
        }
        const extras = [...d.extras];
        extras[index] = a.cell;
        return { ...st, desired: { market: d.market, extras }, replace: null, notice: `Extra ${index + 1} moved.` };
      }
      if (a.tool === "market") {
        if (d.market.length < 2) return { ...st, desired: { market: [...d.market, a.cell], extras: d.extras }, notice: null };
        return { ...st, notice: "Both shots are placed. Select shot 1 or 2 to replace it." };
      }
      if (st.k === 0) return { ...st, notice: "Extra mining picks are not part of this round." };
      if (d.market.length < 2) return { ...st, notice: "Place both market shots before adding extras." };
      if (d.extras.length < st.k) return { ...st, desired: { market: d.market, extras: [...d.extras, a.cell] }, notice: null };
      return { ...st, notice: `All ${st.k} extras are placed. Select one to replace it.` };
    }
    case "select-replace": {
      const n = a.group === "market" ? st.desired.market.length : st.desired.extras.length;
      if (a.index < 0 || a.index >= n) return st;
      return { ...st, replace: { group: a.group, index: a.index }, notice: null };
    }
    case "cancel-replace":
      return { ...st, replace: null, notice: null };
    case "remove": {
      const d = st.desired;
      if (a.group === "market" && d.extras.length > 0 && d.market.length === 2 && !a.confirmed) {
        const cell = d.market[a.index];
        if (cell === undefined) return st;
        return { ...st, confirmClear: { cell }, notice: "Removing a market shot also clears your extras." };
      }
      return { ...st, desired: removeAt(d, a.group, a.index), replace: null, confirmClear: null, notice: null };
    }
    case "confirm-clear": {
      if (!st.confirmClear) return st;
      if (!a.yes) return { ...st, confirmClear: null, notice: null };
      const i = st.desired.market.indexOf(st.confirmClear.cell);
      return { ...st, desired: removeAt(st.desired, "market", i), confirmClear: null, replace: null, notice: "Extras cleared with the market shot." };
    }
    case "sent":
      return { ...st, inflight: a.rev };
    case "acked": {
      if (!st.inflight || st.inflight.revision !== a.revision) return st; // stale ack
      if (st.confirmed && st.confirmed.revision >= a.revision) return { ...st, inflight: null };
      return { ...st, confirmed: st.inflight, inflight: null, lost: null };
    }
    case "rejected": {
      if (!st.inflight || st.inflight.revision !== a.revision) return st;
      return { ...st, inflight: null, lost: { revision: a.revision, reason: a.reason } };
    }
    case "restore": {
      // Owner read-back (after reconnect): accept only a newer revision.
      if (st.confirmed && st.confirmed.revision >= a.rev.revision) return st;
      const desired = st.confirmed === null && st.desired.market.length === 0 ? { market: a.rev.market, extras: a.rev.extras } : st.desired;
      return { ...st, confirmed: a.rev, desired };
    }
  }
}

/** Whether the desired selection differs from what is confirmed or in flight. */
export function needsSend(st: PickState): boolean {
  const base = st.inflight ?? st.confirmed;
  if (!base) return st.desired.market.length > 0 || st.desired.extras.length > 0;
  return !same(base, st.desired);
}

export function nextRevision(st: PickState): number {
  return Math.max(st.confirmed?.revision ?? 0, st.inflight?.revision ?? 0) + 1;
}

/** Marker status for a cell, for rendering: confirmed (solid) or pending (dashed). */
export function markerFor(st: PickState, cell: number): { group: Group; index: number; state: "confirmed" | "pending" } | null {
  const mi = st.desired.market.indexOf(cell);
  const ei = st.desired.extras.indexOf(cell);
  if (mi < 0 && ei < 0) return null;
  const group: Group = mi >= 0 ? "market" : "extra";
  const c = st.confirmed;
  // Solid only when the PER holds this cell in the same group; a moved or new marker stays dashed.
  const isConfirmed = !!c && (group === "market" ? c.market.includes(cell) : c.extras.includes(cell));
  return { group, index: mi >= 0 ? mi : ei, state: isConfirmed ? "confirmed" : "pending" };
}

export const hasCell = has;

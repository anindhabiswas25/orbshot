// The board (ORB-UX-001 §5): an accessible 9×9 grid of buttons under an
// independent, pointer-transparent SVG overlay. One instance stays mounted;
// the orb is moved on animation frames from the market store, never through
// React re-renders, and only to received points (bounded interpolation
// between known points, ≤ 120 ms, none under reduced motion).
import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";
import { CELLS, CENTER, cellName, colOf, moveFocus, placement, rowOf, toScreen, edgeMarker, ROW_LABELS } from "../lib/board.ts";
import { interpolate, orbView, type Watch } from "../state/market.ts";
import { markerFor, type Group, type PickState } from "../state/picks.ts";
import { telemetry, wallNow } from "../data/telemetry.ts";
import { returnPct } from "../lib/units.ts";

const S = 900; // SVG units; one cell = 100, so micro-cells map exactly.
const INTERP_MS = 120;

export interface MarketSource {
  sub: (f: () => void) => () => void;
  get: () => { tick: MarketTickV2 | null; watch: Watch; silentMs: number; receivedAtMs: number };
}

export interface BoardProps {
  market: MarketSource;
  /** Only ticks of this round are drawn (null: draw nothing live). */
  roundId: string | null;
  picks?: PickState | null;
  interactive?: boolean;
  tool?: Group;
  onTap?: (cell: number) => void;
  /** Revealed cells of others (results), the verified endpoint (results), winning cells. */
  endpoint?: { x: bigint; y: bigint; label: string } | null;
  highlight?: number[];
  compact?: boolean;
  label?: string;
  showTrail?: boolean;
  onOrbLabel?: (label: string, mode: string) => void;
}

export const Board = memo(function Board(p: BoardProps) {
  const [focus, setFocus] = useState(CENTER);
  const cellRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const svg = useRef<SVGSVGElement>(null);
  const orb = useRef<SVGCircleElement>(null);
  const halo = useRef<SVGCircleElement>(null);
  const edge = useRef<SVGGElement>(null);
  const edgeText = useRef<SVGTextElement>(null);
  const trail = useRef<SVGPolylineElement>(null);
  const lastLabel = useRef("");

  // ------------------------------------------------------------ orb loop
  useEffect(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let raf = 0;
    let from: { x: number; y: number } | null = null;
    let to: { x: number; y: number } | null = null;
    let startedAt = 0;
    let lastSeq: string | null = null;
    let lastRound: string | null = null;
    let pendingPaint: { round: string; seq: string; epoch: string; received: number; t0: number } | null = null;
    const pts: { x: number; y: number }[] = [];

    const apply = () => {
      const m = p.market.get();
      const t = m.tick && p.roundId && m.tick.round_id === p.roundId ? m.tick : null;
      const v = orbView(t, m.watch, m.silentMs);
      const label = `${v.label}|${v.mode}`;
      if (label !== lastLabel.current) {
        lastLabel.current = label;
        p.onOrbLabel?.(v.label, v.mode);
      }
      const show = v.show && v.x !== null && v.y !== null;
      if (t?.round_id !== lastRound) {
        lastRound = t?.round_id ?? null;
        pts.length = 0;
        from = to = null;
      }
      if (!show) {
        orb.current?.setAttribute("visibility", "hidden");
        halo.current?.setAttribute("visibility", "hidden");
        edge.current?.setAttribute("visibility", "hidden");
        to = null;
        return;
      }
      const inside = placement(v.x!, v.y!).inside;
      const target = inside ? toScreen(S, v.x!, v.y!) : edgeMarker(S, v.x!, v.y!, 14);
      if (!to || to.x !== target.x || to.y !== target.y) {
        from = to ? interpolate(from, to, performance.now() - startedAt, INTERP_MS) : null;
        to = target;
        startedAt = performance.now();
        if (inside && (pts.length === 0 || pts[pts.length - 1]!.x !== target.x || pts[pts.length - 1]!.y !== target.y)) {
          pts.push(target);
          if (pts.length > 40) pts.shift();
        }
      }
      if (t && t.sequence !== lastSeq) {
        lastSeq = t.sequence;
        pendingPaint = { round: t.round_id, seq: t.sequence, epoch: t.epoch, received: m.receivedAtMs, t0: Number(t.timing.t0) * 1000 };
      }
      const pos = reduce ? to : interpolate(from, to, performance.now() - startedAt, INTERP_MS);
      const o = orb.current!, h = halo.current!;
      o.setAttribute("cx", String(pos.x));
      o.setAttribute("cy", String(pos.y));
      h.setAttribute("cx", String(pos.x));
      h.setAttribute("cy", String(pos.y));
      o.setAttribute("visibility", inside ? "visible" : "hidden");
      h.setAttribute("visibility", inside ? "visible" : "hidden");
      o.setAttribute("data-mode", v.mode);
      h.setAttribute("data-mode", v.mode);
      if (!inside) {
        edge.current!.setAttribute("visibility", "visible");
        edge.current!.setAttribute("transform", `translate(${pos.x} ${pos.y})`);
        const cx = (Number(v.x) / 1e6).toFixed(2), cy = (Number(v.y) / 1e6).toFixed(2);
        edgeText.current!.textContent = `off board · ${cx}, ${cy} cells`;
      } else edge.current!.setAttribute("visibility", "hidden");
      if (trail.current) trail.current.setAttribute("points", p.showTrail && !reduce ? pts.map((q) => `${q.x},${q.y}`).join(" ") : "");
    };

    const loop = (ts: number) => {
      telemetry.frame(ts);
      apply();
      if (pendingPaint) {
        // The frame after the DOM update: the observable paint.
        const pp = pendingPaint;
        pendingPaint = null;
        requestAnimationFrame(() => {
          const painted = wallNow();
          svg.current?.setAttribute("data-painted-round", pp.round);
          svg.current?.setAttribute("data-painted-seq", pp.seq);
          telemetry.paint({ round: pp.round, seq: pp.seq, epoch: pp.epoch, received_ms: pp.received, painted_ms: painted, t0_ms: pp.t0 });
        });
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [p.market, p.roundId, p.showTrail, p.onOrbLabel]);

  // ------------------------------------------------------------ keyboard
  const onKey = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const next = moveFocus(focus, e.key);
    if (next !== focus) {
      e.preventDefault();
      setFocus(next);
      cellRefs.current[next]?.focus();
    }
  }, [focus]);

  const ep = p.endpoint ? toScreen(S, p.endpoint.x, p.endpoint.y) : null;
  const epInside = p.endpoint ? placement(p.endpoint.x, p.endpoint.y).inside : true;
  const epDraw = p.endpoint ? (epInside ? ep! : edgeMarker(S, p.endpoint.x, p.endpoint.y, 14)) : null;

  return (
    <div className="board" data-size={p.compact ? "compact" : undefined}>
      <div className="cells" role="grid" aria-label={p.label ?? "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5."} onKeyDown={onKey} aria-readonly={!p.interactive}>
        {Array.from({ length: 9 }, (_, r) => (
          <div role="row" key={r}>
            {Array.from({ length: 9 }, (_, c) => {
              const cell = r * 9 + c;
              const mk = p.picks ? markerFor(p.picks, cell) : null;
              const rep = p.picks?.replace;
              const selected = !!(mk && rep && rep.group === mk.group && rep.index === mk.index);
              const name = cellName(cell);
              const desc = mk ? `${mk.group === "market" ? `shot ${mk.index + 1}` : `extra E${mk.index + 1}`}, ${mk.state === "confirmed" ? "saved" : "sending"}${selected ? ", selected to move" : ""}` : "empty";
              return (
                <div role="gridcell" key={cell} style={{ display: "contents" }}>
                  <button
                    ref={(el) => void (cellRefs.current[cell] = el)}
                    type="button"
                    className={`cell${cell === CENTER ? " center" : ""}${p.interactive ? " interactive" : ""}${p.highlight?.includes(cell) ? " hit" : ""}`}
                    tabIndex={cell === focus ? 0 : -1}
                    aria-label={`${name}${cell === CENTER ? " (centre)" : ""}: ${desc}`}
                    aria-disabled={!p.interactive}
                    data-cell={cell}
                    onFocus={() => setFocus(cell)}
                    onClick={() => p.interactive && p.onTap?.(cell)}
                  >
                    {mk && <Marker group={mk.group} index={mk.index} state={mk.state} selected={selected} />}
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <svg ref={svg} className="overlay" viewBox={`0 0 ${S} ${S}`} aria-hidden="true" focusable="false">
        {/* centre reference, independent of the orb */}
        <line x1={S / 2 - 14} y1={S / 2} x2={S / 2 + 14} y2={S / 2} stroke="#52665c" strokeWidth="2" />
        <line x1={S / 2} y1={S / 2 - 14} x2={S / 2} y2={S / 2 + 14} stroke="#52665c" strokeWidth="2" />
        <polyline ref={trail} fill="none" stroke="#9ae6b4" strokeOpacity="0.35" strokeWidth="3" strokeLinejoin="round" points="" />
        <circle ref={halo} r="26" fill="#e7fff0" fillOpacity="0.12" visibility="hidden" className="orb-halo" />
        <circle ref={orb} r="13" fill="#e7fff0" visibility="hidden" className="orb" />
        <g ref={edge} visibility="hidden">
          <path d="M -14 -14 L 14 0 L -14 14 Z" fill="#f2c675" />
          <text ref={edgeText} y="-22" textAnchor="middle" fontSize="22" fill="#f2c675" />
        </g>
        {epDraw && (
          <g data-endpoint="true">
            <circle cx={epDraw.x} cy={epDraw.y} r="15" fill="none" stroke="#a6c9f5" strokeWidth="4" />
            <circle cx={epDraw.x} cy={epDraw.y} r="5" fill="#a6c9f5" />
            {!epInside && <text x={epDraw.x} y={epDraw.y - 24} textAnchor="middle" fontSize="22" fill="#a6c9f5">{p.endpoint!.label}</text>}
          </g>
        )}
      </svg>
      <style>{`.orb[data-mode="stale"],.orb-halo[data-mode="stale"]{fill:#f2c675}.orb[data-mode="verified"]{fill:#a6c9f5}.orb-halo[data-mode="verified"]{fill:#a6c9f5}`}</style>
    </div>
  );
});

function Marker({ group, index, state, selected }: { group: Group; index: number; state: "confirmed" | "pending"; selected: boolean }) {
  const dash = state === "pending" ? "6 5" : undefined;
  if (group === "market") {
    return (
      <svg className="mk" viewBox="0 0 40 40" aria-hidden="true">
        {selected && <circle cx="20" cy="20" r="19" fill="none" stroke="#d2f7de" strokeWidth="2" />}
        <circle cx="20" cy="20" r="14" fill={state === "confirmed" ? "#9ae6b4" : "none"} fillOpacity={state === "confirmed" ? 0.18 : 0} stroke="#9ae6b4" strokeWidth="3" strokeDasharray={dash} />
        <text x="20" y="25.5" textAnchor="middle" fontSize="15" fontWeight="700" fill="#9ae6b4">{index + 1}</text>
      </svg>
    );
  }
  return (
    <svg className="mk" viewBox="0 0 40 40" aria-hidden="true">
      {selected && <rect x="3" y="3" width="34" height="34" fill="none" stroke="#d2f7de" strokeWidth="2" />}
      <path d="M20 5 L35 20 L20 35 L5 20 Z" fill={state === "confirmed" ? "#f2c675" : "none"} fillOpacity={state === "confirmed" ? 0.2 : 0} stroke="#f2c675" strokeWidth="3" strokeDasharray={dash} />
      <text x="20" y="24.5" textAnchor="middle" fontSize="12" fontWeight="700" fill="#f2c675">E{index + 1}</text>
    </svg>
  );
}

/** Axis labels: ordered asset names and signed returns next to their axes. */
export function Axes({ x, y, children }: { x: MarketTickV2["x"] | null; y: MarketTickV2["y"] | null; children: React.ReactNode }) {
  const ret = (a: MarketTickV2["x"] | null) => {
    if (!a?.return_ppb) return <span className="muted">–</span>;
    const v = BigInt(a.return_ppb);
    return <span className={`ret num ${v > 0n ? "pos" : v < 0n ? "neg" : ""}`}>{returnPct(a.return_ppb)}</span>;
  };
  return (
    <div className="board-wrap">
      <div className="axis-y" aria-label={y ? `Vertical axis: ${y.ticker}, up is positive` : "Vertical axis"}>
        <span className="axis-name">{y?.ticker ?? "Asset 2"} ↑</span>
        {ret(y)}
      </div>
      {children}
      <div className="axis-x" aria-label={x ? `Horizontal axis: ${x.ticker}, right is positive` : "Horizontal axis"}>
        <span className="axis-name">{x?.ticker ?? "Asset 1"} →</span>
        {ret(x)}
      </div>
    </div>
  );
}

export const labels = { ROW_LABELS, rowOf, colOf, CELLS };

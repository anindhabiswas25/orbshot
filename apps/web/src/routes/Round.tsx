// /rounds/:id and /rounds/:id/proof (ORB-UX-001 §3). Spectate or review a
// round with its original network and rules; the proof page shows the
// signed prices, asset assignment, coordinate math, scoring, ties, mapping,
// official ids, transfers and correctly scoped explorer links. Anything the
// services cannot provide is marked unavailable, never filled in.
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { coordinateMicro } from "@orbshot/sdk/v2/market";
import { useApp, useController, useDeployment } from "../app/context.tsx";
import { Axes, Board } from "../components/Board.tsx";
import { ApiError, type EntryView, type MarketView, type ProofView, type ResultView, type RoundDetail } from "../data/api.ts";
import { explorerUrl, type Deployment } from "../config/deployments.ts";
import { cellCenterMicro, cellName, distanceMicro } from "../lib/board.ts";
import { price, short, sol } from "../lib/units.ts";
import { cancelText } from "./Play.tsx";

interface Data {
  round: RoundDetail | null;
  result: ResultView | null;
  entries: EntryView[] | null;
  market: MarketView | null;
  proof: ProofView | null;
  missing: boolean;
  error: string | null;
}

function useRound(id: string, withProof: boolean): Data | null {
  const c = useController();
  const [d, setD] = useState<Data | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const round = await c.api.round(id);
        const final = round.status === "FINALIZED" || round.status === "CANCELLED";
        const [result, entries, market, proof] = await Promise.all([
          final ? c.api.result(id).catch(() => null) : null,
          c.api.entries(id).catch(() => null),
          c.api.market(id).catch(() => null),
          withProof ? c.api.proof(id).catch(() => null) : null,
        ]);
        if (!live) return;
        setD({ round, result, entries, market, proof, missing: false, error: null });
        if (!final) timer = setTimeout(load, 2000);
      } catch (e) {
        if (!live) return;
        const missing = e instanceof ApiError && e.code === "NOT_FOUND";
        setD({ round: null, result: null, entries: null, market: null, proof: null, missing, error: missing ? null : (e as Error).message });
      }
    };
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [c, id, withProof]);
  return d;
}

function Missing({ id }: { id: string }) {
  return (
    <div className="stack" data-testid="round-missing">
      <h1>Round {id}</h1>
      <p>This round's on-chain record is not available from the service. Finished rounds have their accounts closed after settlement so that the rent returns to the payers; after that the chain no longer holds the round, and this page cannot show it.</p>
      <p className="meta">Your own receipt for it (market payment or refund, with its signature) stays in <Link to="/activity">Activity</Link>. Explorer history keeps every transaction.</p>
    </div>
  );
}

export function RoundPage() {
  const { id = "" } = useParams();
  const c = useController();
  const s = useApp();
  const dep = useDeployment();
  const d = useRound(id, false);
  if (!/^\d{1,20}$/.test(id)) return <div className="page"><h1>Not a round id</h1></div>;
  if (!d) return <div className="page"><p className="meta">Loading round {id}…</p></div>;
  if (d.missing) return <div className="page"><Missing id={id} /></div>;
  if (d.error || !d.round) return <div className="page"><h1>Round {id}</h1><p className="err">Could not load: {d.error}</p></div>;
  const r = d.round;
  const live = c.market.value.roundId === r.round_id;
  const tick = d.market?.latest_tick ?? null;
  const endpoint = d.result?.kind === "FINALIZED" ? { x: BigInt(d.result.x), y: BigInt(d.result.y), label: "verified close" } : null;
  const winners = d.result?.winners ?? [];
  const assets = s.config?.rules?.assets ?? [];
  const tk = (i: number | null) => assets.find((a) => a.assetId === i)?.ticker ?? (i === null ? "–" : `#${i}`);
  return (
    <div className="page">
      <div className="spread"><h1>Round {r.round_id}</h1><Link to={`/rounds/${r.round_id}/proof`}>Proof</Link></div>
      <p className="meta">{dep.identity} · rules {short(r.rules_hash, 6)} · status {r.status}{r.status === "CANCELLED" && r.cancel_reason !== null ? ` (${cancelText(r.cancel_reason)})` : ""}</p>
      <div className="cols" style={{ marginTop: 24, alignItems: "start" }}>
        <Axes x={tick?.x ?? null} y={tick?.y ?? null}>
          <Board market={c.market} roundId={live ? r.round_id : null} endpoint={endpoint} highlight={d.entries?.filter((e) => winners.includes(e.seat)).flatMap((e) => e.market ?? [])} compact label={`Round ${r.round_id} board, read only`} />
        </Axes>
        <div className="stack">
          <table className="ledger">
            <tbody>
              <tr><th>Pair</th><td>{tk(r.asset_x)} (x, right) · {tk(r.asset_y)} (y, up)</td></tr>
              <tr><th>Players</th><td className="num">{r.entry_count}{r.valid_count !== null ? ` · ${r.valid_count} valid` : ""}</td></tr>
              <tr><th>Pool</th><td className="num">{r.prize_pool_lamports ? `${sol(r.prize_pool_lamports)} ${dep.unit}` : `${sol(r.deposited_lamports)} ${dep.unit} deposited`}</td></tr>
              {d.result?.kind === "FINALIZED" && <tr><th>Verified endpoint</th><td className="num">{(Number(d.result.x) / 1e6).toFixed(6)}, {(Number(d.result.y) / 1e6).toFixed(6)} cells</td></tr>}
              <tr><th>Times (chain)</th><td className="num small">t0 {fmtUnix(r.t0)} · lock {fmtUnix(r.t_lock)} · close {fmtUnix(r.t_end)}</td></tr>
            </tbody>
          </table>
          <h2 style={{ fontSize: 16 }}>Seats</h2>
          <Seats entries={d.entries} winners={winners} result={d.result} dep={dep} />
        </div>
      </div>
    </div>
  );
}

function Seats({ entries, winners, result, dep }: { entries: EntryView[] | null; winners: number[]; result: ResultView | null; dep: Deployment }) {
  if (!entries) return <p className="meta"><span className="badge unavailable">unavailable</span></p>;
  return (
    <table className="ledger">
      <thead><tr><th>Seat</th><th>Wallet</th><th>Shots</th><th>Distance</th><th /></tr></thead>
      <tbody>
        {entries.map((e) => (
          <tr key={e.seat}>
            <td className="num">{e.seat + 1}</td>
            <td><a href={explorerUrl(dep, "address", e.wallet) ?? undefined} target="_blank" rel="noopener noreferrer" className="mono">{short(e.wallet)}</a></td>
            <td>{e.market === null ? <span className="badge">private until reveal</span> : e.market.length ? e.market.map(cellName).join(", ") : <span className="badge">no shot</span>}</td>
            <td className="num">{e.score !== null ? (Number(e.score) / 1e6).toFixed(3) : "–"}</td>
            <td>{winners.includes(e.seat) ? <span className="badge paid">winner</span> : result?.kind === "CANCELLED" ? <span className="badge">refunded</span> : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ProofPage() {
  const { id = "" } = useParams();
  const s = useApp();
  const dep = useDeployment();
  const d = useRound(id, true);
  if (!d) return <div className="page"><p className="meta">Loading proof for round {id}…</p></div>;
  if (d.missing) return <div className="page"><Missing id={id} /></div>;
  if (!d.round) return <div className="page"><h1>Proof · round {id}</h1><p className="err">{d.error}</p></div>;
  const r = d.round;
  const assets = s.config?.rules?.assets ?? [];
  const ax = assets.find((a) => a.assetId === r.asset_x);
  const ay = assets.find((a) => a.assetId === r.asset_y);
  const open = d.market?.open_prices ?? null;
  const close = d.market?.close_prices ?? null;
  const t = d.market?.latest_tick ?? null;
  const NA = <span className="badge unavailable">unavailable</span>;
  const link = (kind: "address" | "tx", v: string | null | undefined, label?: string) => (v ? <a href={explorerUrl(dep, kind, v) ?? undefined} target="_blank" rel="noopener noreferrer" className="mono">{label ?? short(v, 6)}</a> : NA);
  const coord = (i: 0 | 1) => {
    const a = i === 0 ? ax : ay;
    if (!open || !close || !a) return null;
    return coordinateMicro(BigInt(open[i]!), BigInt(close[i]!), BigInt(a.cellStepPpb));
  };
  const cx = coord(0), cy = coord(1);
  const matches = d.result?.kind === "FINALIZED" && cx !== null && cy !== null ? cx.toString() === d.result.x && cy.toString() === d.result.y : null;
  return (
    <div className="page stack-l" data-testid="proof">
      <div>
        <h1>Proof · round {r.round_id}</h1>
        <p className="meta">{dep.identity}. Program {link("address", dep.programId)} · round account {link("address", d.proof?.round)} · rules {d.proof ? short(d.proof.rules_hash, 8) : "–"}</p>
      </div>

      <section className="stack">
        <h2>1. Asset assignment</h2>
        <p>Pair drawn by verifiable randomness after the roster sealed: <strong>{ax?.ticker ?? NA}</strong> on x (right), <strong>{ay?.ticker ?? NA}</strong> on y (up).</p>
      </section>

      <section className="stack">
        <h2>2. Canonical prices</h2>
        <table className="ledger">
          <thead><tr><th /><th>{ax?.ticker ?? "x"}</th><th>{ay?.ticker ?? "y"}</th></tr></thead>
          <tbody>
            <tr><th>Feed (Pyth Pro id / exponent)</th><td className="num">{ax ? `${ax.lazerFeedId} / ${ax.exponent}` : NA}</td><td className="num">{ay ? `${ay.lazerFeedId} / ${ay.exponent}` : NA}</td></tr>
            <tr><th>Opening (signed, on chain)</th><td className="num">{open && ax ? price(open[0], ax.exponent) : NA}</td><td className="num">{open && ay ? price(open[1], ay.exponent) : NA}</td></tr>
            <tr><th>Closing (signed, on chain)</th><td className="num">{close && ax ? price(close[0], ax.exponent) : NA}</td><td className="num">{close && ay ? price(close[1], ay.exponent) : NA}</td></tr>
            <tr><th>Close source time (µs)</th><td className="num">{t?.close ? t.x.source_timestamp_us : NA}</td><td className="num">{t?.close ? t.y.source_timestamp_us : NA}</td></tr>
          </tbody>
        </table>
        <p className="meta">Opening payload sha256 {t?.baseline.payload_sha256 ? <span className="mono">{t.baseline.payload_sha256}</span> : NA} · evidence {link("address", d.proof?.evidence.open)} · slot {t?.baseline.confirmed_slot ?? "–"}</p>
        <p className="meta">Closing payload sha256 {t?.close ? <span className="mono">{t.close.payload_sha256}</span> : NA} · evidence {link("address", d.proof?.evidence.close)} · slot {t?.close?.confirmed_slot ?? "–"}</p>
      </section>

      <section className="stack">
        <h2>3. Coordinate math</h2>
        <p className="meta">Per axis: trunc((close − open) × 10⁹ × 10⁶ / (open × step_ppb)), in millionths of a cell, never clipped.</p>
        <table className="ledger">
          <tbody>
            <tr><th>x = {ax ? `step ${ax.cellStepPpb} ppb` : ""}</th><td className="num">{cx !== null ? cx.toString() : NA}</td></tr>
            <tr><th>y = {ay ? `step ${ay.cellStepPpb} ppb` : ""}</th><td className="num">{cy !== null ? cy.toString() : NA}</td></tr>
            <tr><th>Recorded on chain</th><td className="num">{d.result?.kind === "FINALIZED" ? `${d.result.x}, ${d.result.y}` : NA}</td></tr>
            <tr><th>Recomputed here = on chain</th><td>{matches === null ? NA : matches ? <span className="badge paid">match</span> : <span className="badge pending">MISMATCH</span>}</td></tr>
          </tbody>
        </table>
      </section>

      <section className="stack">
        <h2>4. Scoring and ties</h2>
        <p className="meta">Score = minimum Manhattan distance from the endpoint to a cell centre ((column − 4)·10⁶, (4 − row)·10⁶), across market shots only. Lowest score wins; ties split the valid pool equally, residual lamports by ascending seat.</p>
        {d.entries && d.result?.kind === "FINALIZED" ? (
          <table className="ledger">
            <thead><tr><th>Seat</th><th>Shots</th><th>Recomputed</th><th>On chain</th><th /></tr></thead>
            <tbody>
              {d.entries.map((e) => {
                const best = e.market?.length ? e.market.map((c) => distanceMicro(c, BigInt(d.result!.x), BigInt(d.result!.y))).reduce((a, b) => (b < a ? b : a)) : null;
                return (
                  <tr key={e.seat}>
                    <td className="num">{e.seat + 1}</td>
                    <td className="small">{e.market?.map((c) => `${cellName(c)} (${cellCenterMicro(c).x / 1_000_000n}, ${cellCenterMicro(c).y / 1_000_000n})`).join(", ") || "no shot"}</td>
                    <td className="num">{best?.toString() ?? "–"}</td>
                    <td className="num">{e.score ?? "–"}</td>
                    <td>{d.result!.winners.includes(e.seat) ? <span className="badge paid">winner</span> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : NA}
      </section>

      <section className="stack">
        <h2>5. Mapping and official round</h2>
        {dep.marketOnly ? <p className="meta">Devnet lab: no ORE on devnet, so there is no mapping or official ORE outcome. The bound id {r.official_round_id} is a harness counter, not an official ORE round.</p> : (
          <p className="meta">Official ORE round {d.proof?.ore.official_round_id ?? NA} · winning square {d.proof?.ore.winning_square ?? NA} · map {d.proof?.map ? `seed ${short(d.proof.map.seed, 8)}` : NA}</p>
        )}
      </section>

      <section className="stack">
        <h2>6. Transfers and archive</h2>
        <p className="meta">Market paid {d.result ? `${sol(d.result.market_paid_lamports)} ${dep.unit}` : "–"} · outstanding seats {d.result ? d.result.outstanding_seats.length : "–"}</p>
        {d.proof?.archive.length ? (
          <ul className="list">{d.proof.archive.map((a) => <li key={a.kind + a.sha256} className="small">{a.kind} · <span className="mono">{a.sha256}</span>{a.signature ? <> · {link("tx", a.signature)}</> : null}{a.slot ? ` · slot ${a.slot}` : ""}</li>)}</ul>
        ) : <p className="meta">Proof archive {NA}</p>}
      </section>
    </div>
  );
}

function fmtUnix(s: string) {
  const n = Number(s);
  return n > 0 ? new Date(n * 1000).toISOString().slice(11, 19) + " UTC" : "–";
}

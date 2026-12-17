// /play — one persistent arena (ORB-UX-001 §3–4). The board dominates; the
// rail holds one changing action, the receipt preview and a connection
// indicator. No opponent selections are ever shown before reveal.
import { useCallback, useMemo, useState } from "react";
import { Link } from "react-router";
import { useApp, useController, useDeployment, useMarket } from "../app/context.tsx";
import { Axes, Board } from "../components/Board.tsx";
import { ConnectionIndicator, WalletDialog } from "../components/Chrome.tsx";
import { QuoteTable, Receipt } from "../components/Receipt.tsx";
import { explorerUrl } from "../config/deployments.ts";
import { programErrorName } from "@orbshot/sdk/v2";
import { canEdit, canQueue, canReplay, PHASE_LABEL } from "../state/phase.ts";
import { cellName } from "../lib/board.ts";
import { lamports, short, sol } from "../lib/units.ts";
import type { Group } from "../state/picks.ts";

export function Play() {
  const c = useController();
  const s = useApp();
  const m = useMarket();
  const dep = useDeployment();
  const [tool, setTool] = useState<Group>("market");
  const [orbLabel, setOrbLabel] = useState("Waiting for the market");
  const ph = s.phase;
  const round = s.round;
  const tick = m.tick && round && m.tick.round_id === round.round_id ? m.tick : null;
  const maxSeats = s.config?.rules?.maxPlayers ?? 5;
  const assets = s.config?.rules?.assets ?? [];
  const tickerOf = (id: number | null | undefined) => assets.find((a) => a.assetId === id)?.ticker ?? null;
  const pairX = tick?.x.ticker ?? tickerOf(round?.asset_x);
  const pairY = tick?.y.ticker ?? tickerOf(round?.asset_y);
  const editable = canEdit(ph.phase, ph.role, c.nowS(), Number(round?.t_lock ?? 0));
  const onTap = useCallback((cell: number) => c.pick({ type: "tap", cell, tool }), [c, tool]);
  const onOrb = useCallback((l: string) => setOrbLabel(l), []);
  const endpoint = s.result && s.result.kind === "FINALIZED" ? { x: BigInt(s.result.x), y: BigInt(s.result.y), label: "verified close" } : null;
  const winnersCells = useMemo(() => {
    if (!s.result || !s.entries) return [];
    return s.entries.filter((e) => s.result!.winners.includes(e.seat)).flatMap((e) => e.market ?? []);
  }, [s.result, s.entries]);
  const remaining = ph.remainingS;
  const timed = ph.phase === "picking" || ph.phase === "locked" || ph.phase === "offered" || (ph.phase === "preparing" && remaining !== null);
  const pot = round?.prize_pool_lamports ?? round?.deposited_lamports ?? null;
  const showPicks = ph.role === "player" ? s.picks : null;

  return (
    <div className="play" data-phase={ph.phase} data-role={ph.role}>
      <div className="play-head">
        <div className="kv">
          <span className="k">{ph.role === "spectator" ? `Watching round ${ph.roundId}` : ph.roundId ? `Round ${ph.roundId}` : "Arena"}</span>
          <span className="phase-name" data-testid="phase">{PHASE_LABEL[ph.phase]}</span>
        </div>
        <div className="kv" aria-live="off">
          <span className="k">{ph.phase === "offered" ? "Offer expires" : ph.phase === "picking" ? "Lock in" : ph.phase === "locked" ? "Close in" : ph.phase === "preparing" ? "Starts in" : "Timer"}</span>
          <span className={`timer num${timed && (remaining ?? 99) < 4 ? " urgent" : ""}`} data-testid="timer">{timed && remaining !== null ? `${Math.max(0, remaining).toFixed(1)} s` : "–"}</span>
        </div>
        <div className="kv"><span className="k">Seats</span><span className="v num" data-testid="seats">{round && !["FINALIZED", "CANCELLED"].includes(round.status) ? round.entry_count : s.arena?.queue ? `${s.arena.queue.waiting} waiting` : 0}{round && !["FINALIZED", "CANCELLED"].includes(round.status) ? ` / ${maxSeats}` : ""}</span></div>
        <div className="kv"><span className="k">{round?.prize_pool_lamports ? "Verified pot" : "Deposits on chain"}</span><span className="v num">{pot ? `${sol(pot)} ${dep.unit}` : "–"}</span></div>
        <div className="kv"><span className="k">Pair</span><span className="v">{pairX && pairY ? `${pairX} → · ${pairY} ↑` : ph.phase === "preparing" ? "Drawing…" : "–"}</span></div>
      </div>

      <div>
        <Axes x={tick?.x ?? null} y={tick?.y ?? null}>
          <Board market={c.market} roundId={round?.round_id ?? null} picks={showPicks} interactive={editable} tool={tool} onTap={onTap} endpoint={endpoint} highlight={winnersCells} onOrbLabel={onOrb} showTrail />
        </Axes>
        <div className="board-caption">
          <span data-testid="orb-label">{orbLabel}</span>
          {tick && <span className="num muted">seq {tick.sequence}{tick.baseline.status === "chain_confirmed" ? " · opening on chain" : tick.baseline.status === "provisional" ? " · opening provisional" : ""}</span>}
        </div>
      </div>

      <aside className="rail" aria-label="Your action">
        <div className="sr-only" aria-live="polite" data-testid="announce">{s.announce}</div>
        <section><ActionPanel tool={tool} setTool={setTool} /></section>
        {ph.role === "player" && ["picking", "locked", "verifying", "preparing"].includes(ph.phase) && (
          <section><h2>Your shots</h2><ShotList editable={editable} /></section>
        )}
        {ph.role === "player" && ["settling", "mining", "results", "cancelled", "recovery"].includes(ph.phase) && (
          <section><h2>Your receipt</h2><Receipt dep={dep} receipt={s.receipt} result={s.result} /></section>
        )}
        {s.error && (
          <section role="alert"><p className="err">{s.error}</p><button className="btn small quiet" type="button" onClick={() => c.clearError()}>Dismiss</button></section>
        )}
        <section><ConnectionIndicator /></section>
      </aside>
    </div>
  );
}

function ActionPanel({ tool, setTool }: { tool: Group; setTool: (g: Group) => void }) {
  const c = useController();
  const s = useApp();
  const dep = useDeployment();
  const [walletOpen, setWalletOpen] = useState(false);
  const ph = s.phase;
  const j = s.join;
  const offerLive = !!s.ticket?.offer && Date.parse(s.ticket.offer.expires_at) > c.nowS() * 1000;
  // A ticket still marked "offered" after its offer expired: the worker returns it to the
  // queue (or expires it); meanwhile the player may queue again (idempotent, renews presence).
  const tState = s.ticket?.state === "offered" && !offerLive ? "stale" : s.ticket?.state ?? null;

  if (s.boot.status !== "ok") return <p className="meta">Unavailable until the service is reachable on the pinned network.</p>;

  if (ph.role === "spectator") {
    return (
      <div className="stack">
        <h2>Watching</h2>
        <p className="meta">You are not seated in this round. Choices stay private until the reveal.</p>
        {!s.wallet && <button className="btn" type="button" onClick={() => setWalletOpen(true)}>Connect wallet to queue for the next round</button>}
        {s.wallet && !s.signedIn && dep.signing && <button className="btn" type="button" onClick={() => void c.signIn()} disabled={s.signingIn}>{s.signingIn ? "Check your wallet…" : "Sign in (message, no transaction)"}</button>}
        {s.wallet && s.signedIn && tState === "waiting" && <p data-testid="queue-state">In the free queue for the next round. Waiting is free.</p>}
        {s.wallet && s.signedIn && canQueue("waiting", true, tState) && <button className="btn" type="button" data-testid="queue-btn" onClick={() => void c.joinQueue()} disabled={!!s.busy}>Join the free queue for the next round</button>}
        {walletOpen && <WalletDialog onClose={() => setWalletOpen(false)} />}
      </div>
    );
  }

  switch (ph.phase) {
    case "waiting":
    case "results":
    case "cancelled": {
      const lead = ph.phase === "results" ? <ResultSummary /> : ph.phase === "cancelled" ? <p>Round cancelled: {s.round?.cancel_reason !== null && s.round?.cancel_reason !== undefined ? cancelText(s.round.cancel_reason) : "not enough valid players"}. Every entry is refunded.</p> : null;
      return (
        <div className="stack">
          {lead}
          <h2>{ph.phase === "waiting" ? "Waiting for the next round" : "Next round"}</h2>
          <p className="meta">{s.arena ? `${s.arena.queue.waiting} waiting, ${s.arena.queue.offered} offered. A round starts when two players are ready; up to ${s.config?.rules?.maxPlayers ?? 5} seats.` : "Loading the arena…"}</p>
          {!dep.signing && <p className="meta">Read only: queueing and signing are locked in this preview.</p>}
          {dep.signing && !s.wallet && (
            <>
              <button className="btn primary block" type="button" onClick={() => setWalletOpen(true)}>Connect wallet</button>
              {walletOpen && <WalletDialog onClose={() => setWalletOpen(false)} />}
            </>
          )}
          {dep.signing && s.wallet && !s.signedIn && (
            <div className="sticky-action">
              <button className="btn primary" type="button" onClick={() => void c.signIn()} disabled={s.signingIn}>{s.signingIn ? "Check your wallet…" : "Sign in (message, no transaction)"}</button>
            </div>
          )}
          {dep.signing && s.signedIn && tState === "waiting" && (
            <>
              <p data-testid="queue-state">{ph.detail}. Waiting is free.</p>
              <div className="sticky-action"><button className="btn" type="button" onClick={() => void c.leaveQueue()} disabled={!!s.busy}>Leave queue</button></div>
            </>
          )}
          {dep.signing && s.signedIn && canQueue(ph.phase, true, tState) && (
            <div className="sticky-action">
              <button className="btn primary" type="button" onClick={() => void c.joinQueue()} disabled={!!s.busy || s.allowlisted === false} data-testid="queue-btn">
                {canReplay(ph.phase, s.arena) && s.lastRoundPlayed === s.arena?.last_result_round_id ? "Play again (free, new consent)" : "Join the free queue"}
              </button>
            </div>
          )}
          {s.allowlisted === false && <p className="err">This wallet is not on the private-beta allowlist.</p>}
          {s.balance !== null && s.config?.rules && s.balance < BigInt(s.config.rules.entryLamports) && <p className="lost">Balance {sol(s.balance)} {dep.unit} is below one entry ({sol(s.config.rules.entryLamports)}).</p>}
          {ph.phase !== "waiting" && <p className="meta">Play again only signals free interest. It does not sign or guarantee a seat; extras reset to zero.</p>}
        </div>
      );
    }
    case "offered":
      return <OfferPanel />;
    case "confirming": {
      const url = j.sig ? explorerUrl(dep, "tx", j.sig) : null;
      return (
        <div className="stack" data-testid="confirming">
          <h2>Confirming your entry</h2>
          <p className="meta">Signature <span className="mono">{j.sig ? short(j.sig, 8) : "–"}</span>{url && <> · <a href={url} target="_blank" rel="noopener noreferrer">explorer</a></>}</p>
          <p>Do not sign again. The app checks this signature until the chain answers.</p>
          {j.error && <p className="lost">{j.error}</p>}
        </div>
      );
    }
    case "preparing":
      return (
        <div className="stack">
          <h2>Seated{s.ticket?.offer ? ` · seat ${s.ticket.offer.seat + 1}` : ""}</h2>
          <p className="meta">{ph.detail}. The pair is drawn by verifiable randomness after the roster is sealed.</p>
          <p className="meta">Private session: {s.session === "active" ? "ready (edits need no further wallet prompts)" : s.session === "lost" ? "not available in this tab" : "starting…"}</p>
          {s.session === "lost" && <OwnerRecovery />}
        </div>
      );
    case "picking":
      return (
        <div className="stack">
          <h2>Pick where the orb will finish</h2>
          <div className="tools" role="group" aria-label="Marker type">
            <button type="button" aria-pressed={tool === "market"} onClick={() => setTool("market")}>Market shot</button>
            <button type="button" aria-pressed={tool === "extra"} onClick={() => setTool("extra")} disabled={dep.marketOnly || s.picks.k === 0} title={dep.marketOnly ? "No extras in the devnet lab" : undefined}>Extra (mining)</button>
          </div>
          <p className="meta">Tap a cell to place a shot. Tap your marker to move it. Only the closest market shot counts.{dep.marketOnly ? " Extras are disabled in the devnet lab." : ""}</p>
          {s.session !== "active" && <OwnerRecovery />}
        </div>
      );
    case "locked":
      return <div className="stack"><h2>Locked</h2><p className="meta">Choices are frozen. The orb keeps moving until t18. No winner is shown before the verified close.</p></div>;
    case "verifying":
      return <div className="stack"><h2>Verifying</h2><p className="meta">The last observation is shown while the closing prices are verified on chain.</p><Link to={`/rounds/${ph.roundId}/proof`}>Proof</Link></div>;
    case "mining":
      return <div className="stack"><h2>Mining</h2><p className="meta">Market result is final. Waiting for the official result. No top-ups and no replay until every seat clears.</p></div>;
    case "settling":
      return <div className="stack"><h2>Settling</h2><p className="meta">{dep.marketOnly ? "Paying the market result. No new debit." : "Each seat's transfers are settling. No new debit."}</p></div>;
    case "recovery":
      return <div className="stack"><h2>Recovery</h2><p>A settlement step is unresolved: {ph.detail}. New rounds are paused; every exit stays open.</p><Link className="btn" to="/recovery">Open recovery</Link></div>;
  }
}

function OfferPanel() {
  const c = useController();
  const s = useApp();
  const dep = useDeployment();
  const j = s.join;
  const offer = s.ticket?.offer;
  const q = j.quote;
  const [ack, setAck] = useState(false);
  const busy = j.stage === "quoting" || j.stage === "signing" || j.stage === "sending";
  return (
    <div className="stack" data-testid="offer">
      <h2>Seat {offer ? offer.seat + 1 : ""} offered</h2>
      {!dep.marketOnly && (
        <div className="tools" role="radiogroup" aria-label="Extra mining picks">
          {[0, 1, 2, 3].map((k) => (
            <button key={k} type="button" role="radio" aria-checked={j.extras === k} disabled={busy || !offer} onClick={() => offer && void c.prepareQuote(offer, k)}>{k === 0 ? "No extras" : `+${k}`}</button>
          ))}
        </div>
      )}
      {dep.marketOnly && <p className="meta">Market only: two shots included, no extras, no setup, no mining.</p>}
      {j.stage === "quoting" && <p className="meta">Preparing your exact quote…</p>}
      {q && <QuoteTable dep={dep} q={q} />}
      {q && (
        <ul className="meta" style={{ paddingLeft: 18, margin: 0 }}>
          {j.disclosures.map((d) => <li key={d}>{d}</li>)}
          <li>The winner (or tied winners, split evenly) receives the valid entry pool. Orbshot takes zero.</li>
          <li>Your deposit size is public on chain and may reveal your package. Your picks stay private until the reveal.</li>
          {!dep.marketOnly && <li>Mining has no guaranteed return.</li>}
          <li>{dep.valueNote}</li>
        </ul>
      )}
      {j.problems.length > 0 && (
        <div role="alert" className="err">
          <strong>Not signable:</strong>
          <ul style={{ margin: 0, paddingLeft: 18 }}>{j.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      {j.error && <p className="lost" role="status">{j.error}</p>}
      {q && j.problems.length === 0 && (
        <label className="row small" style={{ gap: 8 }}>
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          I reviewed the maximum debit of <span className="num">{sol(q.max_wallet_debit_lamports)} {dep.unit}</span> ({lamports(q.max_wallet_debit_lamports)} lamports).
        </label>
      )}
      <div className="sticky-action">
        <button className="btn primary" type="button" data-testid="sign-entry" disabled={!ack || !q || j.stage !== "review" || j.problems.length > 0 || !dep.signing} onClick={() => void c.signJoin()}>
          {j.stage === "signing" ? "Check your wallet…" : q ? <>Sign entry<span className="hide-narrow">{` · max ${sol(q.max_wallet_debit_lamports)}`}</span></> : "Sign entry"}
        </button>
        <button className="btn" type="button" onClick={() => void c.decline()} disabled={j.stage === "signing" || j.stage === "sending"}>Decline</button>
      </div>
    </div>
  );
}

function ShotList({ editable }: { editable: boolean }) {
  const c = useController();
  const s = useApp();
  const p = s.picks;
  const rows = [
    ...p.desired.market.map((cell, i) => ({ group: "market" as const, i, cell })),
    ...p.desired.extras.map((cell, i) => ({ group: "extra" as const, i, cell })),
  ];
  const saved = (g: "market" | "extra", cell: number) => !!p.confirmed && (g === "market" ? p.confirmed.market : p.confirmed.extras).includes(cell);
  return (
    <div className="stack">
      <p className="meta" data-testid="shots-left">{2 - p.desired.market.length} of 2 market shots left{p.k ? ` · ${p.k - p.desired.extras.length} of ${p.k} extras left` : ""}</p>
      <ul className="shots" aria-label="Your selected cells">
        {rows.map((r) => (
          <li key={`${r.group}${r.i}`}>
            <strong>{r.group === "market" ? `Shot ${r.i + 1}` : `Extra ${r.i + 1}`}</strong>
            <span className="num">{cellName(r.cell)}</span>
            <span className={`state small ${saved(r.group, r.cell) ? "saved" : "pending"}`}>{saved(r.group, r.cell) ? "saved privately" : "sending…"}</span>
            {editable && (
              <span className="row" style={{ marginLeft: "auto", gap: 4 }}>
                <button className="btn small quiet" type="button" onClick={() => c.pick({ type: "select-replace", group: r.group, index: r.i })} aria-pressed={p.replace?.group === r.group && p.replace.index === r.i}>Move</button>
                <button className="btn small quiet" type="button" onClick={() => c.pick({ type: "remove", group: r.group, index: r.i })}>Remove</button>
              </span>
            )}
          </li>
        ))}
        {rows.length === 0 && <li className="muted">No shots yet.</li>}
      </ul>
      {p.confirmClear && editable && (
        <div className="row" role="alertdialog" aria-label="Clear extras">
          <span className="lost">Removing this shot also clears your extras.</span>
          <button className="btn small" type="button" onClick={() => c.pick({ type: "confirm-clear", yes: true })}>Remove both</button>
          <button className="btn small quiet" type="button" onClick={() => c.pick({ type: "confirm-clear", yes: false })}>Keep</button>
        </div>
      )}
      {p.replace && editable && <p className="notice">Tap a cell to move the selected marker. <button className="btn small quiet" type="button" onClick={() => c.pick({ type: "cancel-replace" })}>Cancel</button></p>}
      {p.notice && !p.replace && <p className="notice" role="status">{p.notice}</p>}
      {editable && s.session !== "active" && p.desired.market.length > 0 && <p className="notice" role="status">Private session starting; your shots are sent as soon as it is ready.</p>}
      {p.lost && <p className="lost" role="alert" data-testid="lost-edit">{p.lost.reason} (revision {p.lost.revision})</p>}
      {p.confirmed && <p className="small muted">Last saved revision {p.confirmed.revision}. Only you can read it before the reveal.</p>}
    </div>
  );
}

function OwnerRecovery() {
  const c = useController();
  const s = useApp();
  return (
    <div className="stack">
      <p className="lost">This tab does not hold the round's private session key (for example after a refresh). Your last accepted shots are safe on the private rollup.</p>
      <button className="btn" type="button" onClick={() => void c.ownerReadBack()} disabled={s.ownerRead === "pending"}>
        {s.ownerRead === "pending" ? "Check your wallet…" : "Show my saved shots (sign a message)"}
      </button>
      {s.ownerRead === "ok" && <p className="meta">Shown from the private record. Further edits now need one wallet signature each.</p>}
    </div>
  );
}

function ResultSummary() {
  const s = useApp();
  const dep = useDeployment();
  const r = s.result;
  if (!r || !s.round) return null;
  const me = s.wallet?.address;
  const mySeat = s.round.roster.find((x) => x.wallet === me)?.seat;
  const won = mySeat !== undefined && r.winners.includes(mySeat);
  return (
    <div className="stack" data-testid="result">
      <h2>Round {s.round.round_id} · {r.kind === "CANCELLED" ? "cancelled" : "final"}</h2>
      {r.kind === "FINALIZED" && (
        <p>
          {r.winners.length === 1 ? "One winner" : `${r.winners.length} tied winners split the pool`} of {r.valid} valid players.
          {mySeat !== undefined && (won ? " You won." : " Not your round.")}
        </p>
      )}
      <p className="meta num">Verified endpoint {(Number(r.x) / 1e6).toFixed(3)}, {(Number(r.y) / 1e6).toFixed(3)} cells · best distance {r.best_score ? (Number(r.best_score) / 1e6).toFixed(3) : "–"} cells</p>
      <p className="meta"><Link to={`/rounds/${s.round.round_id}`}>Round details</Link> · <Link to={`/rounds/${s.round.round_id}/proof`}>Proof</Link>{dep.marketOnly ? " · market-only lab settlement" : ""}</p>
    </div>
  );
}

const CANCEL_TEXT: Record<string, string> = {
  InsufficientPlayers: "fewer than two funded players",
  InsufficientValid: "fewer than two valid predictions",
  PrepExpired: "preparation timed out",
  OfferExpired: "the offer window closed",
  StalePrice: "price evidence was stale",
  InvalidOracleProof: "price evidence unavailable",
  SettlementExpired: "settlement window expired",
};
/** cancel_reason is the program error code − 6000 (programs/orbshot-core/src/ix/mod.rs). */
export function cancelText(code: number): string {
  const name = programErrorName(6000 + code);
  return name ? CANCEL_TEXT[name] ?? name : `reason ${code}`;
}

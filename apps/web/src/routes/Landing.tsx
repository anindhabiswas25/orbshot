// / — short landing (ORB-UX-001 §3). A real read-only board beside the copy:
// the live round when there is one, otherwise a neutral empty grid with the
// queue state. Nothing decorative pretends to be a price.
import { useCallback, useState } from "react";
import { Link } from "react-router";
import { useApp, useController, useDeployment, useMarket } from "../app/context.tsx";
import { Axes, Board } from "../components/Board.tsx";
import { PHASE_LABEL } from "../state/phase.ts";

export function Landing() {
  const c = useController();
  const s = useApp();
  const m = useMarket();
  const dep = useDeployment();
  const [orbLabel, setOrbLabel] = useState("");
  const onOrb = useCallback((l: string) => setOrbLabel(l), []);
  const active = s.arena?.active_round ?? null;
  const tick = m.tick && active && m.tick.round_id === active.round_id ? m.tick : null;
  return (
    <>
      <section className="hero">
        <div>
          <h1>Two assets. Two shots. 18&nbsp;seconds.</h1>
          <p className="lede">Pick where two live markets will finish. The closest prediction wins.</p>
          {!dep.marketOnly && <p className="timing-note">18 seconds of market play. Mining settlement takes longer.</p>}
          {dep.marketOnly && <p className="timing-note" style={{ color: "var(--text-2)" }}>Devnet lab: market only. The result settles right after the verified close; there is no mining wait here.</p>}
          <div className="cta">
            <Link className="btn primary" to="/play">Open arena</Link>
            <Link className="btn quiet" to="/how-it-works">How it works</Link>
          </div>
          <p className="meta" style={{ marginTop: 24 }}>{dep.identity}. {dep.valueNote}</p>
        </div>
        <div>
          <Axes x={tick?.x ?? null} y={tick?.y ?? null}>
            <Board market={c.market} roundId={active?.round_id ?? null} compact label="Live board, read only" onOrbLabel={onOrb} />
          </Axes>
          <div className="board-caption" data-testid="landing-board-state">
            {active ? (
              <span>Round {active.round_id} · {PHASE_LABEL[s.phase.phase === "waiting" ? "preparing" : s.phase.phase]} · {orbLabel}</span>
            ) : (
              <span>Waiting for the next round{s.arena ? ` · ${s.arena.queue.waiting} in the free queue` : ""}</span>
            )}
          </div>
        </div>
      </section>
      <section className="steps" aria-label="How a round works">
        <div><h3><span className="n">1</span>Join</h3><p className="secondary">Queue for free. When two or more players are ready, each gets a seat offer and signs one entry of 0.1 {dep.unit}.</p></div>
        <div><h3><span className="n">2</span>Pick</h3><p className="secondary">Two assets are drawn. For 12 seconds, place two private shots on the 9×9 board. Then choices lock for 6 seconds while the orb keeps moving.</p></div>
        <div><h3><span className="n">3</span>Reveal</h3><p className="secondary">The closing prices are verified on chain. The closest shot wins the entry pool; ties split it. Orbshot takes no fee.</p></div>
      </section>
      <section className="prose">
        {!dep.marketOnly && (
          <>
            <h2>Optional mining</h2>
            <p>You can add up to three extra mining-only cells. Funded cells may take part in ORE through the official program after the market result. That takes longer, has no guaranteed return, and unused reserve is returned.</p>
          </>
        )}
        <h2>Proof and risk</h2>
        <p>Every round has a <Link to="/status">public status</Link> and a proof page with the signed prices, the coordinate math and the payouts. You never buy the assets and you do not earn their price change. Picks stay private until the reveal, but deposit sizes are public on chain. Read <Link to="/how-it-works">how it works</Link> before you play.</p>
      </section>
    </>
  );
}

// /activity, /recovery, /status, /how-it-works and 404 (ORB-UX-001 §3).
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useApp, useController, useDeployment, useMarket } from "../app/context.tsx";
import { WalletDialog } from "../components/Chrome.tsx";
import { Receipt } from "../components/Receipt.tsx";
import { explorerUrl } from "../config/deployments.ts";
import type { ReceiptView } from "../data/api.ts";
import { sol } from "../lib/units.ts";

export function Activity() {
  const c = useController();
  const s = useApp();
  const dep = useDeployment();
  const [rows, setRows] = useState<{ round_id: string; components: { component: string; amount_paid: string | null; resolved: boolean; signature: string | null }[] }[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [rcpt, setRcpt] = useState<ReceiptView | null>(null);
  const [walletOpen, setWalletOpen] = useState(false);
  useEffect(() => {
    if (!s.signedIn || !s.wallet) return;
    void c.api.walletEntries(s.wallet.address).then(setRows).catch(() => setRows([]));
  }, [c, s.signedIn, s.wallet]);
  useEffect(() => {
    setRcpt(null);
    if (open) void c.api.receipt(open).then(setRcpt).catch(() => setRcpt(null));
  }, [c, open]);
  return (
    <div className="page stack">
      <h1>Activity</h1>
      <p className="meta">{dep.identity}. Your receipts on this network only, newest round first.</p>
      {!s.wallet && (<><button className="btn" type="button" onClick={() => setWalletOpen(true)}>Connect wallet</button>{walletOpen && <WalletDialog onClose={() => setWalletOpen(false)} />}</>)}
      {s.wallet && !s.signedIn && <button className="btn" type="button" onClick={() => void c.signIn()}>Sign in to see your receipts (message, no transaction)</button>}
      {s.signedIn && rows === null && <p className="meta">Loading…</p>}
      {rows && rows.length === 0 && <p>No entries yet for this wallet on {dep.network}.</p>}
      {rows && rows.length > 0 && (
        <ul className="list" data-testid="activity-list">
          {rows.map((r) => {
            const market = r.components.find((x) => x.component === "market");
            const pending = r.components.some((x) => !x.resolved);
            return (
              <li key={r.round_id}>
                <div className="spread">
                  <span><Link to={`/rounds/${r.round_id}`}>Round {r.round_id}</Link> · market {market?.amount_paid ? `${sol(market.amount_paid)} ${dep.unit}` : "0"} <span className={`badge ${pending ? "pending" : "paid"}`}>{pending ? "pending" : "paid"}</span></span>
                  <button className="btn small quiet" type="button" aria-expanded={open === r.round_id} onClick={() => setOpen(open === r.round_id ? null : r.round_id)}>{open === r.round_id ? "Hide" : "Receipt"}</button>
                </div>
                {open === r.round_id && <div style={{ marginTop: 12 }}>{rcpt ? <Receipt dep={dep} receipt={rcpt} result={null} /> : <p className="meta">Loading receipt…</p>}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function Recovery() {
  const s = useApp();
  const dep = useDeployment();
  const programUrl = explorerUrl(dep, "address", dep.programId);
  return (
    <div className="page prose" style={{ marginTop: 0 }}>
      <h1>Recovery</h1>
      <p>Your money is held by the Orbshot program on chain, not by this website or its service. Every settlement step after a round is permissionless: anyone, including you, can submit it, and the program sends funds only to the original wallet. No admin can pick a winner, withdraw, reroll or skip settlement.</p>
      <h2>If the website or service is down</h2>
      <ul>
        <li>Your entry, payout or refund stays in the round vault on chain ({programUrl ? <a href={programUrl} target="_blank" rel="noopener noreferrer">program on the explorer</a> : "program"}).</li>
        <li>Your private picks stay on the MagicBlock private rollup until the round seals them; nobody else can read them.</li>
        <li>With the repository's RPC-only recovery tool (<span className="mono">packages/cli</span>, needs no Orbshot API, database or worker) you can complete any open step yourself:
          <pre className="mono" style={{ whiteSpace: "pre-wrap" }}>{`pnpm --filter @orbshot/cli orbshot2 inspect <round> --rpc <rpc-url> --program ${dep.programId}
pnpm --filter @orbshot/cli orbshot2 verify-proof <round> --rpc <rpc-url> --program ${dep.programId}
pnpm --filter @orbshot/cli orbshot2 finish-round <round> --keypair <payer.json> --tee ${dep.per} --rpc <rpc-url> --program ${dep.programId}
pnpm --filter @orbshot/cli orbshot2 claim <round> --wallet <your wallet> --keypair <payer.json> --rpc <rpc-url> --program ${dep.programId}
# also: cancel-timeout | release | checkpoint | settle-sol | claim-ore   (add --dry-run to preview)`}</pre>
          The payer only pays network fees. Recipients are always the wallets recorded on chain.</li>
      </ul>
      <h2>If the service is up</h2>
      <p>Open steps for your seat appear on your receipt in <Link to="/activity">Activity</Link> (for example a market claim, an unused-reserve release, or a timeout cancel). The service builds the same permissionless transaction for you to sign; the wallet shows the exact instruction.</p>
      <h2>Cancelled rounds</h2>
      <p>If fewer than two players fund, or fewer than two make a valid prediction, the round is cancelled and every entry and unused reserve is refunded. A cancel after a preparation timeout can be triggered by anyone once the deadline passes.</p>
      {s.boot.status !== "ok" && <p className="err">The service is currently {s.boot.status}. Use the command-line path above.</p>}
    </div>
  );
}

export function Status() {
  const s = useApp();
  const m = useMarket();
  const dep = useDeployment();
  const h = s.health;
  const gw = h?.gateway?.detail as { pyth?: { connected?: boolean; feed_age_ms?: number } } | undefined;
  return (
    <div className="page stack" data-testid="status">
      <h1>Status</h1>
      <table className="ledger">
        <tbody>
          <tr><th>Network</th><td>{dep.identity}</td></tr>
          <tr><th>Pinned identity check</th><td>{s.boot.status === "ok" ? <span className="badge paid">genesis, program and profile match</span> : <span className="badge pending">{s.boot.status}</span>}{s.boot.problems.map((p) => <div key={p} className="small err">{p}</div>)}</td></tr>
          <tr><th>Service readiness</th><td>{h ? (h.ready ? <span className="badge paid">ready</span> : <span className="badge pending">not ready: {h.reasons.join(", ")}</span>) : <span className="badge unavailable">unavailable</span>}</td></tr>
          <tr><th>Chain reads</th><td>{h ? (h.chain ? "ok" : "unreachable") : "–"}</td></tr>
          <tr><th>Market gateway</th><td>{h?.gateway ? `${h.gateway.ready ? "ready" : "not ready"} · status ${h.gateway.age_ms} ms old${gw?.pyth ? ` · price feed ${gw.pyth.connected ? "connected" : "disconnected"}, ${gw.pyth.feed_age_ms ?? "–"} ms` : ""}` : "–"}</td></tr>
          <tr><th>Market stream (this browser)</th><td>{m.roundId ? `${m.socket} · ${m.watch === "OK" ? (m.tick ? "live" : "waiting for ticks") : m.watch.toLowerCase()}` : "idle (no live round to follow)"}{m.reconnects ? ` · ${m.reconnects} reconnects` : ""}</td></tr>
          <tr><th>Admissions</th><td>{s.config ? (s.config.pause.admissions ? <span className="badge pending">paused</span> : "open") : "–"}</td></tr>
          <tr><th>Arena</th><td>{s.arena ? `${s.arena.phase}${s.arena.blocking_reason ? ` (${s.arena.blocking_reason})` : ""} · ${s.arena.queue.waiting} waiting` : "–"}</td></tr>
          <tr><th>Last verified slot</th><td className="num">{s.arenaSlot ?? "–"}</td></tr>
          <tr><th>Program</th><td className="mono">{dep.programId}</td></tr>
          {h?.deployment && <tr><th>Deployment</th><td className="small">{h.deployment} · ELF sha256 <span className="mono">{h.elf_sha256}</span></td></tr>}
          <tr><th>Rules</th><td className="mono">{s.config?.rules_hash ?? "–"}</td></tr>
          <tr><th>Private rollup</th><td>{dep.per} ({dep.privacy === "live-per" ? "live" : "emulated locally"})</td></tr>
        </tbody>
      </table>
    </div>
  );
}

export function HowItWorks() {
  const dep = useDeployment();
  return (
    <div className="page prose" style={{ marginTop: 0 }}>
      <h1>How it works</h1>
      <p>Two live markets are drawn at random from BTC, ETH, SOL, DOGE, XRP and BNB. The first moves the orb right or left, the second up or down. You predict where the orb will be when the round closes.</p>
      <h2>Timing</h2>
      <ul>
        <li><strong>15 s offer.</strong> When two or more players are ready, each gets a seat offer and signs one entry. Waiting in the queue is free.</li>
        <li><strong>Preparation.</strong> The pair is drawn by verifiable randomness and private records are set up. No timer runs until the start time is on chain.</li>
        <li><strong>12 s picking.</strong> Place and move two shots. Edits are saved privately with a session key, without more wallet prompts.</li>
        <li><strong>6 s locked.</strong> Choices are frozen; the orb keeps moving.</li>
        <li><strong>Verification.</strong> The closing prices are verified on chain, then scores and payouts are final.</li>
        {!dep.marketOnly && <li><strong>Mining settlement</strong> takes longer: the official ORE result must be recorded and every seat cleared before the combined result and the next paid game.</li>}
      </ul>
      <h2>Winning and ties</h2>
      <p>The orb's final position is measured in cells from the centre, using the verified opening and closing prices. Your score is the distance (across plus up) from the final position to the nearer of your two shots. The lowest score wins the whole entry pool; tied winners split it equally. Two players who tie get 0.1 each. A wallet that made no valid shot is refunded in a larger round. If fewer than two players made valid shots, everyone is refunded. Orbshot takes zero.</p>
      <h2>Volatility</h2>
      <p>Each asset has its own cell size, so a cell is a similar move for quiet and volatile markets. A big move can carry the orb off the board; it is then scored where it really is, never clipped to the edge.</p>
      <h2>Privacy and its limits</h2>
      <p>Your shots are stored in a private record on the MagicBlock private rollup that only your wallet can read until the reveal. Other players, the public API and Orbshot's operators cannot see them. Your deposit amount and your wallet's participation are public on chain.</p>
      {!dep.marketOnly && (
        <>
          <h2>Optional mining</h2>
          <p>You may add 1 to 3 extra mining-only cells (0.01 SOL each in reserve). Both market shots then also qualify for mining. Matching an ORE tile gives eligibility only; returns come from the official ORE program and are not guaranteed. Unused reserve returns to you and is not profit. First-time setup up to 0.008 SOL is disclosed before you sign.</p>
        </>
      )}
      <h2>Costs</h2>
      <p>Entry 0.1 {dep.unit}. You also pay small network fees and account rent; rent returns when the round's accounts are closed. The exact maximum debit is shown before you sign.</p>
      <h2>Outages</h2>
      <p>If price data stops, the orb freezes with its age, then disappears; nothing is invented. If the service is down, your funds stay on chain and every settlement step can be completed by anyone. See <Link to="/recovery">Recovery</Link>.</p>
      {dep.marketOnly && <><h2>This devnet lab</h2><p>Devnet has no official ORE program, so this lab runs the market game only: no extras, no setup, no mining wait. Test SOL has no monetary value.</p></>}
    </div>
  );
}

export function NotFound() {
  return <div className="page"><h1>Not found</h1><p><Link to="/">Back to orbshot.</Link></p></div>;
}

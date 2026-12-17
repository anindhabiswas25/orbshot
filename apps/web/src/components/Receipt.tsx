// Personal receipt (ORB-UX-001 §6). Every component separately; a returned
// reserve is not profit; ORE raw units stay separate from SOL; pending,
// claimable, paid and finalized are distinct labels. Values the services do
// not report are marked unavailable rather than estimated.
import type { ReceiptView, ResultView } from "../data/api.ts";
import type { Deployment } from "../config/deployments.ts";
import { explorerUrl } from "../config/deployments.ts";
import { lamports, signedSol, sol, tokenUnits } from "../lib/units.ts";

const ORE_DECIMALS = 11;

type Status = "pending" | "claimable" | "paid" | "finalized" | "unavailable" | "n/a";

function statusOf(r: ReceiptView | null, component: string, finalized: boolean): Status {
  const c = r?.components.find((x) => x.component === component);
  if (!c) return r?.pending.length ? "pending" : "unavailable";
  if (c.resolved) return finalized ? "finalized" : "paid";
  if (r?.pending.some((p) => p === "claim_for" || p === "settle_mining_sol" || p === "claim_ore" || p === "release_unused")) return "claimable";
  return "pending";
}

export function Receipt({ dep, receipt, result, preview, entryLamports }: { dep: Deployment; receipt: ReceiptView | null; result: ResultView | null; preview?: boolean; entryLamports?: bigint }) {
  const ch = receipt?.chain ?? null;
  const finalized = result?.kind === "FINALIZED" || result?.kind === "CANCELLED";
  const refund = receipt?.components.find((c) => c.component === "market")?.reason === "refund" || result?.kind === "CANCELLED";
  const deposit = ch ? BigInt(ch.deposit) : entryLamports ?? null;
  const market = ch ? BigInt(ch.market_paid) : null;
  const released = ch ? BigInt(ch.released) : null;
  const deployed = ch ? BigInt(ch.deployed) : null;
  const solPaid = ch ? BigInt(ch.sol_paid) : null;
  const setup = ch ? BigInt(ch.setup_actual) : null;
  const net = deposit !== null && market !== null ? market + (released ?? 0n) + (solPaid ?? 0n) - deposit : null;
  const na = <span className="badge unavailable">not in lab</span>;
  const marketSig = receipt?.components.find((c) => c.component === "market")?.signature ?? null;
  const link = marketSig ? explorerUrl(dep, "tx", marketSig) : null;

  return (
    <div className="stack" data-testid="receipt">
      <div className="spread">
        <div className="kv"><span className="k">{refund ? "Refund" : "Gross prize"}</span><span className="v num">{market === null ? "–" : `${sol(market)} ${dep.unit}`}</span></div>
        <div className="kv" style={{ textAlign: "right" }}><span className="k">Your net change</span><span className={`v num ${net !== null && net > 0n ? "ret pos" : net !== null && net < 0n ? "ret neg" : ""}`}>{net === null ? "–" : `${signedSol(net)} ${dep.unit}`}</span></div>
      </div>
      <table className="ledger">
        <tbody>
          <tr><th>Entry</th><td className="amount num">{deposit === null ? "–" : `−${sol(deposit)}`}</td><td><span className="badge">{preview ? "max" : "paid"}</span></td></tr>
          <tr><th>{refund ? "Market refund" : "Market payout"}</th><td className="amount num">{market === null ? "–" : sol(market)}</td><td><Badge s={statusOf(receipt, "market", finalized)} /></td></tr>
          <tr><th>Mining stake used</th><td className="amount num">{dep.marketOnly ? "" : sol(deployed)}</td><td>{dep.marketOnly ? na : <Badge s={statusOf(receipt, "mining_release", finalized)} />}</td></tr>
          <tr><th>Unused reserve returned<div className="small muted">a return of your own reserve, not profit</div></th><td className="amount num">{dep.marketOnly ? "" : sol(released)}</td><td>{dep.marketOnly ? na : <Badge s={statusOf(receipt, "mining_release", finalized)} />}</td></tr>
          <tr><th>Official SOL return</th><td className="amount num">{dep.marketOnly ? "" : sol(solPaid)}</td><td>{dep.marketOnly ? na : <Badge s={statusOf(receipt, "mining_sol", finalized)} />}</td></tr>
          <tr><th>Setup retained (ORE accounts)</th><td className="amount num">{dep.marketOnly ? "" : sol(setup)}</td><td>{dep.marketOnly ? na : <span className="badge">locked rent</span>}</td></tr>
          <tr><th>Account rent<div className="small muted">returned to the payer when the round's accounts close</div></th><td className="amount num" /><td><span className="badge unavailable">not itemized</span></td></tr>
          <tr><th>Network fees<div className="small muted">paid by your wallet; see the transaction</div></th><td className="amount num" /><td><span className="badge unavailable">not itemized</span></td></tr>
          <tr className="total"><th>Net SOL (excl. rent and fees)</th><td className="amount num">{net === null ? "–" : signedSol(net)}</td><td /></tr>
          <tr><th>Net ORE</th><td className="amount num">{dep.marketOnly ? "" : ch ? `${tokenUnits(ch.ore_paid, ORE_DECIMALS)} ORE` : "–"}</td><td>{dep.marketOnly ? na : null}</td></tr>
          {!dep.marketOnly && ch && <tr><th className="small">ORE raw units</th><td className="amount num small" colSpan={2}>{lamports(ch.ore_paid)} raw units, {ORE_DECIMALS} decimals</td></tr>}
        </tbody>
      </table>
      {dep.marketOnly && <p className="meta">Devnet lab receipt: market only. Lines marked "not in lab" do not exist on devnet. Nothing here is an ORE settlement.</p>}
      {link && <p className="meta"><a href={link} target="_blank" rel="noopener noreferrer">Market payment transaction</a></p>}
      {receipt && receipt.pending.length > 0 && <p className="meta">Open steps: {receipt.pending.join(", ")}. They can be completed by anyone; see <a href="/recovery">Recovery</a>.</p>}
    </div>
  );
}

function Badge({ s }: { s: Status }) {
  return <span className={`badge ${s}`}>{s}</span>;
}

/** Entry quote breakdown, shown before the single wallet prompt. */
export function QuoteTable({ dep, q }: { dep: Deployment; q: import("@orbshot/sdk/v2").Quote }) {
  const rows: [string, string, string?][] = [
    ["Market entry", q.market_entry_lamports],
    ["Mining reserve", q.mining_cap_lamports, q.extra_picks ? `${q.max_mining_cells} cells × ${sol(q.unit_lamports)}, dust ${lamports(q.dust_lamports)} lamports returned` : "none"],
    ["First-time setup (up to)", q.setup_cap_lamports, BigInt(q.setup_refundable_lamports) > 0n ? `${sol(q.setup_refundable_lamports)} refundable deposit` : undefined],
    ["Account rent (up to)", q.wallet_rent_cap_lamports, "returned when the round accounts close"],
    ["Network fees (up to)", q.wallet_network_fee_cap_lamports],
    ["Orbshot fee", q.orbshot_fee_lamports],
  ];
  return (
    <table className="ledger" data-testid="quote">
      <tbody>
        {rows.map(([k, v, note]) => (
          <tr key={k}><th>{k}{note && <div className="small muted">{note}</div>}</th><td className="amount num">{sol(v)} {dep.unit}</td></tr>
        ))}
        <tr className="total"><th>Maximum wallet debit</th><td className="amount num" data-testid="max-debit">{sol(q.max_wallet_debit_lamports)} {dep.unit}</td></tr>
        <tr><th className="small">Exact</th><td className="amount num small">{lamports(q.max_wallet_debit_lamports)} lamports</td></tr>
      </tbody>
    </table>
  );
}

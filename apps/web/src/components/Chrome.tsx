// Site chrome: header (wordmark, nav, network identity, status, wallet),
// wallet dialog, boot banners and footer.
import { useEffect, useRef, useState } from "react";
import { NavLink, Link } from "react-router";
import { useApp, useController, useDeployment, useMarket } from "../app/context.tsx";
import { ConnectedWallet, listWallets, onWalletsChanged, type WalletInfo } from "../wallet/standard.ts";
import { short, sol } from "../lib/units.ts";

export function Wordmark({ size = 20 }: { size?: number }) {
  return (
    <Link to="/" className="wordmark" style={{ fontSize: size }} aria-label="orbshot home">
      <svg width={size * 1.1} height={size * 1.1} viewBox="0 0 32 32" aria-hidden="true">
        <path d="M3 27 C 10 25, 15 15, 23 9" fill="none" stroke="#52665c" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="24.5" cy="8" r="4.2" fill="#e7fff0" />
      </svg>
      <span>orbshot<span className="dot">.</span></span>
    </Link>
  );
}

export function Header() {
  const dep = useDeployment();
  const s = useApp();
  const ready = s.boot.status === "ok" && s.health?.ready;
  const cls = s.boot.status === "mismatch" ? "bad" : s.boot.status === "offline" ? "bad" : ready ? "ok" : "warn";
  const text = s.boot.status === "mismatch" ? "Wrong network" : s.boot.status === "offline" ? "Offline" : s.boot.status === "checking" ? "Checking" : ready ? "Operational" : "Degraded";
  return (
    <header className="site-header">
      <Wordmark />
      <nav className="site-nav" aria-label="Main">
        <NavLink to="/play">Arena</NavLink>
        <NavLink to="/how-it-works">How it works</NavLink>
        <NavLink to="/activity">Activity</NavLink>
      </nav>
      <span className={`identity${dep.signing ? "" : " locked"}`} title={dep.valueNote} data-testid="identity">{dep.identity}</span>
      <Link to="/status" className={`status-dot ${cls}`} aria-label={`Service status: ${text}`}>{text}</Link>
      <WalletButton />
    </header>
  );
}

export function WalletButton() {
  const c = useController();
  const dep = useDeployment();
  const s = useApp();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (s.wallet) {
    return (
      <div className="row" style={{ gap: 8 }}>
        <span className="meta num" data-testid="wallet-address" title={s.wallet.address}>
          {short(s.wallet.address)}{s.balance !== null && <span className="hide-narrow">{` · ${sol(s.balance)} ${dep.unit}`}</span>}
        </span>
        <button className="btn small quiet" type="button" onClick={() => void c.disconnect()}>Disconnect</button>
      </div>
    );
  }
  return (
    <>
      <button ref={opener} className="btn small" type="button" onClick={() => setOpen(true)} disabled={s.boot.status !== "ok"}>Connect wallet</button>
      {open && <WalletDialog onClose={() => (setOpen(false), opener.current?.focus())} />}
    </>
  );
}

export function WalletDialog({ onClose }: { onClose: () => void }) {
  const c = useController();
  const dep = useDeployment();
  const ref = useRef<HTMLDialogElement>(null);
  const [wallets, setWallets] = useState<WalletInfo[]>(() => listWallets(dep.chain));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => onWalletsChanged(() => setWallets(listWallets(dep.chain))), [dep.chain]);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    const close = () => onClose();
    d.addEventListener("close", close);
    return () => d.removeEventListener("close", close);
  }, [onClose]);
  const pick = async (w: WalletInfo) => {
    setErr(null);
    if (!w.supportsChain) return setErr(`${w.name} does not offer ${dep.network}. Switch the wallet's network, or use another wallet.`);
    setBusy(w.name);
    try {
      await c.connect(await ConnectedWallet.connect(w.wallet, dep.chain));
      ref.current?.close();
    } catch (e) {
      setErr(`Could not connect: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <dialog ref={ref} aria-labelledby="wd-title">
      <h2 id="wd-title" style={{ fontSize: 18 }}>Connect a wallet</h2>
      <p className="meta" style={{ marginTop: 8 }}>
        {dep.identity}. Connecting signs nothing. You will be asked to sign in (an authentication message, not a transaction) and later to approve one entry per round.
        Orbshot never asks for a seed phrase.
      </p>
      {wallets.length === 0 ? (
        <p style={{ marginTop: 16 }}>No compatible wallet found. Install a Solana wallet that supports {dep.network}, message signing and transaction signing, then reload.</p>
      ) : (
        <ul className="wallet-list">
          {wallets.map((w) => (
            <li key={w.name}>
              <button className="btn block" type="button" onClick={() => void pick(w)} disabled={!!busy}>
                {w.icon && <img src={w.icon} alt="" />}
                {w.name}
                {!w.supportsChain && <span className="badge unavailable">no {dep.network}</span>}
                {busy === w.name && <span className="meta">connecting…</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="err" role="alert">{err}</p>}
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
        <button className="btn quiet" type="button" onClick={() => ref.current?.close()}>Close</button>
      </div>
    </dialog>
  );
}

export function BootBanner() {
  const s = useApp();
  const dep = useDeployment();
  if (s.boot.status === "mismatch") {
    return (
      <div className="banner bad" role="alert" data-testid="wrong-network">
        <strong>Wrong network.</strong> This app is pinned to {dep.identity}. The service reports something else, so signing is disabled.
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{s.boot.problems.map((p) => <li key={p}>{p}</li>)}</ul>
      </div>
    );
  }
  if (s.boot.status === "offline") {
    return <div className="banner bad" role="alert">The Orbshot service is unreachable. Your funds stay on chain; see <Link to="/recovery">Recovery</Link> for RPC and CLI directions.</div>;
  }
  if (!dep.signing) {
    return <div className="banner warn" role="status">Mainnet private preview: read only. Signing is locked until a separately authorized release. {dep.valueNote}</div>;
  }
  if (s.config?.pause.admissions) return <div className="banner warn" role="status">Admissions are paused. Open rounds continue and every exit stays available.</div>;
  return null;
}

/** Small connection indicator for the rail. */
export function ConnectionIndicator() {
  const m = useMarket();
  const s = useApp();
  return (
    <div className="conn" aria-label="Connection">
      <span>stream {m.roundId ? m.socket : "idle (no live round)"}{m.reconnects ? ` · ${m.reconnects} reconnects` : ""}</span>
      {m.roundId && <span>market {m.watch === "OK" ? (m.tick ? "live" : "waiting") : m.watch.toLowerCase()}</span>}
      {s.arenaSlot && <span className="num">slot {s.arenaSlot}</span>}
    </div>
  );
}

export function Footer() {
  const dep = useDeployment();
  return (
    <footer className="site-footer">
      <span>{dep.identity}. {dep.valueNote}</span>
      <span className="row" style={{ gap: 16 }}>
        <Link to="/recovery">Recovery</Link>
        <Link to="/status">Status</Link>
        <Link to="/how-it-works">How it works</Link>
      </span>
    </footer>
  );
}

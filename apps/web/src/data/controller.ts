// App controller: one instance per page. Owns the API session, the wallet
// connection, polling, the public market stream, the join flow and the
// private edit loop. React reads immutable snapshots (useSyncExternalStore);
// the board reads the market store directly on animation frames.
//
// Invariants:
// * Nothing signs on load. Every wallet prompt follows a click.
// * The join is signed once and sent once. While its outcome is uncertain
//   the app shows the signature and checks status; it never re-signs.
// * Wallet or network change drops the API token, the session key, the PER
//   connections, the queue heartbeat and restarts the sockets.
// * Picks live only in this object's memory.
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { Quote } from "@orbshot/sdk/v2";
import { MarketStreamClient } from "@orbshot/sdk/v2/market-client";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";
import { checkApiIdentity, type Deployment } from "../config/deployments.ts";
import { Api, ApiError, type ConfigView, type EntryView, type HealthView, type JoinTemplate, type ReceiptView, type RoundDetail, type ResultView } from "./api.ts";
import { checkJoinTemplate, checkQuote, type ReviewContext } from "./join.ts";
import { PerClient, PerError, perConnection, perToken, sessionSigner, signWith, type EditSigner } from "./per.ts";
import { telemetry, wallNow } from "./telemetry.ts";
import { ConnectedWallet, isRejection } from "../wallet/standard.ts";
import { derivePhase, type ArenaView, type JoinStage, type PhaseOut, type RoundView, type TicketView } from "../state/phase.ts";
import { initialPicks, needsSend, nextRevision, picksReducer, type PickAction, type PickState } from "../state/picks.ts";
import { watchdog, type Watch } from "../state/market.ts";

export interface JoinState {
  stage: JoinStage;
  roundId: string | null;
  offerId: string | null;
  extras: number;
  quote: Quote | null;
  disclosures: string[];
  problems: string[];
  sig: string | null;
  error: string | null;
  quotedAtMs: number | null;
  confirmMs: number | null;
}

export interface AppState {
  boot: { status: "checking" | "ok" | "mismatch" | "offline"; problems: string[] };
  config: ConfigView | null;
  health: HealthView | null;
  arena: ArenaView | null;
  arenaSlot: string | null;
  wallet: { address: string; name: string } | null;
  walletError: string | null;
  signedIn: boolean;
  signingIn: boolean;
  balance: bigint | null;
  allowlisted: boolean | null;
  ticket: TicketView | null;
  round: RoundDetail | null;
  result: ResultView | null;
  entries: EntryView[] | null;
  receipt: ReceiptView | null;
  join: JoinState;
  picks: PickState;
  session: "none" | "active" | "lost";
  ownerRead: "none" | "pending" | "ok" | "failed";
  phase: PhaseOut;
  announce: string;
  busy: string | null;
  error: string | null;
  lastRoundPlayed: string | null;
}

export interface MarketState {
  tick: MarketTickV2 | null;
  lastTickAtMs: number;
  receivedAtMs: number;
  watch: Watch;
  silentMs: number;
  socket: string;
  reconnects: number;
  roundId: string | null;
}

const emptyJoin = (): JoinState => ({ stage: "idle", roundId: null, offerId: null, extras: 0, quote: null, disclosures: [], problems: [], sig: null, error: null, quotedAtMs: null, confirmMs: null });

class Store<T> {
  private subs = new Set<() => void>();
  constructor(public value: T) {}
  get = () => this.value;
  sub = (f: () => void) => (this.subs.add(f), () => void this.subs.delete(f));
  set(v: T) {
    this.value = v;
    for (const f of this.subs) f();
  }
}

export class Controller {
  readonly api: Api;
  readonly rpc: Connection;
  readonly state: Store<AppState>;
  readonly market: Store<MarketState>;
  private wallet: ConnectedWallet | null = null;
  private session: Keypair | null = null;
  private sessionPer: PerClient | null = null;
  private ownerPer: PerClient | null = null;
  private stream: MarketStreamClient | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private hb: ReturnType<typeof setInterval> | null = null;
  private clockOffsetMs = 0;
  private bestRtt = Infinity;
  private editing = false;
  private roundPollAt = 0;
  private finalLoaded = new Set<string>();
  /** Rounds the chain no longer holds (closed after settlement): retried rarely. */
  private missing = new Map<string, number>();
  private stopped = false;
  private epoch = 0;
  private privateWs: WebSocket | null = null;
  private joinRec: import("./telemetry.ts").JoinRec | null = null;

  constructor(readonly dep: Deployment, apiBase = "") {
    this.api = new Api(apiBase);
    this.rpc = new Connection(dep.rpc, { commitment: "confirmed", disableRetryOnRateLimit: true });
    this.state = new Store<AppState>({
      boot: { status: "checking", problems: [] }, config: null, health: null, arena: null, arenaSlot: null, wallet: null, walletError: null,
      signedIn: false, signingIn: false, balance: null, allowlisted: null, ticket: null, round: null, result: null, entries: null, receipt: null,
      join: emptyJoin(), picks: initialPicks(0), session: "none", ownerRead: "none",
      phase: { phase: "waiting", role: "none", roundId: null, remainingS: null, detail: "Waiting for the next round" },
      announce: "", busy: null, error: null, lastRoundPlayed: null,
    });
    this.market = new Store<MarketState>({ tick: null, lastTickAtMs: 0, receivedAtMs: 0, watch: "OK", silentMs: 0, socket: "connecting", reconnects: 0, roundId: null });
  }

  // ------------------------------------------------------------ lifecycle

  async start() {
    this.stopped = false;
    await this.verifyIdentity();
    if (this.state.value.boot.status !== "ok") {
      this.timers.push(setInterval(() => void this.verifyIdentity(), 10_000));
      return;
    }
    this.startStream();
    this.timers.push(setInterval(() => void this.pollArena(), 1_000));
    this.timers.push(setInterval(() => void this.pollTicket(), 2_500)); // ≤ 30 req/min (API contract)
    this.timers.push(setInterval(() => this.tickClock(), 250));
    this.timers.push(setInterval(() => void this.verifyIdentity(), 30_000));
    void this.pollArena();
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.hb) clearInterval(this.hb);
    this.stream?.stop();
  }

  nowS() {
    return (Date.now() + this.clockOffsetMs) / 1000;
  }

  private patch(p: Partial<AppState>) {
    const next = { ...this.state.value, ...p };
    next.phase = this.derive(next);
    if (next.phase.phase !== this.state.value.phase.phase) next.announce = announceFor(next.phase);
    this.state.set(next);
  }

  private derive(s: AppState): PhaseOut {
    const m = this.market.value.tick;
    const closeVerified = !!(m && s.round && m.round_id === s.round.round_id && (m.close || m.quality === "VERIFIED_CLOSE")) || !!s.result;
    return derivePhase({
      marketOnly: this.dep.marketOnly, wallet: s.wallet?.address ?? null, arena: s.arena, ticket: s.ticket, join: { stage: s.join.stage, roundId: s.join.roundId },
      round: s.round as RoundView | null, nowS: this.nowS(), closeVerified, outstanding: s.result ? s.result.outstanding_seats.length : null,
      miningStarted: !this.dep.marketOnly && !!s.round && s.round.status === "SETTLING",
    });
  }

  /** Genesis, program and profile of the API against the pin; RPC genesis too. */
  async verifyIdentity() {
    try {
      const [cfg, health] = await Promise.all([this.api.config(), this.api.health().catch(() => null)]);
      const problems = checkApiIdentity(this.dep, cfg, health);
      if (problems.length === 0 && this.dep.genesis) {
        const g = await this.rpc.getGenesisHash().catch(() => null);
        if (g && g !== this.dep.genesis) problems.push(`send RPC genesis ${g} is not the pinned ${this.dep.network} genesis`);
      }
      const status = problems.length ? "mismatch" : "ok";
      const changed = this.state.value.boot.status !== status;
      this.patch({ boot: { status, problems }, config: cfg, health });
      if (changed && status === "mismatch") this.dropWalletSession("Network changed");
      if (changed && status === "ok" && this.timers.length <= 1) {
        for (const t of this.timers) clearInterval(t);
        this.timers = [];
        void this.start();
      }
    } catch (e) {
      this.patch({ boot: { status: "offline", problems: [String((e as Error).message ?? e)] } });
    }
  }

  private startStream() {
    this.stream?.stop();
    this.stream = new MarketStreamClient({
      api: this.api.base || location.origin,
      onTick: (e) => {
        if (e.verdict !== "accepted" && e.verdict !== "epoch_reset") return;
        telemetry.tick(e.tick.round_id, e.receivedMs);
        this.market.set({ ...this.market.value, tick: e.tick, lastTickAtMs: wallNow(), receivedAtMs: e.receivedMs, roundId: e.tick.round_id });
      },
      onStatus: (s) => this.market.set({ ...this.market.value, socket: s.state, reconnects: s.reconnects, roundId: s.roundId }),
    });
    this.stream.start();
  }

  private tickClock() {
    const m = this.market.value;
    const w = watchdog(m.tick, m.lastTickAtMs, wallNow());
    if (w.watch !== m.watch) {
      telemetry.watch(w.watch, m.tick?.round_id ?? null);
      this.market.set({ ...m, watch: w.watch, silentMs: w.silentMs });
    } else if (w.watch !== "OK") this.market.set({ ...m, silentMs: w.silentMs });
    // Re-derive the phase as time passes (timers come from authoritative t0/t_lock/t_end).
    const s = this.state.value;
    const ph = this.derive(s);
    if (ph.phase !== s.phase.phase || Math.floor(ph.remainingS ?? -1) !== Math.floor(s.phase.remainingS ?? -1)) this.patch({});
    if (ph.phase === "picking") void this.pumpEdits();
  }

  // ------------------------------------------------------------ polling

  private async pollArena() {
    if (this.stopped) return;
    try {
      const t0 = Date.now();
      const r = await this.api.arena();
      const t1 = Date.now();
      const rtt = t1 - t0;
      if (rtt <= this.bestRtt * 1.5 || rtt < 150) {
        this.bestRtt = Math.min(this.bestRtt, rtt);
        this.clockOffsetMs = r.meta.server_time_ms - (t0 + t1) / 2;
      }
      const a = r.data;
      this.patch({ arena: a, arenaSlot: (a as unknown as { slot: string }).slot ?? null });
      await this.pollRound(a);
    } catch {
      /* readiness and identity checks surface outages */
    }
  }

  private focusRound(a: ArenaView): string | null {
    const s = this.state.value;
    return a.active_round?.round_id ?? s.join.roundId ?? s.ticket?.offer?.round_id ?? a.last_result_round_id ?? null;
  }

  private async pollRound(a: ArenaView) {
    const id = this.focusRound(a);
    if (!id) return this.patch({ round: null });
    const miss = this.missing.get(id);
    if (miss && Date.now() - miss < 30_000) return;
    const s = this.state.value;
    // Fetch the full round only when something changed: a new id, a status or seat
    // change reported by the arena, or every 5 s (keeps one page well under the
    // API's per-IP read limit; the arena already carries t0, t_lock and t_end).
    const ar = a.active_round;
    const changed = !s.round || s.round.round_id !== id || (ar && ar.round_id === id && (ar.status !== s.round.status || ar.seats !== s.round.entry_count));
    const pendingFinal = !!s.round && ["FINALIZED", "CANCELLED"].includes(String(s.round.status)) && !this.finalLoaded.has(id);
    if (!changed && Date.now() - this.roundPollAt < (pendingFinal ? 2_000 : 5_000)) return;
    this.roundPollAt = Date.now();
    try {
      const round = await this.api.round(id);
      const changedRound = s.round?.round_id !== id;
      this.patch({ round, ...(changedRound ? { result: null, entries: null, receipt: null } : {}) });
      if (changedRound) this.onNewRound(round);
      const final = round.status === "FINALIZED" || round.status === "CANCELLED";
      if (final && !this.finalLoaded.has(id)) {
        const [result, fetched] = await Promise.all([this.api.result(id).catch(() => null), this.api.entries(id).catch(() => null)]);
        // The idle rent sweep closes entry accounts soon after finalization: keep what we already have.
        const prev = this.state.value.entries;
        const entries = fetched && fetched.length ? fetched : prev && prev.length ? prev : fetched;
        // Retry on the next poll until both are served (the result can lag the
        // status by a moment) and, for combined rounds, until every seat has
        // cleared: a result served with outstanding seats is refreshed.
        if (result && entries?.length && (this.dep.marketOnly || result.outstanding_seats.length === 0)) this.finalLoaded.add(id);
        this.patch({ result: result ?? this.state.value.result, entries });
        if (this.state.value.signedIn && round.roster.some((x) => x.wallet === this.state.value.wallet?.address)) void this.loadReceipt(id);
      } else if (round.status === "SETTLING" && !this.dep.marketOnly) {
        this.patch({ result: await this.api.result(id).catch(() => null) });
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_FOUND") {
        this.missing.set(id, Date.now());
        // A finished round whose accounts were just closed (rent returned): keep the
        // final view this page already holds; only drop rounds we never saw final.
        const cur = this.state.value.round;
        const keep = cur?.round_id === id && (cur.status === "FINALIZED" || cur.status === "CANCELLED");
        if (!keep) this.patch({ round: null });
      }
    }
  }

  async loadReceipt(id: string) {
    for (let i = 0; i < 20 && !this.stopped; i++) {
      const r = await this.api.receipt(id).catch(() => null);
      if (r) this.patch({ receipt: r });
      if (r && r.pending.length === 0 && r.components.length > 0) return;
      await sleep(3_000);
    }
  }

  private onNewRound(round: RoundView) {
    const me = this.state.value.wallet?.address;
    const seated = !!me && round.roster.some((x) => x.wallet === me);
    if (!seated && this.state.value.join.roundId !== round.round_id) {
      // Someone else's round (spectating): our picks and session do not apply.
      if (this.state.value.picks.k !== 0 || this.state.value.picks.confirmed) this.patch({ picks: initialPicks(0) });
    }
  }

  private async pollTicket() {
    const s = this.state.value;
    if (!s.signedIn || this.stopped) return;
    try {
      let t = await this.api.ticket();
      if (t.state === "waiting" || t.state === "offered") {
        // A ticket restored from an earlier page or tab: keep its presence alive
        // (and renew it now if it lapsed), or the scheduler silently skips it.
        if (!this.hb) {
          t = (await this.api.heartbeat().catch(() => null))?.data ?? t;
          this.startHeartbeat();
        }
      } else if (this.hb) {
        clearInterval(this.hb);
        this.hb = null;
      }
      this.patch({ ticket: t });
      const offer = t.offer;
      // Start quoting the moment an offer arrives (quote ≈ 2.8 s of the 15 s window).
      if (offer && offer.state === "offered" && s.join.offerId !== offer.offer_id && Date.parse(offer.expires_at) > Date.now() + this.clockOffsetMs) {
        void this.prepareQuote(offer, 0, "poll");
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_FOUND") this.patch({ ticket: null });
    }
  }

  // ------------------------------------------------------------ wallet

  async connect(w: ConnectedWallet) {
    await this.wallet?.disconnect();
    this.wallet = w;
    w.onChange(() => {
      // Account or chain changed inside the wallet: invalidate everything bound to the old identity.
      this.dropWalletSession("Wallet changed");
      this.wallet = null;
      this.patch({ wallet: null });
    });
    this.patch({ wallet: { address: w.address, name: w.wallet.name }, walletError: null, signedIn: false, ticket: null, allowlisted: null });
    void this.refreshBalance();
  }

  async disconnect() {
    this.dropWalletSession("Disconnected");
    await this.wallet?.disconnect();
    this.wallet = null;
    this.patch({ wallet: null, balance: null });
  }

  private dropWalletSession(why: string) {
    this.epoch++;
    this.api.clear();
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    this.session = null;
    this.sessionPer = null;
    this.ownerPer = null;
    this.closePrivateStream();
    this.startStream();
    this.patch({ signedIn: false, ticket: null, join: emptyJoin(), picks: initialPicks(0), session: "none", ownerRead: "none", receipt: null, announce: why });
  }

  async refreshBalance() {
    const w = this.state.value.wallet;
    if (!w) return;
    const b = await this.rpc.getBalance(new PublicKey(w.address), "confirmed").catch(() => null);
    this.patch({ balance: b === null ? null : BigInt(b) });
  }

  async signIn() {
    const w = this.wallet;
    if (!w || this.state.value.boot.status !== "ok") return;
    this.patch({ signingIn: true, error: null });
    try {
      await this.api.login(w.address, (m) => w.signMessage(m));
      this.patch({ signedIn: true, signingIn: false });
      this.openPrivateStream();
      void this.pollTicket();
    } catch (e) {
      this.patch({ signingIn: false, error: isRejection(e) ? "Sign-in was declined in the wallet." : `Sign-in failed: ${(e as Error).message}` });
    }
  }

  /**
   * Private stream (queue.me:<wallet>): seat.offered starts the quote at once;
   * any other ticket event refreshes the ticket. Polling stays as fallback.
   */
  private openPrivateStream() {
    this.closePrivateStream();
    const token = this.api.bearer;
    const wallet = this.state.value.wallet?.address;
    if (!token || !wallet) return;
    const epoch = this.epoch;
    const base = (this.api.base || location.origin).replace(/^http/, "ws");
    const ws = new WebSocket(`${base}/v2/stream`);
    this.privateWs = ws;
    const openedAt = Date.now();
    ws.onopen = () => {
      ws.send(JSON.stringify({ op: "auth", token }));
      // Only events from now on; the current ticket comes from the poll.
      void this.api.call<{ sequence: string }[]>("GET", `/v2/events?topic=queue.me:${wallet}`).then((r) => {
        const last = r.data.length ? r.data[r.data.length - 1]!.sequence : "0";
        if (this.privateWs === ws) ws.send(JSON.stringify({ op: "subscribe", topic: `queue.me:${wallet}`, after: last }));
      }).catch(() => ws.send(JSON.stringify({ op: "subscribe", topic: `queue.me:${wallet}`, after: "0" })));
    };
    ws.onmessage = (m) => {
      if (epoch !== this.epoch) return;
      let ev: { type?: string; round_id?: string; payload?: { offer_id?: string; seat?: number; expires_at?: string } } | null = null;
      try {
        ev = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (ev?.type === "seat.offered" && ev.payload?.offer_id && ev.round_id && ev.payload.expires_at && Date.parse(ev.payload.expires_at) > Date.now() + this.clockOffsetMs) {
        const offer = { offer_id: ev.payload.offer_id, round_id: ev.round_id, seat: ev.payload.seat ?? 0, expires_at: ev.payload.expires_at, state: "offered" };
        if (this.state.value.join.offerId !== offer.offer_id) {
          this.patch({ ticket: { ...(this.state.value.ticket ?? { state: "offered", rank: null, ahead: null, replay: false }), state: "offered", offer } });
          void this.prepareQuote(offer, 0, "stream");
        }
      }
      if (ev?.type) void this.pollTicket();
    };
    ws.onclose = () => {
      if (this.privateWs !== ws || epoch !== this.epoch || this.stopped) return;
      this.privateWs = null;
      setTimeout(() => this.state.value.signedIn && epoch === this.epoch && this.openPrivateStream(), Math.min(5000, 500 + (Date.now() - openedAt < 2000 ? 2000 : 0)));
    };
  }

  private closePrivateStream() {
    const ws = this.privateWs;
    this.privateWs = null;
    ws?.close();
  }

  // ------------------------------------------------------------ queue

  async joinQueue() {
    const s = this.state.value;
    if (!s.signedIn || !s.wallet) return;
    this.patch({ busy: "queue", error: null });
    try {
      const last = s.arena?.last_result_round_id;
      const wasIn = !!last && s.lastRoundPlayed === last && !!s.arena?.replay_allowed;
      const t = wasIn ? await this.api.replay(s.wallet.address, last!).catch(() => this.api.queue(s.wallet!.address, `${Date.now()}`)) : await this.api.queue(s.wallet.address, `${Date.now()}`);
      this.patch({ ticket: t.data, allowlisted: true, busy: null, join: emptyJoin(), picks: initialPicks(0) });
      this.startHeartbeat();
    } catch (e) {
      const forbidden = e instanceof ApiError && e.code === "FORBIDDEN";
      this.patch({ busy: null, allowlisted: forbidden ? false : s.allowlisted, error: forbidden ? "This wallet is not on the private-beta allowlist." : `Could not join the queue: ${(e as Error).message}` });
    }
  }

  private startHeartbeat() {
    if (this.hb) return;
    this.hb = setInterval(() => void this.api.heartbeat().catch(() => {}), 20_000);
  }

  async leaveQueue() {
    const s = this.state.value;
    if (!s.wallet) return;
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    this.patch({ busy: "leave" });
    await this.api.leave(s.wallet.address, `${Date.now()}`).catch(() => null);
    this.patch({ busy: null, ticket: null, join: emptyJoin() });
  }

  /** Decline an offer: leave the queue (no charge); the seat goes to the next wallet. */
  async decline() {
    this.session = null;
    this.patch({ join: { ...this.state.value.join, stage: "declined" } });
    await this.leaveQueue();
  }

  // ------------------------------------------------------------ join

  private reviewContext(offer: NonNullable<TicketView["offer"]>, extras: number): ReviewContext | null {
    const s = this.state.value;
    if (!s.config || !s.wallet || !this.session) return null;
    return {
      wallet: s.wallet.address, genesis: s.config.genesis_hash, programId: this.dep.programId, rulesHash: s.config.rules_hash,
      admissionSigner: (s.config as unknown as { admission_signer: string }).admission_signer, offer, extras,
      sessionSigner: this.session.publicKey.toBase58(), arena: (s.config as unknown as { arena: number }).arena ?? 0,
      setupCapMax: BigInt(s.config.rules?.setupCapMax ?? "0"),
    };
  }

  /** Quote a package. A new package (or a changed quote) needs a fresh review. */
  async prepareQuote(offer: NonNullable<TicketView["offer"]>, extras: number, via: "stream" | "poll" = "poll") {
    const s = this.state.value;
    if (!s.wallet || !s.config || !this.dep.signing) return;
    if (!this.joinRec || this.joinRec.offer_id !== offer.offer_id) {
      this.joinRec = { round: offer.round_id, offer_id: offer.offer_id, seen_ms: wallNow(), via, left_at_seen_ms: Date.parse(offer.expires_at) - (Date.now() + this.clockOffsetMs), quote_ms: null, sign_click_ms: null, confirmed_ms: null, error: null };
      telemetry.joins.push(this.joinRec);
    }
    const tq = wallNow();
    if (this.dep.marketOnly && extras !== 0) extras = 0;
    const epoch = this.epoch;
    this.session = Keypair.generate(); // in memory only; bound into the signed grant
    this.patch({ join: { ...emptyJoin(), stage: "quoting", roundId: offer.round_id, offerId: offer.offer_id, extras }, picks: initialPicks(extras) });
    try {
      const q = await this.api.quote(s.wallet.address, offer.round_id, { offer_id: offer.offer_id, extras, rules_hash: s.config.rules_hash, session_signer: this.session.publicKey.toBase58() });
      if (epoch !== this.epoch) return;
      const ctx = this.reviewContext(offer, extras)!;
      const problems = checkQuote(q.data.quote, ctx);
      if (this.joinRec) this.joinRec.quote_ms = Math.round(wallNow() - tq);
      this.patch({ join: { ...this.state.value.join, stage: "review", quote: q.data.quote, disclosures: q.data.disclosures, problems, quotedAtMs: Date.now() } });
      void this.refreshBalance();
    } catch (e) {
      if (epoch !== this.epoch) return;
      const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message;
      if (this.joinRec) this.joinRec.error = `quote: ${msg}`.slice(0, 160);
      this.patch({ join: { ...this.state.value.join, stage: "failed", error: `Quote failed. ${msg}. You can wait for the next offer; nothing was charged.` } });
    }
  }

  /** The one wallet transaction prompt for this entry. */
  async signJoin() {
    const s = this.state.value;
    const j = s.join;
    const offer = s.ticket?.offer;
    const w = this.wallet;
    if (!this.dep.signing || j.stage !== "review" || !j.quote || !offer || !w || !this.session) return;
    if (j.problems.length) return;
    const epoch = this.epoch;
    if (this.joinRec) this.joinRec.sign_click_ms = Math.round(wallNow() - this.joinRec.seen_ms);
    this.patch({ join: { ...j, stage: "signing", error: null } });
    try {
      const ctx = this.reviewContext(offer, j.extras)!;
      const tpl: JoinTemplate = (await this.api.joinTx(w.address, { quote_hash: j.quote.quote_hash, offer_id: offer.offer_id, rules_hash: j.quote.rules_hash })).data;
      const { problems, tx } = checkJoinTemplate(tpl, j.quote, ctx);
      if (problems.length || !tx) {
        this.patch({ join: { ...this.state.value.join, stage: "failed", problems, error: "The join transaction did not match the quote. Nothing was signed." } });
        return;
      }
      if (this.dep.genesis) {
        const g = await this.rpc.getGenesisHash();
        if (g !== this.dep.genesis) throw new Error("the send RPC is on another network");
      }
      const bal = BigInt(await this.rpc.getBalance(new PublicKey(w.address), "confirmed"));
      if (bal < BigInt(j.quote.max_wallet_debit_lamports)) {
        this.patch({ balance: bal, join: { ...this.state.value.join, stage: "failed", error: "Not enough balance for the maximum debit. Nothing was signed." } });
        return;
      }
      const unsigned = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const signedBytes = await w.signTransaction(Uint8Array.from(unsigned));
      if (epoch !== this.epoch) return;
      if (this.nowS() >= Number(j.quote.expires_at_unix_s)) {
        // Signed after the offer deadline: the grant is void on chain. Never send it.
        this.patch({ join: { ...this.state.value.join, stage: "failed", error: "The offer expired before the wallet signed. Nothing was sent and nothing was debited." } });
        return;
      }
      const sig = signatureOf(signedBytes);
      this.patch({ join: { ...this.state.value.join, stage: "sending", sig }, lastRoundPlayed: offer.round_id });
      const t0 = performance.now();
      await this.rpc.sendRawTransaction(signedBytes, { skipPreflight: true, maxRetries: 5 }).catch((e) => {
        // A send error can still mean the transaction landed: check status, never re-sign.
        console.warn("send error; checking status", e);
      });
      this.patch({ join: { ...this.state.value.join, stage: "sent" } });
      const r = await this.rpc.confirmTransaction({ signature: sig, blockhash: tpl.blockhash, lastValidBlockHeight: tpl.last_valid_block_height }, "confirmed").catch(() => null);
      if (r && !r.value.err) {
        if (this.joinRec) this.joinRec.confirmed_ms = Math.round(wallNow() - this.joinRec.seen_ms);
        this.patch({ join: { ...this.state.value.join, stage: "confirmed", confirmMs: performance.now() - t0 } });
        void this.armSession(epoch);
        void this.refreshBalance();
      } else if (r && r.value.err) {
        this.patch({ join: { ...this.state.value.join, stage: "failed", error: `The join failed on chain (${JSON.stringify(r.value.err)}). Nothing was debited beyond the network fee.` } });
      } else {
        await this.reconcileJoin(sig);
      }
    } catch (e) {
      if (epoch !== this.epoch) return;
      const rejected = isRejection(e);
      const st = this.state.value.join;
      if (st.sig) return void this.reconcileJoin(st.sig);
      this.patch({ join: { ...st, stage: rejected ? "review" : "failed", error: rejected ? "You rejected the signature. Nothing was sent. You can sign again before the offer expires, or decline." : `Join failed: ${(e as Error).message}` } });
    }
  }

  /** Uncertain outcome: ask the chain (via RPC and the API) until known. */
  private async reconcileJoin(sig: string) {
    this.patch({ join: { ...this.state.value.join, stage: "sent", error: "Confirmation is taking longer than usual. Checking the signature; do not sign again." } });
    for (let i = 0; i < 40 && !this.stopped; i++) {
      const st = (await this.rpc.getSignatureStatuses([sig], { searchTransactionHistory: true }).catch(() => null))?.value[0];
      if (st?.err) return this.patch({ join: { ...this.state.value.join, stage: "failed", error: "The join failed on chain. Your entry was not taken." } });
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        this.patch({ join: { ...this.state.value.join, stage: "confirmed", error: null } });
        return void this.armSession(this.epoch);
      }
      const api = await this.api.txStatus(sig).catch(() => null);
      if (api?.status === "expired" || api?.status === "dropped") return this.patch({ join: { ...this.state.value.join, stage: "failed", error: "The join expired without landing. Nothing was debited." } });
      await sleep(1500);
    }
    this.patch({ join: { ...this.state.value.join, error: "Still unknown. Check the signature on the explorer; Activity will show the entry if it landed." } });
  }

  /** PER token for the session key (no wallet prompt). */
  private async armSession(epoch: number) {
    const k = this.session;
    if (!k) return;
    try {
      const { token } = await perToken(this.dep.per, k.publicKey, signWith(k));
      if (epoch !== this.epoch) return;
      this.sessionPer = new PerClient(this.dep.per, new PublicKey(this.dep.programId), perConnection(this.dep.per, token));
      this.patch({ session: "active" });
      void this.pumpEdits(); // taps made while the session was starting
    } catch (e) {
      this.patch({ session: "lost", error: `Private session could not start: ${(e as Error).message}` });
    }
  }

  // ------------------------------------------------------------ picks

  pick(a: PickAction) {
    const s = this.state.value;
    if (a.type === "tap" || a.type === "remove" || a.type === "confirm-clear") {
      if (s.phase.phase !== "picking" || s.phase.role !== "player") return;
    }
    this.patch({ picks: picksReducer(s.picks, a) });
    void this.pumpEdits();
  }

  /** Serialized edit loop: at most one revision in flight; the latest desired selection wins. */
  private async pumpEdits() {
    if (this.editing) return;
    const s = this.state.value;
    const round = s.round;
    if (!round || s.phase.phase !== "picking" || !s.wallet || !needsSend(s.picks)) return;
    const signer = this.editSigner();
    const per = this.sessionPer ?? this.ownerPer;
    if (!signer || !per) return;
    this.editing = true;
    const epoch = this.epoch;
    try {
      const rev = { revision: nextRevision(s.picks), market: [...s.picks.desired.market], extras: [...s.picks.desired.extras] };
      this.patch({ picks: picksReducer(s.picks, { type: "sent", rev }) });
      const sent = wallNow();
      try {
        const r = await per.replace(signer.signer, { roundId: BigInt(round.round_id), owner: new PublicKey(s.wallet.address), revision: rev.revision, market: rev.market, extras: rev.extras });
        if (epoch !== this.epoch) return;
        telemetry.edit({ round: round.round_id, revision: rev.revision, sent_ms: sent, ack_ms: r.ackMs, ok: true, err: null, signer: signer.kind });
        this.patch({ picks: picksReducer(this.state.value.picks, { type: "acked", revision: rev.revision }), announce: `Shot saved privately (revision ${rev.revision}).` });
      } catch (e) {
        if (epoch !== this.epoch) return;
        const code = e instanceof PerError ? e.code : isRejection(e) ? "Rejected" : (e as Error).message;
        telemetry.edit({ round: round.round_id, revision: rev.revision, sent_ms: sent, ack_ms: null, ok: false, err: code, signer: signer.kind });
        const t0 = Number(round.t0);
        // Right after t0 the private record may not be live on the PER yet (WrongPhase on
        // the PER's 1 s clock, InvalidExecutionLane/InvalidDelegation until delegation
        // lands; seen up to 2.3 s in the lab). Keep retrying the same revision until the lock.
        const early = (code === "WrongPhase" || code === "InvalidDelegation" || code === "InvalidExecutionLane" || code === "Timeout") && this.nowS() < Number(round.t_lock) - 0.3 && this.nowS() - t0 < 12;
        // Not yet live on the PER right after t0: the same revision is retried shortly, never silently dropped.
        const reason = early ? "retry" : code === "PicksLocked" ? "Locked at t12: this last edit did not land." : `Not saved: ${code}`;
        this.patch({ picks: picksReducer(this.state.value.picks, { type: "rejected", revision: rev.revision, reason: early ? "retry" : reason }) });
        if (early) {
          const p = this.state.value.picks;
          this.patch({ picks: { ...p, lost: null } });
          await sleep(250);
        } else this.patch({ announce: reason });
      }
    } finally {
      this.editing = false;
    }
    if (this.state.value.phase.phase === "picking" && needsSend(this.state.value.picks) && !this.state.value.picks.lost) void this.pumpEdits();
  }

  private editSigner(): { signer: EditSigner; kind: "session" | "owner" } | null {
    if (this.session && this.sessionPer) return { signer: sessionSigner(this.session), kind: "session" };
    if (this.ownerPer && this.wallet) {
      const w = this.wallet;
      const pk = new PublicKey(w.address);
      return {
        kind: "owner",
        signer: {
          publicKey: pk,
          sign: async (tx) => {
            const bytes = await w.signTransaction(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
            return Transaction.from(bytes);
          },
        },
      };
    }
    return null;
  }

  /**
   * Owner recovery after a refresh (session key lost): one authentication
   * signature for a PER read token, then show the last accepted revision.
   * Further edits, if the player chooses, are signed by the wallet one by one.
   */
  async ownerReadBack() {
    const s = this.state.value;
    const w = this.wallet;
    if (!w || !s.round) return;
    this.patch({ ownerRead: "pending" });
    try {
      if (!this.ownerPer) {
        const { token } = await perToken(this.dep.per, new PublicKey(w.address), (m) => w.signMessage(m));
        this.ownerPer = new PerClient(this.dep.per, new PublicKey(this.dep.programId), perConnection(this.dep.per, token));
      }
      const shot = await this.ownerPer.readShot(BigInt(s.round.round_id), new PublicKey(w.address));
      if (!shot) return this.patch({ ownerRead: "failed", error: "No private record found for this wallet in this round (not delegated yet, or already returned)." });
      const k = this.state.value.picks.k || shot.extras.length;
      const picks = this.state.value.picks.k === k ? this.state.value.picks : { ...initialPicks(k) };
      this.patch({ ownerRead: "ok", picks: picksReducer(picks, { type: "restore", rev: { revision: shot.revision, market: shot.market, extras: shot.extras } }), session: this.session ? "active" : "lost" });
    } catch (e) {
      this.patch({ ownerRead: "failed", error: isRejection(e) ? "The read-back signature was declined." : `Read-back failed: ${(e as Error).message}` });
    }
  }

  clearError() {
    this.patch({ error: null });
  }
}

function signatureOf(bytes: Uint8Array): string {
  const tx = VersionedTransaction.deserialize(bytes);
  const sig = tx.signatures[0];
  if (!sig) throw new Error("signed transaction has no signature");
  return bs58encode(sig);
}

// Small base58 encoder (avoids importing bs58 twice in this module's graph).
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) + BigInt(x);
  let s = "";
  while (n > 0n) {
    s = ALPHA[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = "1" + s;
  }
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function announceFor(p: PhaseOut): string {
  switch (p.phase) {
    case "offered": return "A seat is offered. Review the entry before it expires.";
    case "confirming": return "Join sent. Waiting for confirmation.";
    case "preparing": return "Seated. Preparing the round.";
    case "picking": return "Picking is open for 12 seconds.";
    case "locked": return "Choices are locked.";
    case "verifying": return "Verifying the closing prices.";
    case "mining": return "Market result final. Waiting for the official mining result.";
    case "settling": return "Settling payments.";
    case "results": return "Results are final.";
    case "cancelled": return "Round cancelled. Entries are refunded.";
    case "recovery": return "Recovery: a settlement step needs attention.";
    default: return "";
  }
}

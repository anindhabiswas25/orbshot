// Market stream client (ORB-LAB-001 §B): one data source for the lab
// observer page, the command-line observer and the later UI. Isomorphic:
// uses the global WebSocket and fetch (browsers, Node >= 22).
//
// Follows the arena's active round (GET /v2/arena), subscribes to
// `market:<round_id>` on GET /v2/stream, and on every (re)connect first
// takes the REST snapshot (GET /v2/rounds/:id/market → latest_tick), then
// live ticks. Ordering (MarketFeed): drops duplicates, older sequences and
// other rounds; an epoch change resets state. Read-only: no wallet, no
// token, no private topic.
import { MarketFeed, validateMarketTick, type FeedVerdict, type MarketTickV2 } from "./market.ts";

export interface TickEvent {
  tick: MarketTickV2;
  verdict: FeedVerdict;
  /** Wall-clock receipt (ms since epoch, fractional where the platform allows). */
  receivedMs: number;
  via: "stream" | "snapshot";
}

export interface ClientStatus {
  state: "connecting" | "open" | "closed";
  reconnects: number;
  roundId: string | null;
  lastError: string | null;
}

export interface MarketClientOptions {
  /** API base, e.g. http://127.0.0.1:8080 */
  api: string;
  /** Follow this round only; default: the arena's active round, switching as rounds change. */
  roundId?: string;
  onTick?: (e: TickEvent) => void;
  onStatus?: (s: ClientStatus) => void;
  /** Wall clock with sub-ms resolution where available. */
  now?: () => number;
  arenaPollMs?: number;
}

const wallNow = () => (typeof performance !== "undefined" && performance.timeOrigin ? performance.timeOrigin + performance.now() : Date.now());

export class MarketStreamClient {
  feed: MarketFeed;
  status: ClientStatus = { state: "connecting", reconnects: 0, roundId: null, lastError: null };
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private now: () => number;

  constructor(private o: MarketClientOptions) {
    this.feed = new MarketFeed(o.roundId ?? null);
    this.now = o.now ?? wallNow;
    this.status.roundId = o.roundId ?? null;
  }

  start() {
    this.stopped = false;
    if (!this.o.roundId) {
      void this.followArena();
      this.poll = setInterval(() => void this.followArena(), this.o.arenaPollMs ?? 1000);
    } else this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.poll) clearInterval(this.poll);
    this.ws?.close();
    this.ws = null;
  }

  /** Force a drop (fault injection in the lab): the client reconnects and resyncs. */
  drop() {
    this.ws?.close();
  }

  private emitStatus(patch: Partial<ClientStatus>) {
    this.status = { ...this.status, ...patch };
    this.o.onStatus?.(this.status);
  }

  private async followArena() {
    try {
      const r = await fetch(`${this.o.api}/v2/arena`, { cache: "no-store" } as RequestInit);
      if (!r.ok) return;
      const a = (await r.json()) as { data: { active_round: { round_id: string } | null; last_result_round_id: string | null } };
      const id = a.data.active_round?.round_id ?? null;
      if (id && id !== this.status.roundId) {
        this.emitStatus({ roundId: id });
        this.feed = new MarketFeed(id);
        this.reconnectNow();
      }
    } catch (e) {
      this.emitStatus({ lastError: String((e as Error).message ?? e) });
    }
  }

  private reconnectNow() {
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.connect();
  }

  private async snapshot(roundId: string) {
    try {
      const r = await fetch(`${this.o.api}/v2/rounds/${roundId}/market`, { cache: "no-store" } as RequestInit);
      if (!r.ok) return;
      const body = (await r.json()) as { data: { latest_tick: unknown } };
      const t = body.data.latest_tick;
      if (t && validateMarketTick(t) === null) this.accept(t as MarketTickV2, "snapshot", this.now());
    } catch {
      /* the stream will deliver */
    }
  }

  private accept(t: MarketTickV2, via: TickEvent["via"], receivedMs: number) {
    const verdict = this.feed.offer(t);
    this.o.onTick?.({ tick: t, verdict, receivedMs, via });
  }

  private connect() {
    const roundId = this.status.roundId;
    if (this.stopped || !roundId) return;
    const url = this.o.api.replace(/^http/, "ws") + "/v2/stream";
    this.emitStatus({ state: "connecting" });
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.emitStatus({ state: "open" });
      ws.send(JSON.stringify({ op: "subscribe", topic: `market:${roundId}` }));
      void this.snapshot(roundId);
    };
    ws.onmessage = (ev) => {
      const receivedMs = this.now();
      let m: unknown;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if ((m as { type?: string })?.type === "market.tick") this.accept(m as MarketTickV2, "stream", receivedMs);
    };
    ws.onerror = () => this.emitStatus({ lastError: "socket error" });
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.emitStatus({ state: "closed" });
      if (this.stopped) return;
      const wait = Math.min(5000, 200 * 2 ** Math.min(this.attempt++, 4));
      this.retry = setTimeout(() => {
        this.status.reconnects++;
        this.connect();
      }, wait);
    };
  }
}

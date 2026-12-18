// Pyth Pro price stream (ORB-ENG-002 §6.2): one shared WebSocket for every
// feed the gateway needs, on the settlement's own channel. Each update keeps
// its per-feed source timestamp; nothing is interpolated or filled in.
//
// The bearer key stays server-side (never in ticks, logs or URLs). On close
// or silence the client reconnects with jittered backoff and rotates through
// the configured endpoints. A missing key leaves the stream off: the orb then
// runs on the ER feeds, labeled INDICATIVE.
import WebSocket from "ws";
import { parsePythStreamUpdate, PYTH_STREAM_CHANNEL, type PythStreamFeed } from "@orbshot/sdk";

export interface PythStreamOptions {
  urls: string[];
  apiKey: string;
  /** No message for this long: reconnect. */
  silenceMs?: number;
  onFeeds: (feeds: PythStreamFeed[], receivedMs: number) => void;
  onEvent?: (e: Record<string, unknown>) => void;
  /** Stream properties (default: price, exponent, feedUpdateTimestamp). The V2 gateway adds confidence. */
  properties?: string[];
  /** Raw streamUpdated message, for parsers that keep more than PythStreamFeed. */
  onMessage?: (msg: unknown, receivedMs: number) => void;
}

export class PythStream {
  private ws: WebSocket | null = null;
  private feeds: number[] = [];
  private urlIndex = 0;
  private attempt = 0;
  private lastMessageMs = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private stopped = false;
  private subId = 0;
  connected = false;
  messages = 0;

  constructor(private o: PythStreamOptions) {}

  /** Subscribe to exactly these Lazer feed IDs (sorted, deduplicated). */
  setFeeds(ids: number[]) {
    const next = [...new Set(ids)].sort((a, b) => a - b);
    if (next.join(",") === this.feeds.join(",")) return;
    this.feeds = next;
    if (this.ws?.readyState === WebSocket.OPEN) this.subscribe();
    else if (!this.ws && next.length) this.connect();
  }

  get lastMessageAgeMs() {
    return this.lastMessageMs ? Date.now() - this.lastMessageMs : Infinity;
  }

  private subscribe() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (this.subId) ws.send(JSON.stringify({ type: "unsubscribe", subscriptionId: this.subId }));
    if (!this.feeds.length) {
      this.subId = 0;
      return;
    }
    this.subId++;
    ws.send(
      JSON.stringify({
        type: "subscribe",
        subscriptionId: this.subId,
        priceFeedIds: this.feeds,
        properties: this.o.properties ?? ["price", "exponent", "feedUpdateTimestamp"],
        formats: [],
        deliveryFormat: "json",
        channel: PYTH_STREAM_CHANNEL,
        jsonBinaryEncoding: "hex",
        parsed: true,
      }),
    );
  }

  private connect() {
    if (this.stopped || !this.feeds.length) return;
    const url = this.o.urls[this.urlIndex % this.o.urls.length]!;
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.o.apiKey}` }, handshakeTimeout: 10_000 });
    this.ws = ws;
    this.subId = 0;
    ws.on("open", () => {
      this.connected = true;
      this.attempt = 0;
      this.lastMessageMs = Date.now();
      this.o.onEvent?.({ step: "pyth_stream_open", url });
      this.subscribe();
    });
    ws.on("message", (raw) => {
      const receivedMs = Date.now();
      this.lastMessageMs = receivedMs;
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg?.type === "streamUpdated") {
        if (msg.subscriptionId !== this.subId) return; // superseded subscription
        this.messages++;
        this.o.onMessage?.(msg, receivedMs);
        const feeds = parsePythStreamUpdate(msg);
        if (feeds.length) this.o.onFeeds(feeds, receivedMs);
      } else if (msg?.type === "subscriptionError" || msg?.type === "error") {
        this.o.onEvent?.({ step: "pyth_stream_error", message: String(msg.error ?? msg.message ?? "").slice(0, 200) });
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      this.o.onEvent?.({ step: "pyth_stream_rejected", status: res.statusCode });
      ws.terminate();
    });
    ws.on("error", (e) => this.o.onEvent?.({ step: "pyth_stream_error", message: e.message.slice(0, 200) }));
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.ws = null;
      this.scheduleReconnect();
    });
    if (!this.watchdog)
      this.watchdog = setInterval(() => {
        const silent = this.o.silenceMs ?? 3_000;
        if (this.ws?.readyState === WebSocket.OPEN && this.feeds.length && Date.now() - this.lastMessageMs > silent) {
          this.o.onEvent?.({ step: "pyth_stream_silent", silent_ms: Date.now() - this.lastMessageMs });
          this.ws.terminate(); // close handler reconnects
        }
      }, 1_000);
  }

  private scheduleReconnect() {
    if (this.stopped || this.retry) return;
    this.urlIndex++;
    const wait = Math.min(15_000, 250 * 2 ** Math.min(this.attempt++, 6)) + Math.random() * 250;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, wait);
  }

  stop() {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retry) clearTimeout(this.retry);
    this.ws?.terminate();
    this.ws = null;
  }
}

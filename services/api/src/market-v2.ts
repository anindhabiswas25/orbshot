// V2 live market fan-out (ORB-LAB-001 §B): NOTIFY orb_market_v2 from the
// V2 gateway → every /v2/stream socket subscribed to `market:<round_id>`.
//
// Not durable: ticks never enter the outbox. Latest-only per socket: when a
// client is slow (buffered > MAX_BUFFERED) a newer tick replaces the unsent
// one, so the stream stays bounded and current. A late or reconnecting
// subscriber gets the latest tick at once (memory, else market_latest_v2),
// then live ticks. Ticks of another cluster or program are ignored, and the
// v1 channel (orb_market) and v1 topics are never touched.
import type pg from "pg";
import { validateMarketTick, type MarketTickV2 } from "@orbshot/sdk/v2";
import type { Db } from "./db.ts";

export const MAX_BUFFERED = 64 * 1024;
const FLUSH_MS = 25;

interface Sock {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
}

export class MarketHub {
  private listener: pg.PoolClient | null = null;
  private latest = new Map<string, { tick: MarketTickV2; json: string }>();
  private subs = new Map<string, Set<Sock>>();
  private pending = new Map<Sock, Map<string, string>>();
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { received: 0, rejected: 0, delivered: 0, coalesced: 0 };

  constructor(private db: Db, private key: { cluster: string; programId: string }) {}

  async start() {
    this.listener = await this.db.connect();
    this.listener.on("notification", (n) => {
      if (n.channel === "orb_market_v2" && n.payload) this.onTick(n.payload);
    });
    await this.listener.query("LISTEN orb_market_v2");
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.listener) {
      await this.listener.query("UNLISTEN orb_market_v2").catch(() => {});
      this.listener.release();
    }
  }

  onTick(payload: string) {
    this.stats.received++;
    let t: MarketTickV2;
    try {
      t = JSON.parse(payload);
    } catch {
      this.stats.rejected++;
      return;
    }
    if (validateMarketTick(t) !== null || t.cluster !== this.key.cluster || t.program_id !== this.key.programId) {
      this.stats.rejected++;
      return;
    }
    const prev = this.latest.get(t.round_id)?.tick;
    if (prev && prev.epoch === t.epoch && BigInt(prev.sequence) >= BigInt(t.sequence)) return; // reordered NOTIFY
    this.latest.set(t.round_id, { tick: t, json: payload });
    if (this.latest.size > 32) this.latest.delete(this.latest.keys().next().value!);
    for (const s of this.subs.get(t.round_id) ?? []) this.deliver(s, t.round_id, payload);
  }

  private deliver(s: Sock, roundId: string, json: string) {
    if (s.readyState !== 1) return;
    if (s.bufferedAmount > MAX_BUFFERED) {
      const p = this.pending.get(s) ?? new Map<string, string>();
      if (p.has(roundId)) this.stats.coalesced++;
      p.set(roundId, json);
      this.pending.set(s, p);
      return;
    }
    s.send(json);
    this.stats.delivered++;
  }

  private flush() {
    for (const [s, p] of this.pending) {
      if (s.readyState !== 1) {
        this.pending.delete(s);
        continue;
      }
      if (s.bufferedAmount > MAX_BUFFERED) continue;
      for (const [, json] of p) (s.send(json), this.stats.delivered++);
      this.pending.delete(s);
    }
  }

  /** Latest tick for a round: memory, else the persisted snapshot. */
  async snapshot(roundId: string): Promise<MarketTickV2 | null> {
    const m = this.latest.get(roundId);
    if (m) return m.tick;
    const r = await this.db.query(`select tick from market_latest_v2 where cluster=$1 and program_id=$2 and round_id=$3`, [this.key.cluster, this.key.programId, roundId]);
    const t = r.rows[0]?.tick as MarketTickV2 | undefined;
    return t && validateMarketTick(t) === null ? t : null;
  }

  async subscribe(s: Sock, roundId: string) {
    let set = this.subs.get(roundId);
    if (!set) this.subs.set(roundId, (set = new Set()));
    set.add(s);
    const snap = await this.snapshot(roundId);
    if (snap) this.deliver(s, roundId, JSON.stringify(snap));
  }

  unsubscribeAll(s: Sock) {
    for (const [id, set] of this.subs) {
      set.delete(s);
      if (!set.size) this.subs.delete(id);
    }
    this.pending.delete(s);
  }

  subscriberCount() {
    let n = 0;
    for (const set of this.subs.values()) n += set.size;
    return n;
  }
}

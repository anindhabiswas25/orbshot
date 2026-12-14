// Output side: latest tick per round in market_latest (REST, resync) and
// NOTIFY orb_market {round_id, tick} for the API's WebSocket fan-out. Ticks
// carry no shot data. A stream stale for > 2 s mid-round raises an alert.
import { randomUUID } from "node:crypto";
import type { MarketQuality } from "@orbshot/sdk";
import type { Db } from "./db.ts";
import type { MarketTick, OrbPhase } from "./orb.ts";

export const STALE_ALERT_MS = 2_000;

export class Publisher {
  readonly epoch = randomUUID().slice(0, 8);
  private seq = new Map<string, bigint>();
  private unhealthySince = new Map<string, number>();
  private alerted = new Set<string>();

  constructor(private db: Db) {}

  async publish(roundPubkey: string, roundId: string, tick: MarketTick) {
    const seq = (this.seq.get(roundPubkey) ?? 0n) + 1n;
    this.seq.set(roundPubkey, seq);
    await this.db.query(
      `insert into market_latest (round_pubkey, epoch, seq, tick, updated_at) values ($1, $2, $3, $4, now())
       on conflict (round_pubkey) do update set epoch = excluded.epoch, seq = excluded.seq, tick = excluded.tick, updated_at = now()`,
      [roundPubkey, this.epoch, seq.toString(), JSON.stringify(tick)],
    );
    await this.db.query("select pg_notify('orb_market', $1)", [JSON.stringify({ round_id: roundId, tick })]);
    return seq;
  }

  /** Raises market_stale after STALE_ALERT_MS of STALE/UNAVAILABLE during a round; resolves it on recovery. */
  async health(roundPubkey: string, s: { quality: MarketQuality; phase: OrbPhase }, nowMs: number) {
    const live = s.phase === "active" || s.phase === "locked";
    const bad = live && (s.quality === "STALE" || s.quality === "UNAVAILABLE");
    if (!bad) {
      this.unhealthySince.delete(roundPubkey);
      if (this.alerted.delete(roundPubkey))
        await this.db.query("update alerts set resolved_at = now() where kind = 'market_stale' and round_pubkey = $1 and resolved_at is null", [roundPubkey]);
      return;
    }
    const since = this.unhealthySince.get(roundPubkey) ?? nowMs;
    this.unhealthySince.set(roundPubkey, since);
    if (nowMs - since >= STALE_ALERT_MS && !this.alerted.has(roundPubkey)) {
      this.alerted.add(roundPubkey);
      await this.db.query(
        `insert into alerts (kind, severity, round_pubkey, message, data) values ('market_stale', 'warning', $1, $2, $3)
         on conflict do nothing`,
        [roundPubkey, `live market ${s.quality} for over ${STALE_ALERT_MS} ms`, JSON.stringify({ quality: s.quality, phase: s.phase })],
      );
    }
  }
}

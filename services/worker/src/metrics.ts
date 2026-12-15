// Prometheus metrics (PRD §14.4). In-process counters for what only this
// process sees (sends, failures, evidence latency, PER clock skew); the rest
// is computed at scrape time from Postgres and the chain, so every worker
// replica (and a restart) reports the same values. Never labels by wallet,
// session or cells: round IDs and action names only.
import { createServer, type Server } from "node:http";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { Chain } from "./chain.ts";
import type { Db } from "./db.ts";
import { redact } from "./redact.ts";

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "orbshot_worker_" });
const registers = [registry];

export const txSent = new Counter({ name: "orbshot_tx_sent_total", help: "Transactions sent", labelNames: ["action", "layer"], registers });
export const rebroadcasts = new Counter({
  name: "orbshot_tx_rebroadcasts_total",
  help: "Pending transactions re-sent verbatim (same signature) inside their blockhash window",
  labelNames: ["action", "layer"],
  registers,
});
export const actionFailures = new Counter({
  name: "orbshot_action_failures_total",
  help: "Keeper actions that failed (retried with backoff)",
  labelNames: ["action"],
  registers,
});
export const evidenceFetch = new Histogram({
  name: "orbshot_evidence_fetch_seconds",
  help: "Signed Pyth snapshot fetch latency",
  labelNames: ["status"],
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers,
});
export const perClockSkew = new Gauge({
  name: "orbshot_per_clock_skew_seconds",
  help: "PER clock minus base clock (unset when the TEE is unreachable)",
  registers,
});
export const vaultDiscrepancy = new Gauge({
  name: "orbshot_vault_discrepancy_lamports",
  help: "Vault actual minus expected lamports, per round with an open vault (0 = reconciled)",
  labelNames: ["round_id"],
  registers,
});

/** Gauges computed at scrape time from the DB and chain. */
export function registerStateMetrics(db: Db, chain: Chain) {
  const q = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;

  new Gauge({
    name: "orbshot_rounds",
    help: "Rounds by phase and cancel reason",
    labelNames: ["phase", "cancel_reason"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q("select phase, coalesce(cancel_reason::text, '') reason, count(*)::int n from rounds group by 1, 2"))
        this.set({ phase: r.phase, cancel_reason: r.reason }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_rounds_overdue",
    help: "Non-terminal rounds more than 60 s past their current deadline",
    registers,
    async collect() {
      const now = Math.floor(Date.now() / 1000) - 60;
      const [r] = await q(
        `select count(*)::int n from rounds where
           (phase = 'open' and lobby_deadline < $1) or
           (phase = 'preparing' and prep_deadline < $1) or
           (phase in ('scheduled','settling') and (case when ready then settle_deadline else t0 end) < $1)`,
        [now],
      );
      this.set(r.n);
    },
  });
  new Gauge({
    name: "orbshot_pending_liability_lamports",
    help: "Unclaimed entitlements of terminal rounds with an open vault",
    registers,
    async collect() {
      const [r] = await q(
        `select coalesce(sum(refund_liability + prize_liability - claimed), 0)::text v from rounds
         where phase in ('finalized','cancelled') and not vault_closed`,
      );
      this.set(Number(r.v));
    },
  });
  new Gauge({
    name: "orbshot_jobs",
    help: "Keeper jobs by state",
    labelNames: ["state"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q("select state, count(*)::int n from jobs where state in ('pending','running','sent') group by 1"))
        this.set({ state: r.state }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_open_alerts",
    help: "Unresolved alerts by kind and severity",
    labelNames: ["kind", "severity"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q("select kind, severity, count(*)::int n from alerts where resolved_at is null group by 1, 2"))
        this.set({ kind: r.kind, severity: r.severity }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_tx_confirm_seconds",
    help: "Mean send-to-confirmed time over the last 15 minutes, by action",
    labelNames: ["action"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q(
        `select action, avg(extract(epoch from updated_at - created_at))::float s from tx_attempts
         where status = 'confirmed' and updated_at > now() - interval '15 minutes' group by 1`,
      ))
        this.set({ action: r.action }, r.s);
    },
  });
  // Latencies of the most recent terminal round, from indexed block times.
  new Gauge({
    name: "orbshot_last_round_seconds",
    help: "Most recent terminal round: vrf = pair callback after request, ready = ready after schedule, terminal = outcome after t_end",
    labelNames: ["stage"],
    registers,
    async collect() {
      this.reset();
      const [last] = await q(
        `select round_id::text id, t_end from rounds where phase in ('finalized','cancelled') order by round_id desc limit 1`,
      );
      if (!last) return;
      const at = async (type: string) =>
        (await q("select min(block_time)::bigint t from chain_events where type = $1 and data->>'roundId' = $2", [type, last.id]))[0]
          ?.t as string | null;
      const [req, sel, sch, rdy, fin, can] = await Promise.all(
        ["pairRequested", "pairSelected", "roundScheduled", "roundReady", "roundFinalized", "roundCancelled"].map(at),
      );
      if (req && sel) this.set({ stage: "vrf" }, Number(sel) - Number(req));
      if (sch && rdy) this.set({ stage: "ready" }, Number(rdy) - Number(sch));
      const end = fin ?? can;
      if (end && last.t_end) this.set({ stage: "terminal" }, Number(end) - Number(last.t_end));
    },
  });

  // Chain reads are cached so a fast scraper cannot hammer the RPC.
  let cached: { at: number; keeper: number; sponsor: number } | null = null;
  const chainState = async () => {
    if (cached && Date.now() - cached.at < 15_000) return cached;
    const [keeper, sponsor] = await Promise.all([
      chain.conn.getBalance(chain.cfg.keeper.publicKey, "confirmed"),
      chain.conn.getBalance(chain.cfg.sponsor.publicKey, "confirmed"),
    ]);
    return (cached = { at: Date.now(), keeper, sponsor });
  };
  new Gauge({
    name: "orbshot_index_staleness_seconds",
    help: "Seconds since the indexer last completed a backfill pass (it heartbeats even when idle)",
    registers,
    async collect() {
      const [c] = await q("select extract(epoch from now() - max(updated_at))::float s from index_cursors");
      if (c?.s != null) this.set(c.s);
    },
  });
  new Gauge({
    name: "orbshot_balance_lamports",
    help: "Operational key balances",
    labelNames: ["key"],
    registers,
    async collect() {
      const s = await chainState();
      this.set({ key: "keeper" }, s.keeper);
      this.set({ key: "sponsor" }, s.sponsor);
    },
  });
}

/** GET /metrics on 127.0.0.1 by default; not a public endpoint. */
export function serveMetrics(port: number, host = "127.0.0.1"): Server {
  const server = createServer(async (req, res) => {
    if (req.url !== "/metrics") {
      res.statusCode = 404;
      return res.end();
    }
    try {
      res.setHeader("content-type", registry.contentType);
      res.end(await registry.metrics());
    } catch (e) {
      res.statusCode = 500;
      res.end(redact(String((e as Error).message)));
    }
  });
  // A second worker on the same host (e.g. the duplicate-job test) keeps running without metrics.
  server.on("error", (e) => console.error(JSON.stringify({ step: "metrics_unavailable", port, error: (e as Error).message })));
  return server.listen(port, host);
}

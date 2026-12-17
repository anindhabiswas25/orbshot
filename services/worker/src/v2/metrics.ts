// Prometheus metrics for the orbshot-core worker (ORB-ENG-004 monitoring).
// Same registry and HTTP exporter as v1 (`../metrics.ts`). State gauges are
// computed at scrape time from the v2 tables, so every replica and every
// restart reports the same values; only the scheduler tick counter is
// in-process. Labels are steps, kinds and phases only, never wallets.
import { Counter, Gauge } from "prom-client";
import type { Db } from "../db.ts";
import { registry } from "../metrics.ts";

const registers = [registry];

export const ticks = new Counter({
  name: "orbshot_v2_scheduler_ticks_total",
  help: "Scheduler ticks by outcome (not_leader, fenced, waiting, signing, progress, results, error)",
  labelNames: ["outcome"],
  registers,
});

export const projectionFailures = new Counter({
  name: "orbshot_v2_projection_failures_total",
  help: "Settlement component projections that failed (database or RPC); the next pass rebuilds them from chain",
  registers,
});

export interface V2Key {
  cluster: string;
  programId: string;
}

/** Scrape-time gauges for one deployment (cluster + program id). */
export function registerV2Metrics(db: Db, key: V2Key) {
  const q = async (sql: string) => (await db.query(sql, [key.cluster, key.programId])).rows;

  new Gauge({
    name: "orbshot_v2_arena_phase",
    help: "1 for the arena's current phase (waiting … paused); blocking reason in the label when set",
    labelNames: ["phase", "blocking_reason"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q(`select phase, coalesce(blocking_reason, '') reason from arena_state where cluster = $1 and program_id = $2`))
        this.set({ phase: r.phase, blocking_reason: r.reason }, 1);
    },
  });
  new Gauge({
    name: "orbshot_v2_leader_lease_remaining_seconds",
    help: "Seconds left on the arena leader lease (negative = expired, no leader renewing)",
    registers,
    async collect() {
      const [r] = await q(`select extract(epoch from (lease_until - now()))::float8 s from arena_state where cluster = $1 and program_id = $2`);
      if (r && r.s !== null) this.set(r.s);
    },
  });
  new Gauge({
    name: "orbshot_v2_leader_epoch",
    help: "Fencing epoch of the arena lease (increments on every takeover)",
    registers,
    async collect() {
      const [r] = await q(`select epoch::float8 e from arena_state where cluster = $1 and program_id = $2`);
      if (r) this.set(r.e);
    },
  });
  new Gauge({
    name: "orbshot_v2_recovery_outstanding",
    help: "Outstanding keeper actions by planner step",
    labelNames: ["step"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q(`select step, count(*)::int n from recovery_status where cluster = $1 and program_id = $2 and outstanding group by 1`))
        this.set({ step: r.step }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_v2_recovery_max_attempts",
    help: "Highest attempt count among outstanding actions, by step (stuck-action signal)",
    labelNames: ["step"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q(`select step, max(attempts)::int n from recovery_status where cluster = $1 and program_id = $2 and outstanding group by 1`))
        this.set({ step: r.step }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_v2_unresolved_settlement_components",
    help: "Player liabilities not yet resolved, by component (market, mining_release, mining_sol, ore, rent)",
    labelNames: ["component"],
    registers,
    async collect() {
      this.reset();
      for (const r of await q(`select component, count(*)::int n from settlement_components where cluster = $1 and program_id = $2 and not resolved group by 1`))
        this.set({ component: r.component }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_v2_proof_refs_unreplicated",
    help: "Archived proofs not yet confirmed replicated off-host",
    registers,
    async collect() {
      const [r] = await q(`select count(*)::int n from proof_refs where cluster = $1 and program_id = $2 and not replicated`);
      this.set(r.n);
    },
  });
  new Gauge({
    name: "orbshot_v2_open_alerts",
    help: "Unresolved alerts by kind and severity (shared alerts table)",
    labelNames: ["kind", "severity"],
    registers,
    async collect() {
      this.reset();
      for (const r of (await db.query(`select kind, severity, count(*)::int n from alerts where resolved_at is null group by 1, 2`)).rows)
        this.set({ kind: r.kind, severity: r.severity }, r.n);
    },
  });
  new Gauge({
    name: "orbshot_v2_last_event_age_seconds",
    help: "Seconds since the newest outbox event (stream liveness)",
    registers,
    async collect() {
      const [r] = (await db.query(`select extract(epoch from (now() - max(created_at)))::float8 s from outbox`)).rows;
      if (r && r.s !== null) this.set(r.s);
    },
  });
}

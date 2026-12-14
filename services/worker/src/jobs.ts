// Durable job bookkeeping keyed by (round, action, seat_key). Jobs dedupe
// and lease work across processes; they never decide what is true: the
// planner (chain state) opens and closes them.
import type { Db } from "./db.ts";
import { json } from "./db.ts";
import { seatKey, type Action } from "./plan.ts";
import { redact } from "./redact.ts";

export interface Job {
  id: string;
  round_pubkey: string;
  action: string;
  seat_key: string;
  payload: Action;
  state: "pending" | "running" | "sent" | "done" | "cancelled";
  attempts: number;
  tx_sig: string | null;
  lease_owner: string | null;
}

/**
 * Reconciles the job table for one round with the planner's output:
 * planned actions are opened (or reopened), unplanned open jobs are closed
 * as done, because the chain shows the effect or it is no longer needed.
 */
export async function syncJobs(db: Db, round: string, actions: Action[]) {
  const keys = actions.map((a) => [a.kind, seatKey(a)]);
  for (const a of actions) {
    await db.query(
      `insert into jobs (round_pubkey, action, seat_key, payload, state)
       values ($1,$2,$3,$4,'pending')
       on conflict (round_pubkey, action, seat_key) do update set
         payload    = excluded.payload,
         state      = case when jobs.state in ('done','cancelled') then 'pending' else jobs.state end,
         attempts   = case when jobs.state in ('done','cancelled') then 0 else jobs.attempts end,
         run_after  = case when jobs.state in ('done','cancelled') then now() else jobs.run_after end,
         tx_sig     = case when jobs.state in ('done','cancelled') then null else jobs.tx_sig end,
         updated_at = now()`,
      [round, a.kind, seatKey(a), json(a)],
    );
  }
  await db.query(
    `update jobs set state = 'done', lease_until = null, lease_owner = null, updated_at = now()
     where round_pubkey = $1 and state in ('pending','running','sent')
       and not ((action, seat_key) in (select * from unnest($2::text[], $3::text[])))`,
    [round, keys.map((k) => k[0]), keys.map((k) => k[1])],
  );
}

/** Leases up to `limit` due jobs for `owner` (FOR UPDATE SKIP LOCKED). */
export async function lease(db: Db, owner: string, limit: number, round?: string, leaseMs = 30_000): Promise<Job[]> {
  const r = await db.query(
    `update jobs set state = 'running', lease_owner = $1, lease_until = now() + ($2 || ' milliseconds')::interval,
            attempts = attempts + 1, updated_at = now()
     where id in (
       select id from jobs
       where run_after <= now()
         and ($4::text is null or round_pubkey = $4)
         and (state in ('pending','sent') or (state = 'running' and lease_until < now()))
       order by run_after
       for update skip locked
       limit $3)
     returning id, round_pubkey, action, seat_key, payload, state, attempts, tx_sig, lease_owner`,
    [owner, String(leaseMs), limit, round ?? null],
  );
  return r.rows as Job[];
}

/** Releases a lease we still hold (a concurrent sync may have closed it). */
export async function release(
  db: Db,
  job: Job,
  owner: string,
  next: { state: "pending" | "sent" | "done"; delayMs?: number; error?: string | null },
) {
  await db.query(
    `update jobs set state = $3, lease_owner = null, lease_until = null,
            run_after = now() + ($4 || ' milliseconds')::interval,
            last_error = coalesce($5, last_error), updated_at = now()
     where id = $1 and lease_owner = $2 and state = 'running'`,
    [job.id, owner, next.state, String(next.delayMs ?? 0), next.error == null ? null : redact(next.error)],
  );
}

/** Exponential backoff with jitter, capped. */
export const backoff = (attempts: number, capMs = 15_000) =>
  Math.min(capMs, 500 * 2 ** Math.min(attempts, 6)) * (0.75 + Math.random() * 0.5);

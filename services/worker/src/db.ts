// Postgres access and migrations. u64 values travel as decimal strings
// (numeric) and become BigInt in code; never JS numbers.
import pg from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { redact } from "./redact.ts";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

// numeric -> string (default), int8 -> string: keep both exact.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);

export function connect(url = process.env.DATABASE_URL): Db {
  if (!url) throw new Error("DATABASE_URL is required");
  return new pg.Pool({ connectionString: url, max: 8 });
}

const migrationsDir = new URL("../../../migrations/", import.meta.url);

/** Applies pending migrations in name order, each in its own transaction. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query(
    "create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())",
  );
  const applied = new Set((await db.query("select version from schema_migrations")).rows.map((r) => r.version));
  const done: string[] = [];
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    if (applied.has(file)) continue;
    await inTx(db, async (c) => {
      await c.query(readFileSync(new URL(file, migrationsDir), "utf8"));
      await c.query("insert into schema_migrations (version) values ($1)", [file]);
    });
    done.push(file);
  }
  return done;
}

export async function inTx<T>(db: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** JSON with BigInt as decimal strings. */
export const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export async function alert(
  db: Db,
  kind: string,
  severity: "info" | "warning" | "critical",
  message: string,
  round: string | null = null,
  data: unknown = {},
) {
  const r = await db.query(
    `insert into alerts (kind, severity, round_pubkey, message, data) values ($1,$2,$3,$4,$5)
     on conflict do nothing returning id`,
    [kind, severity, round, redact(message), redact(json(data))],
  );
  if (r.rowCount) console.error(redact(JSON.stringify({ alert: kind, severity, round, message })));
}

export async function resolveAlert(db: Db, kind: string, round: string | null = null) {
  await db.query("update alerts set resolved_at = now() where kind = $1 and coalesce(round_pubkey,'') = $2 and resolved_at is null", [
    kind,
    round ?? "",
  ]);
}

/** Soft pause of new rounds (worker-side; on-chain pause is admin-only). */
/** The worker is done with these rounds: resolve their round-scoped alerts
 *  and retire jobs left open by a worker that stopped before re-planning. */
export async function finishRounds(db: Db, rounds: string[]) {
  if (!rounds.length) return;
  // Operational kinds only. Accounting alerts (vault_missing, vault_shortfall,
  // liability_mismatch, vault_surplus) stay open until a human resolves them:
  // a round being "done" is exactly when a missing vault would go unnoticed.
  await db.query(
    `update alerts set resolved_at = now()
     where round_pubkey = any($1) and resolved_at is null
       and (kind like 'stuck\\_%' or kind in ('round_past_deadline', 'market_stale'))`,
    [rounds],
  );
  await db.query(
    `update jobs set state = 'done', lease_owner = null, lease_until = null, updated_at = now()
     where round_pubkey = any($1) and state in ('pending','running','sent')`,
    [rounds],
  );
}

export async function setPause(db: Db, reason: string | null) {
  await db.query(
    `insert into system_state (key, value) values ('pause_new_rounds', $1)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [json({ paused: reason !== null, reason: reason === null ? null : redact(reason) })],
  );
}

export async function isPaused(db: Db): Promise<string | null> {
  const r = await db.query("select value from system_state where key = 'pause_new_rounds'");
  const v = r.rows[0]?.value as { paused?: boolean; reason?: string } | undefined;
  return v?.paused ? (v.reason ?? "paused") : null;
}

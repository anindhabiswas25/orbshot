// Test database: a separate `<db>_test` database on the same server, migrated
// and truncated per suite. Skips cleanly when DATABASE_URL is absent.
import pg from "pg";
import { connect, migrate, type Db } from "../src/db.ts";

export const hasDb = !!process.env.DATABASE_URL;

export async function testDb(): Promise<Db> {
  const base = new URL(process.env.DATABASE_URL!);
  const name = `${base.pathname.slice(1)}_test`;
  const admin = new pg.Client({ connectionString: base.toString() });
  await admin.connect();
  const exists = await admin.query("select 1 from pg_database where datname = $1", [name]);
  if (!exists.rowCount) await admin.query(`create database "${name}"`);
  await admin.end();
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  const db = connect(url.toString());
  await migrate(db);
  const tables = (
    await db.query("select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'")
  ).rows.map((r) => `"${r.tablename}"`);
  await db.query(`truncate ${tables.join(", ")} restart identity cascade`);
  return db;
}

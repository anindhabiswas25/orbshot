// Postgres pool: the gateway writes market_latest and alerts, and NOTIFYs.
import pg from "pg";

export type Db = pg.Pool;
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);

export function connect(url = process.env.DATABASE_URL): Db {
  if (!url) throw new Error("DATABASE_URL is required");
  return new pg.Pool({ connectionString: url, max: 4 });
}

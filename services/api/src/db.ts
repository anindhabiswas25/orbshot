// Postgres pool. The API only reads the projection the worker writes, plus
// its own auth tables. INT8 stays a string so u64 never passes through a JS number.
import pg from "pg";

export type Db = pg.Pool;
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);
// numeric[] would otherwise parse as floats (prices, confidences); keep the text.
pg.types.setTypeParser(1231 as any, pg.types.getTypeParser(1009 as any));

export function connect(url = process.env.DATABASE_URL): Db {
  if (!url) throw new Error("DATABASE_URL is required");
  return new pg.Pool({ connectionString: url, max: 10 });
}

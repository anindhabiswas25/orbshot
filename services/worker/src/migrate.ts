import { connect, migrate } from "./db.ts";

const db = connect();
try {
  const done = await migrate(db);
  console.log(done.length ? `applied: ${done.join(", ")}` : "up to date");
} finally {
  await db.end();
}

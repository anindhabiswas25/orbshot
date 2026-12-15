// Operator control (ORB-ENG-002 §11): pause or resume *new* rounds only.
// Existing rounds keep running under their committed rules; claims, refunds
// and cancellations are never blocked (they do not consult this flag, and the
// program lets anyone send them). For an on-chain pause, the admin key calls
// set_pause, which likewise blocks only new rounds and joins.
//
//   tsx src/pause.ts pause "<reason>" | resume | status
import { connect, isPaused, setPause } from "./db.ts";

const [cmd, ...rest] = process.argv.slice(2);
const db = connect();
try {
  if (cmd === "pause") {
    const reason = rest.join(" ").trim();
    if (!reason) throw new Error('usage: pause "<reason>"');
    await setPause(db, `operator: ${reason}`);
  } else if (cmd === "resume") await setPause(db, null);
  else if (cmd !== "status") throw new Error("usage: pause <reason> | resume | status");
  const p = await isPaused(db);
  console.log(JSON.stringify({ new_rounds_paused: p !== null, reason: p }));
} finally {
  await db.end();
}

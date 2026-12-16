// orbshot2: RPC-only recovery CLI for orbshot-core (ORB-ENG-004 §8).
// Needs no API, database or worker.
//
//   orbshot2 discover [--window N]
//   orbshot2 inspect <round>
//   orbshot2 verify-proof <round>
//   orbshot2 verify-archive <dir> [--round <round pda>]
//   orbshot2 <command> <round> --keypair PAYER [--wallet W] [--dry-run]
//     command: finish-round | cancel-timeout | register-reveal | score | finalize | claim
//              | release | checkpoint | settle-sol | claim-ore | close-eligible
//
// Recovery commands accept --archive <dir> (resubmit archived Pyth proofs) and
// --tee <url> (seal private records on the MagicBlock PER with the payer's token),
// so finish-round can complete any round from RPC alone.
// Env: SOLANA_RPC_URL, ORBSHOT_V2_PROGRAM_ID. --json for machine output.
// Recipients are always the wallets recorded on chain; the payer only pays fees.
import { parseArgs } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { CORE_PROGRAM_ID, CoreReader, type Submit } from "@orbshot/sdk/v2";
import { loadKeypair } from "./lib.ts";
import { archiveOracle, teeSubmit, verifyArchive } from "./archive.ts";
import { directSubmit, inspect, RECOVERY_COMMANDS, revealOrderFromHistory, runRecovery, verifyProof } from "./recover.ts";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    keypair: { type: "string", short: "k" },
    wallet: { type: "string" },
    archive: { type: "string" },
    tee: { type: "string", default: process.env.MAGIC_TEE_RPC_URL },
    round: { type: "string", multiple: true },
    window: { type: "string", default: "20" },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    rpc: { type: "string", default: process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com" },
    program: { type: "string", default: process.env.ORBSHOT_V2_PROGRAM_ID ?? CORE_PROGRAM_ID.toBase58() },
    help: { type: "boolean", short: "h", default: false },
  },
});
const [cmd, arg] = positionals;
const out = (v: unknown) => console.log(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof PublicKey ? x.toBase58() : x), o.json ? 0 : 2));
const fail = (m: string): never => {
  console.error(m);
  process.exit(2);
};

if (!cmd || o.help) {
  console.log("orbshot2 discover | inspect <round> | verify-proof <round> | verify-archive <dir> | <" + Object.keys(RECOVERY_COMMANDS).join("|") + "> <round> --keypair PAYER");
  process.exit(0);
}
const conn = new Connection(o.rpc!, "confirmed");
const reader = new CoreReader(conn, new PublicKey(o.program!));
const roundId = () => (arg && /^\d+$/.test(arg) ? BigInt(arg) : fail("round id (u64) required"));

if (cmd === "discover") {
  out(await reader.discover(BigInt(o.window!)));
} else if (cmd === "inspect") {
  const s = await reader.snapshot(roundId());
  out(s ? inspect(s) : { round_id: arg, status: "CLOSED" });
} else if (cmd === "verify-proof") {
  const s = await reader.snapshot(roundId());
  if (!s) fail("round account closed; verify from the archived proof bundle");
  const order = await revealOrderFromHistory(conn, s!.roundKey, reader.programId).catch(() => undefined);
  const v = verifyProof(s!, order);
  out(v);
  process.exit(v.ok ? 0 : 1);
} else if (cmd === "verify-archive") {
  if (!arg) fail("archive directory required");
  const v = await verifyArchive(arg!, conn, { programId: reader.programId, rounds: o.round });
  out(v);
  process.exit(v.ok ? 0 : 1);
} else if (cmd in RECOVERY_COMMANDS) {
  if (!o.keypair) fail("--keypair <payer> is required");
  const payer = loadKeypair(o.keypair!);
  const dry: Submit = async (ixs, key, a) => {
    console.error(`[dry-run] ${a.kind} seat=${a.seat ?? "-"} key=${key} ixs=${ixs.length}`);
    return { signature: null, status: "skipped" };
  };
  const reports = await runRecovery(reader, roundId(), cmd, o["dry-run"] ? dry : directSubmit(conn, payer), {
    cluster: await conn.getGenesisHash(), payer: payer.publicKey, wallet: o.wallet ? new PublicKey(o.wallet) : undefined,
    routes: {
      oracle: o.archive ? archiveOracle(o.archive, conn, { programId: reader.programId }) : undefined,
      per: o.tee && !o["dry-run"] ? await teeSubmit(o.tee, payer) : undefined,
    },
  });
  out(reports.map((r) => ({ status: r.status, done: r.done, sent: r.results.map((x) => ({ action: x.action.kind, seat: x.action.seat, ...x.result })), external: r.external.map((a) => a.kind) })));
} else {
  fail(`unknown command ${cmd}`);
}

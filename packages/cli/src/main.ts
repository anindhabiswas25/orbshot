// orbshot: headless client on @orbshot/sdk (PRD §12.4). Plays a full round
// without a frontend: join, private shots straight to the TEE, live stream,
// proof verification and claims.
//
//   orbshot config | status [round] | history --keypair K
//   orbshot join --keypair K [round]
//   orbshot shoot --keypair K --cells 31,40 [round] [--wait]   (--cells "" clears;
//                repeat --cells to send successive replacements in order)
//   orbshot my-shot --keypair K [round]
//   orbshot watch [round] [--until-terminal]
//   orbshot result <round> | verify <round>
//   orbshot claim --keypair K [--payer P] <round>
//   orbshot cancel-timeout --keypair P <round>
//
// round: base58 address, numeric id, or "current" (default). --json prints
// machine-readable output. Env: ORBSHOT_API_URL, SOLANA_RPC_URL.
//
// Shot cells are built, signed and sent here and go only to the authenticated
// TEE endpoint; the API never sees them. Server-built templates are checked
// with inspectTemplate before signing.
import { parseArgs } from "node:util";
import { PublicKey, type Keypair } from "@solana/web3.js";
import nacl from "tweetnacl";
import WebSocket from "ws";
import { CELLS, verifyResult } from "@orbshot/sdk";
import {
  buildReplaceShots, getMyShot, inspectTemplate, perConnection, sendShotAndAck, ShotNotAccepted, signTemplate, type TransactionTemplate,
} from "@orbshot/sdk/client";
import { Api, CliError, environment, loadKeypair, programError, resolveRound, sendBase, sleep, sol, type Env } from "./lib.ts";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    keypair: { type: "string", short: "k" },
    payer: { type: "string" },
    cells: { type: "string", multiple: true },
    wait: { type: "boolean", default: false },
    timeout: { type: "string", default: "600" },
    force: { type: "boolean", default: false },
    "no-attest": { type: "boolean", default: false },
    "until-terminal": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    api: { type: "string", default: process.env.ORBSHOT_API_URL ?? "http://127.0.0.1:8080" },
    rpc: { type: "string", default: process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const [cmd, arg] = positionals;

const print = (human: string, data: unknown) => console.log(o.json ? JSON.stringify(data) : human);
const key = (): Keypair => {
  if (!o.keypair) throw new CliError("Usage", "--keypair <file> is required");
  return loadKeypair(o.keypair);
};
const env = () => environment(o.api!, o.rpc!);
const deadline = () => Date.now() + Number(o.timeout) * 1000;

/** Signs an inspected template with `signers` and sends it to base. */
async function signAndSend(e: Env, t: TransactionTemplate, signers: Keypair[]) {
  return sendBase(e.base, signTemplate(t, signers), Number(t.last_valid_block_height));
}

// ------------------------------------------------------------ commands

async function status(api: Api, ref?: string) {
  const r = (await api.call("GET", `/v1/rounds/${await resolveRound(api, ref)}`)).data;
  const pair = r.asset_x ? `${r.asset_x.symbol} x ${r.asset_y.symbol}` : "pair pending";
  print(`round ${r.round_id} ${r.status} ${r.participant_count}/${r.max_players} players, ${pair}, pool ${sol(r.gross_lamports)}`, r);
  return r;
}

async function join(e: Env, k: Keypair, ref?: string) {
  const round = await resolveRound(e.api, ref);
  const r = (await e.api.call("GET", `/v1/rounds/${round}`)).data;
  if (r.rules_hash !== e.cfg.rules_hash) throw new CliError("RulesMismatch", "round rules differ from the active rules in /v1/config");
  const token = await e.api.login(k);
  try {
    const t = (await e.api.call("POST", "/v1/tx/join", { round, expected_rules_hash: e.cfg.rules_hash }, token)).data as TransactionTemplate;
    const i = inspectTemplate(t, { feePayer: k.publicKey, instruction: "join_round", round: new PublicKey(round), wallet: k.publicKey, rulesHashHex: e.cfg.rules_hash });
    const amount = String((i.args as any).entry_lamports);
    if (amount !== r.entry_lamports) throw new CliError("WrongEntryAmount", `template deposits ${amount}, round entry is ${r.entry_lamports}`);
    const sig = await signAndSend(e, t, [k]);
    print(`joined round ${r.round_id} with ${sol(amount)}: ${sig}`, { round, round_id: r.round_id, wallet: k.publicKey.toBase58(), signature: sig, lamports: amount });
  } finally {
    await e.api.logout(token);
  }
}

function parseCells(list: string[] | undefined): number[][] {
  if (!list?.length) throw new CliError("Usage", '--cells is required (e.g. 31,40; "" clears)');
  return list.map(parseOne);
}

function parseOne(s: string): number[] {
  const cells = s.trim() === "" ? [] : s.split(",").map((x) => Number(x.trim()));
  for (const c of cells) if (!Number.isInteger(c) || c < 0 || c >= CELLS) throw new CliError("InvalidCell", `cells are 0..${CELLS - 1}`);
  return [...cells].sort((a, b) => a - b);
}

async function per(e: Env, k: Keypair) {
  return perConnection({ publicKey: k.publicKey, signMessage: async (m) => nacl.sign.detached(m, k.secretKey) }, e.cfg.endpoints.tee_rpc, {
    verifyIntegrity: !o["no-attest"],
  });
}

/** Waits until the round is READY/ACTIVE (input window), or fails if it ends first. */
async function awaitWindow(e: Env, round: string, until: number) {
  for (;;) {
    const r = (await e.api.call("GET", `/v1/rounds/${round}`)).data;
    if (r.status === "READY" || r.status === "ACTIVE") return r;
    if (["SETTLING", "FINALIZED", "CANCELLED"].includes(r.status)) throw new CliError("InputClosed", `round is ${r.status}`);
    if (!o.wait) throw new CliError("NotReady", `round is ${r.status}; pass --wait to wait for the input window`);
    if (Date.now() > until) throw new CliError("Timeout", `round still ${r.status}`);
    await sleep(1000);
  }
}

/** Sends each cell set as the next revision, in order, over one TEE session. */
async function shoot(e: Env, k: Keypair, sets: number[][], ref?: string) {
  const until = deadline();
  const round = await resolveRound(e.api, ref);
  const r = await awaitWindow(e, round, until);
  const conn = await per(e, k);
  for (const cells of sets) await shootOne(conn, k, r, round, cells);
}

async function shootOne(conn: Awaited<ReturnType<typeof per>>, k: Keypair, r: any, round: string, cells: number[]) {
  const tLockMs = Number(r.lock_unix_s) * 1000;
  const roundKey = new PublicKey(round);
  for (;;) {
    // Advisory cutoff (PRD §6.2): the program window is unchanged.
    if (!o.force && Date.now() >= tLockMs - 500) throw new CliError("AdvisoryCutoff", "less than 500 ms before t_lock");
    const rec = await getMyShot(conn, roundKey, k.publicKey);
    if (!rec || !rec.armed) {
      if (!o.wait) throw new CliError("NotArmed", "shot record is not delegated and armed yet");
      await sleep(300);
      continue;
    }
    const revision = rec.revision + 1;
    const t = await buildReplaceShots({ per: conn, round: roundKey, owner: k.publicKey, signer: k.publicKey, revision, cells, rulesHashHex: r.rules_hash, network: "devnet" });
    try {
      // Owner acknowledgment = the authorized record read, not the stream.
      const ack = await sendShotAndAck(conn, signTemplate(t, [k]), { round: roundKey, owner: k.publicKey, revision, cells });
      print(`accepted revision ${revision}: [${cells.join(",")}] in ${ack.ackMs} ms (${ack.signature})`, {
        round, revision, cells, signature: ack.signature, ack_ms: ack.ackMs, send_ms: ack.sendMs,
      });
      return;
    } catch (err: any) {
      if (err instanceof CliError) throw err;
      if (err instanceof ShotNotAccepted && err.reason !== "failed") {
        // conflict or unknown: never resend blindly; the next loop re-reads the record.
        if (!(o.wait && Date.now() < tLockMs - 500)) throw new CliError("NotAccepted", err.message);
        await sleep(100);
        continue;
      }
      const name = programError(err?.message ?? err) ?? String(err?.message ?? err);
      // Before t0 the PER answers InputClosed; a concurrent writer bumps the revision.
      const retry = o.wait && Date.now() < tLockMs - 500 && ["InputClosed", "InvalidDelegation", "InvalidRevision"].includes(name);
      if (!retry) throw new CliError(name, `replace_shots rejected: ${name}`);
      await sleep(300);
    }
  }
}

async function myShot(e: Env, k: Keypair, ref?: string) {
  const round = await resolveRound(e.api, ref);
  const rec = await getMyShot(await per(e, k), new PublicKey(round), k.publicKey);
  if (!rec) return print("no shot record visible (not delegated, or already returned to base)", { round, record: null });
  print(`revision ${rec.revision}: [${rec.cells.join(",")}]${rec.sealed ? " sealed" : ""}${rec.armed ? "" : " (not armed)"}`, { round, ...rec });
}

async function watch(api: Api, ref?: string) {
  const round = await resolveRound(api, ref);
  const id = ref === undefined || ref === "current" ? "current" : (await api.call("GET", `/v1/rounds/${round}`)).data.round_id;
  const url = api.base.replace(/^http/, "ws") + "/v1/stream";
  let epoch: string | undefined;
  let after: string | undefined;
  let attempt = 0;
  for (;;) {
    const done = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(url);
      ws.on("open", () => {
        attempt = 0;
        ws.send(JSON.stringify({ type: "subscribe", round_id: id, ...(after && epoch ? { after_seq: after, epoch } : {}) }));
      });
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === "heartbeat") return ws.send(JSON.stringify({ type: "pong" }));
        if (m.round_id !== null && m.type !== "error") {
          if (m.epoch !== epoch) after = undefined;
          epoch = m.epoch;
          if (m.type !== "round.snapshot") after = m.seq;
        }
        print(humanEvent(m), m);
        if (o["until-terminal"] && (m.type === "round.finalized" || m.type === "round.cancelled")) {
          ws.close();
          resolve(true);
        }
      });
      ws.on("close", () => resolve(false));
      ws.on("error", () => {});
    });
    if (done) return;
    // Reconnect with capped exponential backoff and jitter (PRD §12.3).
    const ms = Math.min(10_000, 500 * 2 ** attempt++) * (0.5 + Math.random());
    if (!o.json) console.error(`stream closed; reconnecting in ${Math.round(ms)} ms`);
    await sleep(ms);
  }
}

function humanEvent(m: any): string {
  const d = m.data;
  const head = `[${m.round_id ?? "-"} #${m.seq}] ${m.type}`;
  const cells = (v: string | null) => (v === null ? "-" : (Number(BigInt(v)) / 1e6).toFixed(2));
  switch (m.type) {
    case "round.snapshot":
      return `${head} ${d.status} ${d.participant_count} players`;
    case "round.phase":
      return `${head} ${d.status}`;
    case "roster.changed":
      return `${head} ${d.participant_count} players`;
    case "pair.selected":
      return `${head} assets ${d.asset_x} x ${d.asset_y}`;
    case "market.tick":
      return `${head} ${d.phase} x=${cells(d.x.coordinate)} y=${cells(d.y.coordinate)} ${d.quality}${d.baseline_proven ? "" : " (baseline pending)"} age ${Math.max(d.x.age_ms, d.y.age_ms)} ms`;
    case "market.quality":
      return `${head} ${d.quality}`;
    case "round.finalized":
      return `${head} close (${cells(d.x)}, ${cells(d.y)}) winners seats [${d.winners.join(",")}]`;
    case "round.cancelled":
      return `${head} ${d.cancel_reason}`;
    case "claim.updated":
      return `${head} seat ${d.seat} claimed ${sol(d.claimed_lamports)}`;
    case "error":
      return `${head} ${d.code}: ${d.message}`;
    default:
      return head;
  }
}

async function result(api: Api, ref?: string) {
  const r = (await api.call("GET", `/v1/rounds/${await resolveRound(api, ref)}/result`)).data;
  const lines = [`round ${r.round_id} ${r.status}${r.cancel_reason ? ` (${r.cancel_reason})` : ""}`];
  if (r.x !== undefined) lines.push(`close coordinate (${Number(BigInt(r.x)) / 1e6}, ${Number(BigInt(r.y)) / 1e6}) cells`);
  for (const s of r.seats)
    lines.push(`  seat ${s.seat} ${s.wallet} [${s.cells.join(",")}] ${s.winner ? "WIN " : ""}${sol(s.entitlement_lamports)} ${s.claim_status}`);
  print(lines.join("\n"), r);
  return r;
}

async function verify(api: Api, ref?: string) {
  const b = (await api.call("GET", `/v1/rounds/${await resolveRound(api, ref)}/proof`)).data;
  const rep = verifyResult(b);
  const lines = rep.checks.map((c) => `  ${c.status.padEnd(7)} ${c.name}${c.detail ? `  (${c.detail})` : ""}`);
  if (b.incomplete.length) lines.push(`  incomplete: ${b.incomplete.join(", ")}`);
  print(`proof for round ${b.round_id}: ${rep.ok ? "VERIFIED" : "FAILED"}\n${lines.join("\n")}`, { round_id: b.round_id, ...rep, incomplete: b.incomplete });
  if (!rep.ok) process.exitCode = 1;
}

async function claim(e: Env, k: Keypair, payer: Keypair, ref?: string) {
  const round = await resolveRound(e.api, ref);
  const t = (await e.api.call("POST", "/v1/tx/claim", { round, wallet: k.publicKey.toBase58(), fee_payer: payer.publicKey.toBase58() })).data;
  inspectTemplate(t, { feePayer: payer.publicKey, instruction: "claim_for", round: new PublicKey(round), wallet: k.publicKey });
  const before = BigInt(await e.base.getBalance(k.publicKey, "confirmed"));
  const sig = await signAndSend(e, t, [payer]);
  const gained = BigInt(await e.base.getBalance(k.publicKey, "confirmed")) - before;
  print(`claimed ${sol(gained < 0n ? 0n : gained)} net to ${k.publicKey.toBase58()}: ${sig}`, { round, wallet: k.publicKey.toBase58(), signature: sig, balance_delta: gained.toString() });
}

async function cancelTimeout(e: Env, payer: Keypair, ref?: string) {
  const round = await resolveRound(e.api, ref);
  const t = (await e.api.call("POST", "/v1/tx/cancel-timeout", { round, fee_payer: payer.publicKey.toBase58() })).data;
  inspectTemplate(t, { feePayer: payer.publicKey, instruction: "cancel_timeout", round: new PublicKey(round) });
  const sig = await signAndSend(e, t, [payer]);
  print(`cancelled round ${round}: ${sig}`, { round, signature: sig });
}

async function history(api: Api, k: PublicKey) {
  const r = await api.call("GET", `/v1/wallets/${k.toBase58()}/entries?limit=20`);
  print(r.data.map((x: any) => `round ${x.round_id} ${x.round_status} seat ${x.seat} owed ${x.entitlement_lamports ?? "-"} ${x.claimed ? "claimed" : ""}`).join("\n") || "no entries", r.data);
}

// ---------------------------------------------------------------- main

const HELP = `usage: orbshot <command> [options]
  config                                   network, program, active rules
  status [round]                           round summary
  join --keypair K [round]                 enter the lobby (deposit the entry)
  shoot --keypair K --cells A,B [round]    replace your shots (private, via the TEE); --wait, --force
  my-shot --keypair K [round]              read your own private record
  watch [round] [--until-terminal]         live public stream
  result <round> | verify <round>          outcome | recompute it from the proof bundle
  claim --keypair K [--payer P] <round>    pay out to K (only K can receive)
  cancel-timeout --keypair P <round>       cancel a round whose deadline passed
  history --keypair K                      your rounds
options: --json  --api URL  --rpc URL  --timeout S  --no-attest`;

async function main() {
  if (o.help || !cmd) return console.log(HELP);
  switch (cmd) {
    case "config": {
      const e = await env();
      return print(`devnet ${e.cfg.program_id} rules v${e.cfg.rules_version} ${e.cfg.rules_hash}${e.cfg.paused ? " PAUSED" : ""}`, e.cfg);
    }
    case "status":
      return void (await status(new Api(o.api!), arg));
    case "join":
      return join(await env(), key(), arg);
    case "shoot":
      return shoot(await env(), key(), parseCells(o.cells), arg);
    case "my-shot":
      return myShot(await env(), key(), arg);
    case "watch":
      return watch(new Api(o.api!), arg);
    case "result":
      return void (await result(new Api(o.api!), arg));
    case "verify":
      return verify(new Api(o.api!), arg);
    case "claim": {
      const k = key();
      return claim(await env(), k, o.payer ? loadKeypair(o.payer) : k, arg);
    }
    case "cancel-timeout":
      return cancelTimeout(await env(), key(), arg);
    case "history":
      return history(new Api(o.api!), key().publicKey);
    default:
      throw new CliError("Usage", `unknown command ${cmd}\n${HELP}`);
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (err) => {
    const code = err instanceof CliError ? err.code : (programError(err?.message) ?? "Error");
    if (o.json) console.log(JSON.stringify({ error: { code, message: String(err?.message ?? err) } }));
    else console.error(`error: ${err?.message ?? err}`);
    process.exit(2);
  },
);

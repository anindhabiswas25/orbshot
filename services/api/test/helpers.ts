// API test harness: a separate `<db>_api_test` database (the worker suite uses
// `<db>_test`, and pnpm may run both at once), a fake chain behind ChainPort
// that serves Anchor-encoded accounts to the SDK builders, seed helpers, and a
// response validator driven by the checked-in openapi.json.
import { readFileSync } from "node:fs";
import pg from "pg";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { configHash, rulesFromWire, type RulesConfigWire } from "@orbshot/sdk";
import { getRoundPda, getVaultPda, orbshotProgram, PROGRAM_ID } from "@orbshot/sdk/client";
import { migrate } from "../../worker/src/db.ts";
import { ajv, type AppConfig } from "../src/app.ts";
import { DEVNET_GENESIS, type ActiveState, type ChainPort, type TxStatus } from "../src/chain.ts";
import { connect, type Db } from "../src/db.ts";
import type { EntryRow, RoundRow } from "../src/views.ts";

export const hasDb = !!process.env.DATABASE_URL;

export async function testDb(): Promise<Db> {
  const base = new URL(process.env.DATABASE_URL!);
  const name = `${base.pathname.slice(1)}_api_test`;
  const admin = new pg.Client({ connectionString: base.toString() });
  await admin.connect();
  const exists = await admin.query("select 1 from pg_database where datname = $1", [name]);
  if (!exists.rowCount) await admin.query(`create database "${name}"`);
  await admin.end();
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  const db = connect(url.toString());
  await migrate(db);
  await reset(db);
  return db;
}

export async function reset(db: Db) {
  const tables = (
    await db.query("select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'")
  ).rows.map((r) => `"${r.tablename}"`);
  await db.query(`truncate ${tables.join(", ")} restart identity cascade`);
}

// ---------------------------------------------------------------- rules

const vectors = JSON.parse(readFileSync(new URL("../../../fixtures/scoring_vectors.json", import.meta.url), "utf8"));
const r0 = vectors.config_hash[0].rules;
export const RULES: RulesConfigWire = {
  ...r0,
  entry_lamports: String(r0.entry_lamports),
  max_staleness_us: String(r0.max_staleness_us),
  max_price_mantissa: String(r0.max_price_mantissa),
  max_abs_return_ppb: String(r0.max_abs_return_ppb),
  assets: r0.assets.map((a: any) => ({ ...a, cell_step_ppb: String(a.cell_step_ppb) })),
};
export const RULES_HASH = Buffer.from(configHash(rulesFromWire(RULES))).toString("hex");

// ---------------------------------------------------------------- chain

const program = orbshotProgram(new Connection("http://127.0.0.1:1"));
const bn = (v: number | bigint | string) => new anchor.BN(v.toString());

/** Zero value for an IDL type (camelCased IDL from the Program). */
function zero(t: any): any {
  if (typeof t === "string") {
    if (t === "bool") return false;
    if (t === "pubkey") return PublicKey.default;
    if (/^[ui](8|16|32)$/.test(t)) return 0;
    return bn(0); // u64, i64, u128, i128
  }
  if (t.array) return Array.from({ length: t.array[1] }, () => zero(t.array[0]));
  if (t.option) return null;
  if (t.vec) return [];
  if (t.defined) {
    const def = program.idl.types!.find((x: any) => x.name === t.defined.name)!;
    if (def.type.kind === "enum") return { [def.type.variants[0]!.name]: {} };
    return Object.fromEntries((def.type as any).fields.map((f: any) => [f.name, zero(f.type)]));
  }
  throw new Error(`zero: ${JSON.stringify(t)}`);
}

/** Anchor-encoded Round account with the fields the builders read. */
export async function encodeRound(roundId: bigint, rulesHashHex = RULES_HASH, entryLamports = 100_000_000n): Promise<Buffer> {
  const v = zero({ defined: { name: "round" } });
  Object.assign(v, {
    version: 1,
    roundId: bn(roundId),
    rulesVersion: 1,
    rulesHash: Array.from(Buffer.from(rulesHashHex, "hex")),
    entryLamports: bn(entryLamports),
    minPlayers: 3,
    maxPlayers: 20,
  });
  // BorshAccountsCoder.encode uses a fixed 1000-byte buffer; Round is larger.
  const coder = program.coder.accounts as any;
  const buf = Buffer.alloc(8192);
  const len = coder.accountLayouts.get("round").layout.encode(v, buf);
  return Buffer.concat([coder.accountDiscriminator("round"), buf.subarray(0, len)]);
}

export class FakeConnection extends Connection {
  accounts = new Map<string, Buffer>();
  readonly blockhash = Keypair.generate().publicKey.toBase58();
  constructor() {
    super("http://127.0.0.1:1"); // never contacted
  }
  private info(k: PublicKey) {
    const data = this.accounts.get(k.toBase58());
    return data ? { data, owner: PROGRAM_ID, lamports: 1_000_000, executable: false, rentEpoch: 0 } : null;
  }
  override async getAccountInfoAndContext(k: PublicKey): Promise<any> {
    return { context: { slot: 1000 }, value: this.info(k) };
  }
  override async getAccountInfo(k: PublicKey): Promise<any> {
    return this.info(k);
  }
  override async getLatestBlockhash(): Promise<any> {
    return { blockhash: this.blockhash, lastValidBlockHeight: 500 };
  }
}

export class FakeChain implements ChainPort {
  readonly connection = new FakeConnection();
  readonly network = "devnet" as const;
  readonly programId = PROGRAM_ID;
  nowS = 1_800_000_000;
  state: ActiveState = { activeRound: null, rulesVersion: 1, paused: false };
  statuses = new Map<string, TxStatus>();
  down = false;

  async slot() {
    if (this.down) throw new Error("fetch failed");
    return 1000;
  }
  async now() {
    return this.nowS;
  }
  async genesisHash() {
    return DEVNET_GENESIS;
  }
  async rules(version: number) {
    if (version !== 1) throw new Error("no such rules");
    return { wire: RULES, hashHex: RULES_HASH };
  }
  async active() {
    if (this.down) throw new Error("fetch failed");
    return this.state;
  }
  async txStatus(signature: string): Promise<TxStatus> {
    return this.statuses.get(signature) ?? { signature, status: "unknown", slot: null, error: null };
  }
}

// ----------------------------------------------------------------- seed

export const T0 = 1_800_000_100;

export function roundRow(id: bigint, o: Partial<RoundRow> = {}): RoundRow {
  const pk = getRoundPda(id);
  return {
    round_pubkey: pk.toBase58(),
    round_id: id.toString(),
    phase: "open",
    cancel_reason: null,
    rules_version: 1,
    rules_hash: RULES_HASH,
    entry_lamports: "100000000",
    min_players: 3,
    max_players: 20,
    entry_count: 0,
    asset_x: null,
    asset_y: null,
    lobby_deadline: String(T0 - 30),
    prep_deadline: null,
    t0: null,
    t_lock: null,
    t_end: null,
    settle_deadline: null,
    ready: false,
    x: null,
    y: null,
    best_score: null,
    valid_bitmap: "0",
    winner_bitmap: "0",
    vault: getVaultPda(pk).toBase58(),
    vault_closed: false,
    gross: "0",
    claimed: "0",
    refund_liability: "0",
    prize_liability: "0",
    last_slot: "900",
    commitment: "confirmed",
    finalized_phase: null,
    randomness: null,
    updated_at: new Date(),
    ...o,
  };
}

export async function putRound(db: Db, chain: FakeChain, r: RoundRow) {
  const cols = Object.keys(r);
  await db.query(
    `insert into rounds (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})
     on conflict (round_pubkey) do update set ${cols.map((c) => `${c} = excluded.${c}`).join(",")}`,
    cols.map((c) => (r as any)[c]),
  );
  chain.connection.accounts.set(r.round_pubkey, await encodeRound(BigInt(r.round_id), r.rules_hash, BigInt(r.entry_lamports)));
}

export async function putEntry(db: Db, e: Partial<EntryRow> & { round_pubkey: string; wallet: string; seat: number }) {
  const row = { deposit: "100000000", revealed_cells: null, score: null, entitlement: null, claimed: false, claimed_lamports: "0", last_slot: "900", commitment: "confirmed", ...e };
  const cols = Object.keys(row);
  await db.query(
    `insert into entries (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})
     on conflict (round_pubkey, wallet) do update set ${cols.map((c) => `${c} = excluded.${c}`).join(",")}`,
    cols.map((c) => (row as any)[c]),
  );
}

export async function putSnapshot(db: Db, round: string, kind: "open" | "close", prices: [string, string], artifact: string | null = null) {
  await db.query(
    `insert into snapshots (round_pubkey, kind, timestamp_us, payload_hash, artifact_uri, feed_ids, prices, exponents, confidences, updated_us, signer)
     values ($1,$2,$3,$4,$5,'{1,6}',$6,'{-8,-8}','{1,1}','{0,0}','signer')`,
    [round, kind, kind === "open" ? "1800000100000000" : "1800000118000000", "ab".repeat(32), artifact, prices],
  );
}

export async function putEvent(db: Db, sig: string, type: string, data: Record<string, unknown>, slot = 900, index = 0) {
  await db.query(
    "insert into chain_events (cluster, signature, event_index, slot, type, data, commitment) values ('devnet',$1,$2,$3,$4,$5,'confirmed')",
    [sig, index, slot, type, JSON.stringify(data)],
  );
}

// ------------------------------------------------------------- openapi

const openapi = JSON.parse(readFileSync(new URL("../../../packages/contracts/openapi.json", import.meta.url), "utf8"));
const rewrite = (s: unknown): unknown =>
  JSON.parse(JSON.stringify(s).replaceAll('"./schemas/', '"https://orbshot.dev/schemas/'));
const compiled = new Map<string, ReturnType<typeof ajv.compile>>();
export const covered = new Set<string>();

/** Path template in openapi.json matching a concrete URL path. */
function template(method: string, path: string): string {
  const p = path.split("?")[0]!;
  for (const t of Object.keys(openapi.paths)) {
    if (!openapi.paths[t][method]) continue;
    const re = new RegExp(`^${t.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    if (re.test(p) && (t !== "/v1/rounds/{round}" || p !== "/v1/rounds/current")) return t;
  }
  throw new Error(`no OpenAPI route for ${method.toUpperCase()} ${p}`);
}

/** Asserts that a response matches openapi.json for its route and status. */
export function checkResponse(method: string, path: string, status: number, body: unknown) {
  const m = method.toLowerCase();
  const t = template(m, path);
  const resp = openapi.paths[t][m].responses[String(status)];
  if (!resp) throw new Error(`${m.toUpperCase()} ${t}: status ${status} not declared in openapi.json: ${JSON.stringify(body)}`);
  const key = `${m} ${t} ${status}`;
  let v = compiled.get(key);
  if (!v) {
    v = ajv.compile(rewrite(resp.content["application/json"].schema) as object);
    compiled.set(key, v);
  }
  if (!v(body)) throw new Error(`${key}: ${ajv.errorsText(v.errors)}\n${JSON.stringify(body).slice(0, 2000)}`);
  covered.add(`${m} ${t}`);
}

export const allRoutes = () =>
  Object.entries(openapi.paths).flatMap(([p, ops]: [string, any]) => Object.keys(ops).map((m) => `${m} ${p}`));

// -------------------------------------------------------------- config

export function config(o: Partial<AppConfig> = {}): AppConfig {
  return {
    auth: { secret: Buffer.alloc(32, 7), domain: "api.test", uri: "https://api.test", chainId: "solana:devnet" },
    corsOrigins: [],
    endpoints: { tee_rpc: "https://devnet-tee.magicblock.app", er_rpc: "https://devnet.magicblock.app", stream: "wss://api.test/v1/stream" },
    programs: {
      delegation: "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh",
      permission: "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1",
      vrf: "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz",
      pyth_verifier: "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt",
    },
    teeValidator: "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo",
    rateLimits: [100_000, 100_000, 100_000],
    startStream: false,
    ...o,
  };
}

// Production routes for orbshot-core actions that need more than base RPC
// (ORB-ENG-004 §5.3, §6.1): boundary price proofs from Pyth Pro and PER
// transactions on the MagicBlock TEE endpoint. Used by the v2 keeper through
// the SDK's `executeStep(..., { routes })`; nothing here decides outcomes:
// the program verifies the signature (Ed25519 precompile + Pyth storage),
// the exact boundary timestamp, feeds, staleness and confidence.
import { createPublicKey, verify } from "node:crypto";
import { Connection, type Keypair, PublicKey } from "@solana/web3.js";
import { CorePdas, parsePythMessage, permissionPda, type ExternalRoutes, type RoundAccount } from "@orbshot/sdk/v2";
import { ProofArchive } from "../archive.ts";
import type { Db } from "../db.ts";
import { fetchSigned, type PythSource } from "../evidence.ts";
import { Per } from "../per.ts";
import type { Net } from "../tx.ts";

export interface OracleRouteOpts {
  conn: Connection;
  pyth: PythSource;
  /** Pyth storage (trusted signers + treasury), read from chain. */
  pythStorage: PublicKey;
  archive: ProofArchive;
  db: Db;
  cluster: string;
  programId: PublicKey;
  /** Give up on one boundary after this long (the round's own deadline still governs). */
  fetchBudgetMs?: number;
}

/** Trusted Pyth signers and treasury from the storage account (layout per pyth_lazer_solana_contract::Storage). */
export async function readPythStorage(conn: Connection, storage: PublicKey) {
  const a = await conn.getAccountInfo(storage, "confirmed");
  if (!a) throw new Error("Pyth storage account missing");
  const d = a.data;
  const treasury = new PublicKey(d.subarray(8 + 32, 8 + 64));
  const n = d[8 + 72]!;
  const signers = new Map<string, bigint>();
  for (let i = 0; i < n; i++) {
    const o = 8 + 73 + i * 40;
    signers.set(new PublicKey(d.subarray(o, o + 32)).toBase58(), d.readBigInt64LE(o + 32));
  }
  return { treasury, signers };
}

/** Local pre-checks so a bad payload never costs a transaction (the program re-checks all of it). */
export function checkSigned(message: Uint8Array, trusted: Map<string, bigint>, nowS: number) {
  const m = Buffer.from(message);
  const { signer, payload } = parsePythMessage(message);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), m.subarray(68, 100)]);
  if (!verify(null, payload, createPublicKey({ key: spki, format: "der", type: "spki" }), m.subarray(4, 68))) throw new Error("pyth signature invalid");
  const exp = trusted.get(signer.toBase58());
  if (exp === undefined) throw new Error(`pyth signer ${signer.toBase58()} not trusted`);
  if (exp <= BigInt(nowS)) throw new Error("pyth signer expired");
}

export function oracleRoute(o: OracleRouteOpts): NonNullable<ExternalRoutes["oracle"]> {
  const pdas = new CorePdas(o.programId);
  let storage: { at: number; v: Awaited<ReturnType<typeof readPythStorage>> } | null = null;
  const pyth = async () => {
    if (!storage || Date.now() - storage.at > 60_000) storage = { at: Date.now(), v: await readPythStorage(o.conn, o.pythStorage) };
    return storage.v;
  };
  return {
    treasury: async () => (await pyth()).treasury,
    signed: async (round: RoundAccount, kind: 0 | 1, timestampUs: bigint, feeds: number[]) => {
      const s = await fetchSigned(o.pyth, timestampUs, feeds, Date.now() + (o.fetchBudgetMs ?? 20_000));
      checkSigned(s.message, (await pyth()).signers, Math.floor(Date.now() / 1000));
      // Archive before submitting: the bytes are evidence even if the tx never lands.
      const roundKey = pdas.round(round.roundId).toBase58();
      const e = o.archive.put(roundKey, { kind: kind === 0 ? "open" : "close", timestamp_us: timestampUs.toString(), lazer_feed_ids: feeds, channel: "fixed_rate@200ms", parsed: s.parsed }, s.message);
      await o.db.query(
        `insert into proof_refs (cluster, program_id, round_id, kind, sha256, uri) values ($1,$2,$3,$4,$5,$6)
         on conflict (cluster, program_id, round_id, kind) do update set sha256 = excluded.sha256, uri = excluded.uri`,
        [o.cluster, o.programId.toBase58(), round.roundId.toString(), kind === 0 ? "snapshot_open" : "snapshot_close", e.object_sha256, o.archive.objectPath(e.object_sha256)],
      );
      return s.message;
    },
  };
}

/**
 * The MagicBlock TEE endpoint as a Sender network: every call goes through a
 * fresh-enough authenticated connection (token rotated by `Per`).
 */
export function perNet(url: string, keeper: Keypair, permissionProgram: PublicKey): Net & { per: Per } {
  const per = new Per(url, keeper, permissionProgram);
  // A token the endpoint no longer accepts (TEE restart, revocation, clock
  // skew) answers 401 until the cached token's TTL runs out: sign in again
  // and retry once instead of failing every PER action for up to 10 minutes.
  const call = async <T>(f: (c: Connection) => Promise<T>): Promise<T> => {
    try {
      return await f(await per.connection());
    } catch (e) {
      if (!isAuthRejected(e)) throw e;
      per.reset();
      return f(await per.connection());
    }
  };
  return {
    per,
    getLatestBlockhash: ((...a: Parameters<Connection["getLatestBlockhash"]>) => call((c) => c.getLatestBlockhash(...a))) as Connection["getLatestBlockhash"],
    sendRawTransaction: ((...a: Parameters<Connection["sendRawTransaction"]>) => call((c) => c.sendRawTransaction(...a))) as Connection["sendRawTransaction"],
    getSignatureStatuses: ((...a: Parameters<Connection["getSignatureStatuses"]>) => call((c) => c.getSignatureStatuses(...a))) as Connection["getSignatureStatuses"],
    getBlockHeight: ((...a: Parameters<Connection["getBlockHeight"]>) => call((c) => c.getBlockHeight(...a))) as Connection["getBlockHeight"],
  };
}

/** The PER refused the session token (HTTP 401 / JSON-RPC unauthorized), as opposed to any other failure. */
export function isAuthRejected(e: unknown): boolean {
  return /\b401\b|unauthori[sz]ed|missing or expired token/i.test(String((e as Error)?.message ?? e));
}

/**
 * Whether each delegated record's private permission exists on the PER (read
 * with the keeper's token; the permission account itself carries no picks).
 * Owner must be the ACL program; anything else counts as missing.
 */
export function permissionRoute(net: { per: Per }, acl: PublicKey): NonNullable<ExternalRoutes["permissions"]> {
  return async (shots) => {
    const c = await net.per.connection();
    const accs = await c.getMultipleAccountsInfo(shots.map((s) => permissionPda(s)), "confirmed");
    return accs.map((a) => !!a && a.owner.equals(acl));
  };
}

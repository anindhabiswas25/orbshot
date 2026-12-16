// Independent verification of archived price proofs (ORB-ENG-004 §5.3, §9.4).
// Needs only an archive directory (any copy: backup, replica, download) and
// base RPC reads. No API, database or worker code: the archive format is
// re-read here on purpose so the verifier shares nothing with the writer.
//
//   <dir>/objects/sha256/<aa>/<sha256 of message>.bin   Solana-format signed update
//   <dir>/rounds/<round pda>/manifest.json              { entries: { open, close } }
//
// Per entry: the object's SHA-256 equals its name; the Ed25519 signature over
// the payload verifies; the signer is trusted in the official Pyth storage
// account; and — while the round's Evidence account exists — payload hash,
// signer and boundary timestamp equal what the program stored. A closed
// Evidence account is reported as "unanchored", never counted as verified.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, type Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CorePdas, decodeEvidence, hex, parsePythMessage, type AccountSource, type ExternalRoutes, type Submit } from "@orbshot/sdk/v2";

export const PYTH_STORAGE = new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");

export type ArchiveStatus = "verified" | "unanchored" | "missing_object" | "object_hash_mismatch" | "bad_signature" | "untrusted_signer" | "payload_mismatch" | "signer_mismatch" | "timestamp_mismatch";
export interface ArchiveRow {
  round: string;
  kind: "open" | "close";
  object: string;
  status: ArchiveStatus;
  detail?: string;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function signatureValid(m: Buffer) {
  const size = m.readUInt16LE(100);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), m.subarray(68, 100)]);
  return verify(null, m.subarray(102, 102 + size), createPublicKey({ key: spki, format: "der", type: "spki" }), m.subarray(4, 68));
}

/** Trusted signers (base58 → expiry unix s) from the Pyth storage account. */
export async function trustedPythSigners(src: AccountSource, storage = PYTH_STORAGE) {
  const [a] = await src.getMultipleAccountsInfo([storage]);
  if (!a) throw new Error("Pyth storage account missing");
  const d = Buffer.from(a.data);
  const n = d[8 + 72]!;
  const out = new Map<string, bigint>();
  for (let i = 0; i < n; i++) {
    const o = 8 + 73 + i * 40;
    out.set(new PublicKey(d.subarray(o, o + 32)).toBase58(), d.readBigInt64LE(o + 32));
  }
  return out;
}

export async function verifyArchive(dir: string, src: AccountSource, opts: { programId?: PublicKey; storage?: PublicKey; rounds?: string[] } = {}) {
  const pdas = new CorePdas(opts.programId);
  const trusted = await trustedPythSigners(src, opts.storage);
  const roundsDir = join(dir, "rounds");
  const rounds = opts.rounds ?? (existsSync(roundsDir) ? readdirSync(roundsDir) : []);
  const rows: ArchiveRow[] = [];
  for (const round of rounds) {
    const mf = join(roundsDir, round, "manifest.json");
    if (!existsSync(mf)) continue;
    const manifest = JSON.parse(readFileSync(mf, "utf8")) as { entries: Partial<Record<"open" | "close", { object_sha256: string; payload_hash: string; timestamp_us: string }>> };
    const roundKey = new PublicKey(round);
    const kinds = (["open", "close"] as const).filter((k) => manifest.entries[k]);
    const evidence = await src.getMultipleAccountsInfo(kinds.map((k) => pdas.evidence(roundKey, k === "open" ? 0 : 1)));
    kinds.forEach((kind, i) => {
      const e = manifest.entries[kind]!;
      const object = join(dir, "objects", "sha256", e.object_sha256.slice(0, 2), `${e.object_sha256}.bin`);
      const row: ArchiveRow = { round, kind, object: object.slice(dir.length + 1), status: "verified" };
      rows.push(row);
      if (!existsSync(object)) return void (row.status = "missing_object");
      const m = readFileSync(object);
      if (sha(m) !== e.object_sha256) return void (row.status = "object_hash_mismatch");
      if (!signatureValid(m)) return void (row.status = "bad_signature");
      const { signer, payloadHash } = parsePythMessage(m);
      const exp = trusted.get(signer.toBase58());
      if (exp === undefined) return void Object.assign(row, { status: "untrusted_signer", detail: signer.toBase58() });
      if (hex(payloadHash) !== e.payload_hash) return void Object.assign(row, { status: "payload_mismatch", detail: "manifest payload_hash differs from the object" });
      const acc = evidence[i];
      if (!acc) return void Object.assign(row, { status: "unanchored", detail: "Evidence account closed; signature and signer verified, chain anchor unavailable" });
      const ev = decodeEvidence(acc.data);
      if (hex(ev.payloadHash) !== hex(payloadHash)) return void Object.assign(row, { status: "payload_mismatch", detail: "differs from on-chain Evidence.payload_hash" });
      if (!ev.signer.equals(signer)) return void (row.status = "signer_mismatch");
      if (ev.timestampUs.toString() !== e.timestamp_us) return void Object.assign(row, { status: "timestamp_mismatch", detail: `${ev.timestampUs} on chain vs ${e.timestamp_us}` });
    });
  }
  const verified = rows.filter((r) => r.status === "verified").length;
  const failed = rows.filter((r) => r.status !== "verified" && r.status !== "unanchored").length;
  return { ok: failed === 0, verified, unanchored: rows.length - verified - failed, failed, rows };
}

/**
 * Oracle route backed by an archive copy: resubmits the exact signed bytes the
 * keeper archived (the program re-verifies them), so `finish-round` can
 * complete a round from RPC + archive alone.
 */
export function archiveOracle(dir: string, src: AccountSource, opts: { programId?: PublicKey; storage?: PublicKey } = {}): NonNullable<ExternalRoutes["oracle"]> {
  const pdas = new CorePdas(opts.programId);
  return {
    treasury: async () => {
      const [a] = await src.getMultipleAccountsInfo([opts.storage ?? PYTH_STORAGE]);
      if (!a) throw new Error("Pyth storage account missing");
      return new PublicKey(Buffer.from(a.data).subarray(8 + 32, 8 + 64));
    },
    signed: async (round, kind, timestampUs) => {
      const key = pdas.round(round.roundId).toBase58();
      const mf = join(dir, "rounds", key, "manifest.json");
      if (!existsSync(mf)) throw new Error(`no archived proofs for round ${round.roundId}`);
      const e = JSON.parse(readFileSync(mf, "utf8")).entries[kind === 0 ? "open" : "close"];
      if (!e) throw new Error(`no archived ${kind === 0 ? "open" : "close"} proof for round ${round.roundId}`);
      if (e.timestamp_us !== timestampUs.toString()) throw new Error(`archived proof is for ${e.timestamp_us}, boundary is ${timestampUs}`);
      const m = readFileSync(join(dir, "objects", "sha256", e.object_sha256.slice(0, 2), `${e.object_sha256}.bin`));
      if (sha(m) !== e.object_sha256 || !signatureValid(m)) throw new Error("archived proof failed integrity check");
      return new Uint8Array(m);
    },
  };
}

/** PER route for the CLI: authenticated TEE connection for the payer (seal_and_return_shot only). */
export async function teeSubmit(url: string, payer: Keypair): Promise<Submit> {
  const { getAuthToken } = await import("@magicblock-labs/ephemeral-rollups-sdk");
  const nacl = (await import("tweetnacl")).default;
  const { token } = await getAuthToken(url, payer.publicKey, (m: Uint8Array) => Promise.resolve(nacl.sign.detached(m, payer.secretKey)));
  const conn = new Connection(`${url.replace(/\/$/, "")}?token=${token}`, "confirmed");
  return async (ixs) => {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    try {
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      return { signature: sig, status: res.value.err ? "failed" : "confirmed", error: res.value.err ? JSON.stringify(res.value.err) : undefined };
    } catch (e) {
      return { signature: null, status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  };
}

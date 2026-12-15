// Content-addressed proof archive (ORB-ENG-002 §6.4, §11).
//
//   <root>/objects/sha256/<aa>/<sha256 of the full signed message>.bin
//   <root>/rounds/<round>/manifest.json   (which object is which snapshot)
//
// Objects are immutable and named by their own SHA-256, so any copy can be
// verified without trusting this service or its database. Writes are atomic
// (temp file + rename) and idempotent. The manifest records request metadata
// only (no credentials). The archive is evidence, never financial authority:
// the program's Evidence account (payload_hash) is what the bytes must match.
//
// Older archives used <root>/<round>/<kind>-<payload_hash>.bin; `locate`
// still finds those.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const MANIFEST_VERSION = 1;

export interface ArchiveEntry {
  kind: "open" | "close";
  timestamp_us: string;
  lazer_feed_ids: number[];
  channel: string;
  /** SHA-256 of the signed payload (what the program stores and checks). */
  payload_hash: string;
  /** SHA-256 of the full Solana-format message (the object's name). */
  object_sha256: string;
  bytes: number;
  archived_at: string;
  parsed: unknown;
}

export interface RoundManifest {
  schema_version: typeof MANIFEST_VERSION;
  round: string;
  entries: Partial<Record<"open" | "close", ArchiveEntry>>;
}

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** SHA-256 of the signed payload inside a Solana-format Lazer message. */
export function messagePayloadHash(message: Uint8Array): string {
  // magic(4) | signature(64) | pubkey(32) | size u16 LE | payload
  const b = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  const size = b.readUInt16LE(100);
  if (b.length < 102 + size) throw new Error("truncated signed message");
  return sha256(b.subarray(102, 102 + size));
}

function atomicWrite(path: string, data: Uint8Array | string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export class ProofArchive {
  readonly root: string;

  constructor(root: URL | string) {
    const p = typeof root === "string" ? root : fileURLToPath(root);
    this.root = p.endsWith("/") ? p : `${p}/`;
  }

  objectPath(objectSha: string) {
    if (!/^[0-9a-f]{64}$/.test(objectSha)) throw new Error("bad object hash");
    return `${this.root}objects/sha256/${objectSha.slice(0, 2)}/${objectSha}.bin`;
  }

  manifestPath(round: string) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(round)) throw new Error("bad round key");
    return `${this.root}rounds/${round}/manifest.json`;
  }

  /** Stores the object (verifying any existing copy) and records it in the round's manifest. */
  put(round: string, e: Omit<ArchiveEntry, "object_sha256" | "bytes" | "archived_at" | "payload_hash">, message: Uint8Array): ArchiveEntry {
    const objectSha = sha256(message);
    const payloadHash = messagePayloadHash(message);
    const path = this.objectPath(objectSha);
    if (!existsSync(path) || sha256(readFileSync(path)) !== objectSha) atomicWrite(path, message);
    const m = this.manifest(round) ?? { schema_version: MANIFEST_VERSION, round, entries: {} };
    const prev = m.entries[e.kind];
    if (prev && prev.object_sha256 === objectSha) return prev; // idempotent
    const entry: ArchiveEntry = { ...e, payload_hash: payloadHash, object_sha256: objectSha, bytes: message.length, archived_at: new Date().toISOString() };
    m.entries[e.kind] = entry;
    atomicWrite(this.manifestPath(round), JSON.stringify(m, null, 2));
    return entry;
  }

  manifest(round: string): RoundManifest | null {
    const p = this.manifestPath(round);
    if (!existsSync(p)) return null;
    const m = JSON.parse(readFileSync(p, "utf8")) as RoundManifest;
    return m.schema_version === MANIFEST_VERSION && m.round === round ? m : null;
  }

  /**
   * The archived signed message whose payload hashes to `payloadHash`, or null.
   * Bytes are re-hashed on every read: a corrupted or substituted object is
   * reported missing, never served.
   */
  locate(round: string, kind: "open" | "close", payloadHash: string): { path: string; message: Buffer } | null {
    const candidates: string[] = [];
    const e = this.manifest(round)?.entries[kind];
    if (e && e.payload_hash === payloadHash) candidates.push(this.objectPath(e.object_sha256));
    candidates.push(`${this.root}${round}/${kind}-${payloadHash}.bin`); // legacy layout
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      const message = readFileSync(path);
      try {
        if (messagePayloadHash(message) !== payloadHash) continue;
      } catch {
        continue;
      }
      if (path.includes("/objects/sha256/") && !path.endsWith(`${sha256(message)}.bin`)) continue;
      return { path, message };
    }
    return null;
  }
}

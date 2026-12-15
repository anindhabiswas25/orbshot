// Content-addressed proof archive (ORB-ENG-002 §6.4): objects named by their
// SHA-256, atomic and idempotent writes, a per-round manifest without
// credentials, and reads that re-hash so corrupt or substituted bytes are
// reported missing instead of served.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { messagePayloadHash, ProofArchive, sha256 } from "../src/archive.ts";

/** A Solana-format Lazer message: magic | sig(64) | pubkey(32) | size u16 | payload. */
function message(payload: string): Buffer {
  const p = Buffer.from(payload);
  const b = Buffer.alloc(102 + p.length);
  b.write("b9011a82", 0, "hex");
  b.writeUInt16LE(p.length, 100);
  p.copy(b, 102);
  return b;
}
const ROUND = Keypair.generate().publicKey.toBase58();
const meta = { kind: "open" as const, timestamp_us: "1800000000000000", lazer_feed_ids: [1, 6], channel: "fixed_rate@200ms", parsed: { ok: 1 } };

test("put: object named by its SHA-256, manifest records it, idempotent", () => {
  const a = new ProofArchive(mkdtempSync(join(tmpdir(), "orb-archive-")));
  const m = message("payload-open");
  const e = a.put(ROUND, meta, m);
  assert.equal(e.object_sha256, sha256(m));
  assert.equal(e.payload_hash, messagePayloadHash(m));
  assert.equal(e.bytes, m.length);
  assert.deepEqual(readFileSync(a.objectPath(e.object_sha256)), m);
  const again = a.put(ROUND, meta, m);
  assert.deepEqual(again, e, "same bytes: same entry, no rewrite");
  const man = a.manifest(ROUND)!;
  assert.equal(man.schema_version, 1);
  assert.deepEqual(Object.keys(man.entries), ["open"]);
  assert.doesNotMatch(JSON.stringify(man), /bearer|authorization|api[_-]?key/i, "no credentials in the manifest");
  // No temp files left behind.
  assert.ok(readdirSync(join(a.root, "rounds", ROUND)).every((f) => !f.endsWith(".tmp")));
});

test("locate: re-hashes; corrupt, substituted or wrong-hash bytes are not served", () => {
  const a = new ProofArchive(mkdtempSync(join(tmpdir(), "orb-archive-")));
  const m = message("payload-close");
  const e = a.put(ROUND, { ...meta, kind: "close" }, m);
  assert.deepEqual(a.locate(ROUND, "close", e.payload_hash)?.message, m);
  assert.equal(a.locate(ROUND, "close", "00".repeat(32)), null, "a different on-chain hash");
  assert.equal(a.locate(ROUND, "open", e.payload_hash), null, "wrong kind");
  // Corrupt the stored object: no longer served.
  const bad = Buffer.from(m);
  bad.writeUInt8(bad.readUInt8(bad.length - 1) ^ 1, bad.length - 1);
  writeFileSync(a.objectPath(e.object_sha256), bad);
  assert.equal(a.locate(ROUND, "close", e.payload_hash), null);
  // Re-archiving repairs it.
  a.put(ROUND, { ...meta, kind: "close" }, m);
  assert.deepEqual(a.locate(ROUND, "close", e.payload_hash)?.message, m);
});

test("locate: still reads the legacy <round>/<kind>-<payload_hash>.bin layout", () => {
  const root = mkdtempSync(join(tmpdir(), "orb-archive-"));
  const m = message("legacy");
  const h = messagePayloadHash(m);
  mkdirSync(join(root, ROUND));
  writeFileSync(join(root, ROUND, `open-${h}.bin`), m);
  assert.deepEqual(new ProofArchive(root).locate(ROUND, "open", h)?.message, m);
  assert.throws(() => new ProofArchive(root).manifestPath("../etc"), /bad round/);
});

// Independent proof-archive verification (ORB-ENG-004 §5.3, §9.4). The archive
// is written by hand here, not by the worker's ProofArchive, so the verifier
// is checked against the documented layout rather than the writer's code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { EXT, launchProfile } from "@orbshot/sdk/v2";
import { encodeEvidence, world } from "@orbshot/sdk/v2/testkit";
import nacl from "tweetnacl";
import { archiveOracle, verifyArchive } from "../src/archive.ts";

const rules = launchProfile();
const oracleKey = nacl.sign.keyPair();
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();

function signed(payload: Buffer, key = oracleKey) {
  const size = Buffer.alloc(2);
  size.writeUInt16LE(payload.length);
  return Buffer.concat([Buffer.from([0xb9, 0x01, 0x1a, 0x82]), Buffer.from(nacl.sign.detached(payload, key.secretKey)), Buffer.from(key.publicKey), size, payload]);
}

function pythStorage(signers: Uint8Array[], treasury: PublicKey) {
  const d = Buffer.alloc(8 + 73 + 5 * 40 + 43);
  treasury.toBuffer().copy(d, 8 + 32);
  d[8 + 72] = signers.length;
  signers.forEach((s, i) => {
    Buffer.from(s).copy(d, 8 + 73 + i * 40);
    d.writeBigInt64LE(10n ** 12n, 8 + 73 + i * 40 + 32);
  });
  return d;
}

function put(dir: string, round: string, kind: "open" | "close", m: Buffer, timestampUs: bigint, override: Record<string, string> = {}) {
  const o = sha(m).toString("hex");
  mkdirSync(join(dir, "objects", "sha256", o.slice(0, 2)), { recursive: true });
  writeFileSync(join(dir, "objects", "sha256", o.slice(0, 2), `${o}.bin`), m);
  const mf = join(dir, "rounds", round, "manifest.json");
  mkdirSync(join(dir, "rounds", round), { recursive: true });
  let entries: Record<string, unknown> = {};
  try { entries = JSON.parse(readFileSync(mf, "utf8")).entries; } catch {}
  entries[kind] = { object_sha256: o, payload_hash: sha(m.subarray(102)).toString("hex"), timestamp_us: timestampUs.toString(), ...override };
  writeFileSync(mf, JSON.stringify({ schema_version: 1, round, entries }));
  return o;
}

function setup() {
  const W = world({ rules, admissionSigner: Keypair.generate().publicKey, nextRoundId: 6n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 2_000n } });
  const storage = Keypair.generate().publicKey;
  const treasury = Keypair.generate().publicKey;
  W.f.set(storage, pythStorage([oracleKey.publicKey], treasury), EXT.pyth);
  const dir = mkdtempSync(join(tmpdir(), "orbshot-archive-"));
  return { ...W, storage, treasury, dir };
}

function anchor(W: ReturnType<typeof setup>, round: PublicKey, kind: 0 | 1, m: Buffer, timestampUs: bigint) {
  const feeds = [rules.assets[0]!.lazerFeedId, rules.assets[1]!.lazerFeedId] as [number, number];
  W.f.set(W.pdas.evidence(round, kind), encodeEvidence({ kind, round, timestampUs, feedIds: feeds, prices: [1n, 2n], payloadHash: sha(m.subarray(102)), signer: new PublicKey(oracleKey.publicKey), rentPayer: Keypair.generate().publicKey }));
}

test("verify-archive: anchored proofs verify; a closed Evidence account is unanchored, not verified", async () => {
  const W = setup();
  const round = W.pdas.round(5n);
  const open = signed(Buffer.from("open-payload")), close = signed(Buffer.from("close-payload"));
  put(W.dir, round.toBase58(), "open", open, 1_000n);
  put(W.dir, round.toBase58(), "close", close, 19_000n);
  anchor(W, round, 0, open, 1_000n); // close Evidence already reclaimed
  const v = await verifyArchive(W.dir, W.f, { programId: W.pdas.programId, storage: W.storage });
  assert.deepEqual(v.rows.map((r) => `${r.kind}:${r.status}`), ["open:verified", "close:unanchored"]);
  assert.deepEqual([v.ok, v.verified, v.unanchored, v.failed], [true, 1, 1, 0]);
});

test("verify-archive: tampering, untrusted signers and chain disagreement all fail", async () => {
  const W = setup();
  const rogue = nacl.sign.keyPair();
  const cases: [bigint, string][] = [];
  // 1. object bytes altered after archiving
  {
    const r = W.pdas.round(1n), m = signed(Buffer.from("p1"));
    const o = put(W.dir, r.toBase58(), "open", m, 1n);
    const bad = Buffer.from(m); bad.writeUInt8(bad.readUInt8(bad.length - 1) ^ 1, bad.length - 1);
    writeFileSync(join(W.dir, "objects", "sha256", o.slice(0, 2), `${o}.bin`), bad);
    cases.push([1n, "object_hash_mismatch"]);
  }
  // 2. valid signature by a key Pyth does not trust
  { const r = W.pdas.round(2n); put(W.dir, r.toBase58(), "open", signed(Buffer.from("p2"), rogue), 1n); cases.push([2n, "untrusted_signer"]); }
  // 3. signature does not cover the payload
  {
    const r = W.pdas.round(3n), m = signed(Buffer.from("p3"));
    m.set(Buffer.alloc(64, 7), 4);
    put(W.dir, r.toBase58(), "open", m, 1n);
    cases.push([3n, "bad_signature"]);
  }
  // 4. well-signed bytes, but the program anchored a different payload
  {
    const r = W.pdas.round(4n), m = signed(Buffer.from("p4"));
    put(W.dir, r.toBase58(), "open", m, 1n);
    anchor(W, r, 0, signed(Buffer.from("something else")), 1n);
    cases.push([4n, "payload_mismatch"]);
  }
  // 5. right payload, wrong boundary timestamp in the manifest
  {
    const r = W.pdas.round(5n), m = signed(Buffer.from("p5"));
    put(W.dir, r.toBase58(), "open", m, 2n);
    anchor(W, r, 0, m, 1n);
    cases.push([5n, "timestamp_mismatch"]);
  }
  const v = await verifyArchive(W.dir, W.f, { programId: W.pdas.programId, storage: W.storage });
  assert.equal(v.ok, false);
  assert.equal(v.failed, cases.length);
  for (const [id, status] of cases) assert.equal(v.rows.find((r) => r.round === W.pdas.round(id).toBase58())!.status, status, `round ${id}`);
});

test("archive oracle resubmits the archived bytes for the exact boundary only", async () => {
  const W = setup();
  const round = W.pdas.round(5n);
  const m = signed(Buffer.from("open-payload"));
  put(W.dir, round.toBase58(), "open", m, 1_000n);
  const oracle = archiveOracle(W.dir, W.f, { programId: W.pdas.programId, storage: W.storage });
  assert.ok((await oracle.treasury()).equals(W.treasury));
  const r = { roundId: 5n } as Parameters<typeof oracle.signed>[0];
  assert.deepEqual(Buffer.from(await oracle.signed(r, 0, 1_000n, [])), m);
  await assert.rejects(oracle.signed(r, 0, 1_200n, []), /boundary is 1200/);
  await assert.rejects(oracle.signed(r, 1, 19_000n, []), /no archived close proof/);
  await assert.rejects(oracle.signed({ roundId: 6n } as typeof r, 0, 1n, []), /no archived proofs for round 6/);
});

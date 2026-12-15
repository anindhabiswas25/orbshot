// Independent proof-archive verification (ORB-ENG-002 §6.4, §11; Q13).
// Uses only the archive directory and a base RPC: no database, no API.
//
// For every round manifest (and every legacy <round>/<kind>-<hash>.bin):
//  - the object exists and its SHA-256 equals its name;
//  - the Ed25519 signature over the payload verifies with the embedded key,
//    and that key is a trusted signer in the official Pyth storage account;
//  - the payload's SHA-256 equals the manifest entry and the on-chain
//    Evidence.payload_hash for that round and kind.
// Rounds whose Evidence account is gone are reported (devnet history can be
// reset), never counted as verified.
//
//   tsx src/verify-archive.ts [--out report.json]
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { Chain, loadConfig } from "./chain.ts";
import { messagePayloadHash, ProofArchive, sha256 } from "./archive.ts";

const outArg = process.argv.indexOf("--out");
const chain = new Chain(loadConfig(process.env));
const a = new ProofArchive(chain.cfg.proofDir);

const storage = await chain.conn.getAccountInfo(chain.cfg.pythStorage);
if (!storage) throw new Error("Pyth storage account missing");
const n = storage.data[8 + 72]!;
const trusted = new Map<string, number>();
for (let i = 0; i < n; i++) {
  const o = 8 + 73 + i * 40;
  trusted.set(new PublicKey(storage.data.subarray(o, o + 32)).toBase58(), Number(storage.data.readBigInt64LE(o + 32)));
}

type Row = { round: string; kind: "open" | "close"; path: string; status: string; detail?: string };
const rows: Row[] = [];

function sigOk(m: Buffer) {
  const sig = m.subarray(4, 68), pub = m.subarray(68, 100), size = m.readUInt16LE(100);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]);
  return {
    valid: verify(null, m.subarray(102, 102 + size), createPublicKey({ key: spki, format: "der", type: "spki" }), sig),
    signer: new PublicKey(pub).toBase58(),
  };
}

async function check(round: string, kind: "open" | "close", path: string, expectPayload: string | null) {
  const r: Row = { round, kind, path: path.slice(a.root.length), status: "ok" };
  rows.push(r);
  if (!existsSync(path)) return void Object.assign(r, { status: "missing_object" });
  const m = readFileSync(path);
  if (path.includes("/objects/sha256/") && !path.endsWith(`${sha256(m)}.bin`)) return void Object.assign(r, { status: "object_hash_mismatch" });
  let ph: string;
  try {
    ph = messagePayloadHash(m);
  } catch {
    return void Object.assign(r, { status: "malformed" });
  }
  if (expectPayload && ph !== expectPayload) return void Object.assign(r, { status: "manifest_mismatch" });
  const s = sigOk(m);
  if (!s.valid) return void Object.assign(r, { status: "bad_signature" });
  const exp = trusted.get(s.signer);
  if (exp === undefined) return void Object.assign(r, { status: "untrusted_signer", detail: s.signer });
  const ev = await chain.conn.getAccountInfo(chain.evidencePda(new PublicKey(round), kind), "confirmed");
  if (!ev) return void Object.assign(r, { status: "no_onchain_evidence", detail: "Evidence account absent (closed, reset, or never accepted)" });
  const onchain = Buffer.from(chain.decode("evidence", ev.data).payloadHash).toString("hex");
  if (onchain !== ph) return void Object.assign(r, { status: "onchain_mismatch" });
}

const roundsDir = `${a.root}rounds/`;
const seen = new Set<string>();
if (existsSync(roundsDir))
  for (const round of readdirSync(roundsDir)) {
    const m = a.manifest(round);
    if (!m) {
      rows.push({ round, kind: "open", path: `rounds/${round}/manifest.json`, status: "bad_manifest" });
      continue;
    }
    for (const [kind, e] of Object.entries(m.entries) as ["open" | "close", any][]) {
      seen.add(`${round}:${kind}`);
      await check(round, kind, a.objectPath(e.object_sha256), e.payload_hash);
    }
  }
// Legacy layout.
for (const d of existsSync(a.root) ? readdirSync(a.root) : []) {
  if (d === "objects" || d === "rounds" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(d)) continue;
  for (const f of readdirSync(`${a.root}${d}`)) {
    const mm = /^(open|close)-([0-9a-f]{64})\.bin$/.exec(f);
    if (!mm || seen.has(`${d}:${mm[1]}`)) continue;
    await check(d, mm[1] as "open" | "close", `${a.root}${d}/${f}`, mm[2]!);
  }
}

const by = rows.reduce<Record<string, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
const report = { at: new Date().toISOString(), root: a.root, objects: rows.length, by_status: by, failures: rows.filter((r) => r.status !== "ok" && r.status !== "no_onchain_evidence"), rows };
if (outArg > 0) writeFileSync(process.argv[outArg + 1]!, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ objects: rows.length, by_status: by }));
process.exit(report.failures.length ? 1 : 0);

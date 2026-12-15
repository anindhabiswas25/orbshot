// Asset certification (ORB-ENG-002 §5, E01). For every candidate asset:
//
//  1. MagicBlock ER feed: canonical PDA ["price_feed","pyth-lazer",<id>] of
//     the pricing program, owner pinned, 134-byte layout, embedded feed id =
//     address, positive price, and it actually updates.
//  2. Pyth Pro exact-time signed snapshot at an aligned past timestamp:
//     every requested feed present, exponent -8, positive price, per-feed
//     update time within the program's 1 s freshness bound, confidence within
//     max_conf_bps (1%).
//  3. The Ed25519 signature over the payload verifies (node crypto) with the
//     pubkey in the message, and that pubkey is a currently trusted signer in
//     the official Pyth storage account on devnet.
//  4. The official devnet verifier accepts the signed bytes: a real
//     transaction [Ed25519 ix, verify_message] per feed pair, so every feed is
//     covered. A tampered payload is rejected (simulated).
//  5. Live vs settlement identity: the ER live price and the Pyth price for
//     the same Lazer ID agree within 0.5% (same market, same quote).
//
// Writes docs/verification/assets.json. Negative cases for the program's own
// checks (wrong feed, wrong exponent, stale, low confidence, wrong timestamp,
// alternate signer) are the LiteSVM step4 tests.
import { createPublicKey, verify } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  ComputeBudgetProgram, Connection, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction, TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { decodeErFeed } from "@orbshot/sdk";
import { conn, DEVNET_GENESIS, operator, root, sleep } from "./devnet.ts";
import { ed25519Ix, PYTH_PROGRAM, PYTH_STORAGE } from "./oracle.ts";

const ASSETS = [
  { ticker: "BTC", lazer: 1 }, { ticker: "ETH", lazer: 2 }, { ticker: "SOL", lazer: 6 },
  { ticker: "DOGE", lazer: 13 }, { ticker: "XRP", lazer: 14 }, { ticker: "BNB", lazer: 15 },
];
const PRICING_PROGRAM = new PublicKey("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
const ER_URL = process.env.MAGIC_ER_RPC_URL ?? "https://devnet.magicblock.app";
const MAX_STALENESS_US = 1_000_000n;
const MAX_CONF_BPS = 100n;

if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not devnet");
const er = new Connection(ER_URL, "processed");
const out: Record<string, any> = { at: new Date().toISOString(), network: "devnet", assets: {}, verifier_txs: [], negative: [] };
const fail = (t: string, why: string) => {
  out.assets[t].certified = false;
  (out.assets[t].failures ??= []).push(why);
};

// ---- trusted signers from the official storage account
const storage = await conn.getAccountInfo(PYTH_STORAGE);
if (!storage || !storage.owner.equals(PYTH_PROGRAM)) throw new Error("Pyth storage missing or not owned by the verifier");
const sd = storage.data;
const treasury = new PublicKey(sd.subarray(8 + 32, 8 + 64));
const fee = sd.readBigUInt64LE(8 + 64);
const nSigners = sd[8 + 72]!;
const signers: { pubkey: string; expiresAt: number }[] = [];
for (let i = 0; i < nSigners; i++) {
  const o = 8 + 73 + i * 40;
  signers.push({ pubkey: new PublicKey(sd.subarray(o, o + 32)).toBase58(), expiresAt: Number(sd.readBigInt64LE(o + 32)) });
}
const nowS = Math.floor(Date.now() / 1000);
out.pyth = { verifier: PYTH_PROGRAM.toBase58(), storage: PYTH_STORAGE.toBase58(), treasury: treasury.toBase58(), fee_lamports: fee.toString(), trusted_signers: signers };

// ---- 1. ER feeds
for (const a of ASSETS) {
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from("price_feed"), Buffer.from("pyth-lazer"), Buffer.from(String(a.lazer))], PRICING_PROGRAM);
  const r: any = (out.assets[a.ticker] = { lazer_feed_id: a.lazer, er_feed: pda.toBase58(), er_feed_owner: PRICING_PROGRAM.toBase58(), certified: true });
  const i1 = await er.getAccountInfo(pda);
  if (!i1) {
    fail(a.ticker, "ER feed account missing");
    continue;
  }
  if (!i1.owner.equals(PRICING_PROGRAM)) fail(a.ticker, `ER owner ${i1.owner.toBase58()}`);
  let u1;
  try {
    u1 = decodeErFeed(i1.data);
  } catch (e) {
    fail(a.ticker, `ER layout: ${(e as Error).message}`);
    continue;
  }
  if (!new PublicKey(u1.feedId).equals(pda)) fail(a.ticker, "embedded feed id != address");
  if (u1.price <= 0n) fail(a.ticker, "non-positive ER price");
  await sleep(2000);
  const u2 = decodeErFeed((await er.getAccountInfo(pda))!.data);
  r.er = { price: u2.price.toString(), slot_advance_2s: (u2.postedSlot - u1.postedSlot).toString(), price_changed: u2.price !== u1.price };
  if (u2.postedSlot <= u1.postedSlot) fail(a.ticker, "ER feed did not update in 2 s");
}

// ---- 2/3. Pyth exact-time signed snapshot (all six feeds in one payload)
async function signed(tsUs: bigint, feeds: number[]) {
  const res = await fetch("https://pyth-lazer.dourolabs.app/v1/price", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.PYTH_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      channel: "fixed_rate@200ms", formats: ["solana"], properties: ["price", "exponent", "confidence", "feedUpdateTimestamp"],
      timestamp: Number(tsUs), priceFeedIds: feeds, ignoreInvalidFeeds: false, jsonBinaryEncoding: "base64", parsed: true,
    }),
  });
  if (!res.ok) throw new Error(`Pyth HTTP ${res.status}`);
  const b: any = await res.json();
  return { message: Buffer.from(b.solana.data, "base64"), parsed: b.parsed };
}
const tsUs = BigInt(Math.floor((Date.now() / 1000 - 60) / 18) * 18) * 1_000_000n;
const all = await signed(tsUs, ASSETS.map((a) => a.lazer));
const sig = all.message.subarray(4, 68), pub = all.message.subarray(68, 100), size = all.message.readUInt16LE(100);
const payload = all.message.subarray(102, 102 + size);
const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]);
const sigOk = verify(null, payload, createPublicKey({ key: spki, format: "der", type: "spki" }), sig);
const signerB58 = new PublicKey(pub).toBase58();
const trusted = signers.find((s) => s.pubkey === signerB58);
out.signed_snapshot = {
  timestamp_us: tsUs.toString(), payload_sha256: createHash("sha256").update(payload).digest("hex"), bytes: all.message.length,
  signer: signerB58, ed25519_valid: sigOk, signer_trusted: !!trusted && trusted.expiresAt > nowS,
};
if (!sigOk || !trusted || trusted.expiresAt <= nowS) throw new Error("signed payload not from a trusted, valid signer");
if (BigInt(all.parsed.timestampUs) !== tsUs) throw new Error("payload timestamp != requested");
for (const a of ASSETS) {
  const f = all.parsed.priceFeeds.find((x: any) => x.priceFeedId === a.lazer);
  const r = out.assets[a.ticker];
  if (!f) {
    fail(a.ticker, "feed missing from signed snapshot");
    continue;
  }
  const price = BigInt(f.price), conf = BigInt(f.confidence), upd = BigInt(f.feedUpdateTimestamp);
  r.pyth = { price: f.price, exponent: f.exponent, confidence: String(f.confidence), feed_update_us: String(f.feedUpdateTimestamp) };
  r.pyth.conf_bps = Number((conf * 10_000n) / price);
  r.pyth.staleness_us = (tsUs - upd).toString();
  if (f.exponent !== -8) fail(a.ticker, `exponent ${f.exponent}`);
  if (price <= 0n) fail(a.ticker, "non-positive price");
  if (upd > tsUs || tsUs - upd > MAX_STALENESS_US) fail(a.ticker, "stale per-feed update");
  if (conf * 10_000n > price * MAX_CONF_BPS) fail(a.ticker, "confidence above 1%");
  // 5. same market as the live feed: ER vs Pyth within 0.5%
  if (r.er) {
    const erp = BigInt(r.er.price);
    const diffBps = Number(((erp > price ? erp - price : price - erp) * 10_000n) / price);
    r.live_vs_settlement_bps = diffBps;
    if (diffBps > 50) fail(a.ticker, `ER live price differs from Pyth by ${diffBps} bps`);
  }
}

// ---- 4. official verifier accepts the bytes, every feed covered
const disc = createHash("sha256").update("global:verify_message").digest().subarray(0, 8);
function verifyIx(message: Buffer) {
  const data = Buffer.alloc(8 + 4 + message.length + 2 + 1);
  disc.copy(data, 0);
  data.writeUInt32LE(message.length, 8);
  message.copy(data, 12);
  data.writeUInt16LE(0, 12 + message.length); // ed25519 ix index
  data.writeUInt8(0, 14 + message.length); // signature index
  return new TransactionInstruction({
    programId: PYTH_PROGRAM,
    keys: [
      { pubkey: operator.publicKey, isSigner: true, isWritable: true },
      { pubkey: PYTH_STORAGE, isSigner: false, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    ],
    data,
  });
}
const tx = (message: Buffer) =>
  new Transaction().add(ed25519Ix(message, 1), verifyIx(message), ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }));
for (const pair of [[1, 2], [6, 13], [14, 15]]) {
  const s = await signed(tsUs, pair);
  const t = tx(s.message);
  const signature = await sendAndConfirmTransaction(conn, t, [operator], { commitment: "confirmed" });
  const meta = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  out.verifier_txs.push({ feeds: pair, signature, compute_units: meta?.meta?.computeUnitsConsumed, tx_bytes: t.serialize().length });
  for (const id of pair) {
    const a = ASSETS.find((x) => x.lazer === id)!;
    out.assets[a.ticker].verifier_signature = signature;
  }
}
// Tampered payload (one byte of the price area flipped): the verifier must reject.
const tampered = Buffer.from(all.message);
const at = tampered.length - 3;
tampered.writeUInt8(tampered.readUInt8(at) ^ 0x01, at);
const sim = await conn.simulateTransaction(tx(tampered), [operator]);
out.negative.push({ case: "tampered_payload", rejected: sim.value.err !== null, err: JSON.stringify(sim.value.err) });
if (sim.value.err === null) throw new Error("verifier accepted a tampered payload");

out.summary = {
  certified: ASSETS.filter((a) => out.assets[a.ticker].certified).map((a) => a.ticker),
  not_certified: ASSETS.filter((a) => !out.assets[a.ticker].certified).map((a) => a.ticker),
};
mkdirSync(new URL("docs/verification/", root), { recursive: true });
writeFileSync(new URL("docs/verification/assets.json", root), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out.summary), "verifier txs:", out.verifier_txs.map((t: any) => t.signature).join(" "));

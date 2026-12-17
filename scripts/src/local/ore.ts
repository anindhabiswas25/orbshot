// Local ORE crank (ORB-QA-003 Track B). LAB-ONLY.
//
// Runs official ORE rounds on the local base layer with the byte-exact
// mainnet ORE program, as mainnet's bots and crank do: the first deploy of
// a round starts its 300-slot window, and after the window plus the
// intermission the crank reveals the entropy var and calls ORE's own Reset.
// Controlled inputs (labelled): the entropy var is written directly with a
// fresh commitment for each round and a reveal whose winning square is
// sha256("local-ore" | round id) mod 25 (avoiding the motherlode trigger,
// as the LiteSVM harness does).

import { createHash } from "node:crypto";
import bs58 from "bs58";
const bs58encode = (b: Uint8Array) => bs58.encode(b);
import { Connection, type Keypair, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";
import { EXT, ore, ORE_LAYOUT } from "@orbshot/sdk/v2";
import { BASE_RPC, setAccount } from "./env.ts";

const U64_MAX = (1n << 64n) - 1n;
const ROUND_LEN = 952;
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const MINT_PROGRAM = new PublicKey("mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx");
const MINT_AUTHORITY = new PublicKey("BiN8KJqtGanTmHzgTyJA3ALwLaqygt5KzRydH7gX5rf4");
const FEE_COLLECTOR = new PublicKey("DyB4Kv6V613gp2LWQTq1dwDYHGKuUEoDHnCouGUtxFiX");

const conn = () => new Connection(BASE_RPC, "confirmed");

export async function board(c = conn()) {
  const a = await c.getAccountInfo(EXT.oreBoard, "confirmed");
  const d = Buffer.from(a!.data);
  return { roundId: d.readBigUInt64LE(8), startSlot: d.readBigUInt64LE(16), endSlot: d.readBigUInt64LE(24) };
}

async function patch(key: PublicKey, f: (d: Buffer) => void, c = conn()) {
  const a = (await c.getAccountInfo(key, "confirmed"))!;
  const d = Buffer.from(a.data);
  f(d);
  await setAccount(BASE_RPC, key, { lamports: a.lamports, data: d, owner: a.owner });
}

/** Fresh entropy commitment for the next round (unrevealed). */
async function freshVar() {
  await patch(EXT.oreVar, (d) => {
    d.fill(1, 112, 144);
    d.fill(2, 144, 176);
    d.fill(3, 176, 208);
    // The mainnet snapshot's start_at/end_at are mainnet slots; the local
    // chain starts at slot 0, so the var is made ready for the next round now.
    d.writeBigUInt64LE(0n, 224);
    d.writeBigUInt64LE(0n, 232);
  });
}

/** Board at the start of official round K (the mainnet snapshot's id), waiting for its first deploy. */
export async function freshBoard(crank: PublicKey) {
  const c = conn();
  // The mint authority records the last mint as a mainnet slot; the local
  // chain starts near 0, so ORE's 150-slot mint spacing is measured from 0.
  await patch(MINT_AUTHORITY, (d) => d.writeBigUInt64LE(0n, 8), c);
  const b = await board(c);
  await patch(EXT.oreBoard, (d) => {
    d.writeBigUInt64LE(0n, 16);
    d.writeBigUInt64LE(U64_MAX, 24);
  }, c);
  const r = Buffer.alloc(ROUND_LEN);
  r[0] = 109;
  r.writeBigUInt64LE(b.roundId, 8);
  r.writeBigUInt64LE(U64_MAX, 648);
  crank.toBuffer().copy(r, 664);
  const rent = await c.getMinimumBalanceForRentExemption(ROUND_LEN);
  await setAccount(BASE_RPC, ore.round(b.roundId), { lamports: rent, data: r, owner: EXT.ore });
  await freshVar();
}

export const winningSquare = (k: bigint) => createHash("sha256").update(`local-ore|${k}`).digest().readBigUInt64LE(0) % 25n;

const rev64 = (x: bigint) => {
  let r = 0n;
  for (let i = 0; i < 64; i++) r = (r << 1n) | ((x >> BigInt(i)) & 1n);
  return r;
};

/** Reveal the controlled value for round K (same construction as the LiteSVM harness). */
async function reveal(k: bigint) {
  let r1 = winningSquare(k) + 25n * 7_919n;
  while (rev64(r1) % 500n === 0n) r1 += 25n;
  const value = Buffer.alloc(32);
  value.writeBigUInt64LE(r1, 0);
  await patch(EXT.oreVar, (d) => {
    d.fill(7, 112, 144);
    d.fill(9, 144, 176);
    value.copy(d, 176);
  });
}

const miner = (authority: PublicKey) => ore.miner(authority);

function deployIx(authority: PublicKey, roundId: bigint, amount: bigint, mask: number) {
  const data = Buffer.alloc(13);
  data[0] = 6;
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt32LE(mask, 9);
  const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  return new TransactionInstruction({
    programId: EXT.ore,
    keys: [{ pubkey: authority, isSigner: true, isWritable: true }, w(authority), w(ore.automation(authority)), w(EXT.oreBoard), r(EXT.oreConfig), w(miner(authority)), w(ore.round(roundId)), w(EXT.oreTreasury), r(EXT.system), r(EXT.ore), w(EXT.oreVar), r(EXT.oreEntropy)],
    data,
  });
}

function checkpointIx(authority: PublicKey, roundId: bigint) {
  const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  return new TransactionInstruction({
    programId: EXT.ore,
    keys: [{ pubkey: authority, isSigner: true, isWritable: true }, w(authority), r(ore.automation(authority)), r(EXT.oreBoard), w(miner(authority)), w(ore.round(roundId)), w(EXT.oreTreasury), r(EXT.system)],
    data: Buffer.from([2]),
  });
}

export function resetIx(payer: PublicKey, roundId: bigint, topMiner: PublicKey) {
  const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  return new TransactionInstruction({
    programId: EXT.ore,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true }, w(EXT.oreBoard), r(EXT.oreConfig), w(FEE_COLLECTOR), w(EXT.oreMint), w(ore.round(roundId)), w(ore.round(roundId + 1n)), r(topMiner),
      w(EXT.oreTreasury), w(EXT.oreTreasuryAta), r(EXT.system), r(TOKEN), r(EXT.ore), r(SYSVAR_SLOT_HASHES_PUBKEY), w(EXT.oreVar), r(EXT.oreEntropy), w(MINT_AUTHORITY), r(MINT_PROGRAM),
    ],
    data: Buffer.from([9]),
  });
}

async function send(c: Connection, payer: Keypair, ix: TransactionInstruction) {
  const tx = new Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await c.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(payer);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await c.confirmTransaction(sig, "confirmed");
  return sig;
}

export interface CrankState {
  paused: boolean;
  rounds: { id: string; winning_square: string; start_slot: string; end_slot: string; reset_sig: string }[];
  lastError: string | null;
}

/** One crank step: start an idle round, or finish an ended one. */
export async function crankStep(crank: Keypair, st: CrankState, log: (o: object) => void) {
  if (st.paused) return;
  const c = conn();
  const b = await board(c);
  const slot = BigInt(await c.getSlot("confirmed"));
  if (b.endSlot === U64_MAX) {
    // Start the official round: a small real deploy, as mainnet bots do,
    // after checkpointing the crank's previous round (ORE requires it).
    const m = await c.getAccountInfo(miner(crank.publicKey), "confirmed");
    if (m) {
      const d = Buffer.from(m.data);
      const last = d.readBigUInt64LE(ORE_LAYOUT.miner.roundId);
      if (d.readBigUInt64LE(ORE_LAYOUT.miner.checkpointId) < last) await send(c, crank, checkpointIx(crank.publicKey, last));
    }
    const sig = await send(c, crank, deployIx(crank.publicKey, b.roundId, 10_000n, 1));
    const nb = await board(c);
    log({ step: "ore_round_started", round: b.roundId.toString(), start_slot: nb.startSlot.toString(), end_slot: nb.endSlot.toString(), sig });
    return;
  }
  if (slot <= b.endSlot + 61n) return;
  await reveal(b.roundId);
  // ORE samples the top miner itself during reset and, when the winning square
  // has deployments, requires that miner's account. Find it the way a reset bot
  // would: every miner account in this round, first one whose reset simulates.
  const L = ORE_LAYOUT.miner;
  const roundBytes = Buffer.alloc(8);
  roundBytes.writeBigUInt64LE(b.roundId);
  const inRound = await c.getProgramAccounts(EXT.ore, { commitment: "confirmed", filters: [{ dataSize: L.len }, { memcmp: { offset: L.roundId, bytes: bs58encode(roundBytes) } }] });
  const cands = [miner(crank.publicKey), ...inRound.map((m) => m.pubkey).filter((k) => !k.equals(miner(crank.publicKey)))];
  let lastErr = "";
  for (const cand of cands) {
    const tx = new Transaction().add(resetIx(crank.publicKey, b.roundId, cand));
    tx.feePayer = crank.publicKey;
    tx.recentBlockhash = (await c.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(crank);
    const sim = await c.simulateTransaction(tx);
    if (sim.value.err) {
      lastErr = (sim.value.logs ?? []).filter((l) => /panicked|invalid|Error|failed/i.test(l)).slice(-3).join(" / ") || JSON.stringify(sim.value.err);
      continue;
    }
    try {
      const sig = await send(c, crank, resetIx(crank.publicKey, b.roundId, cand));
      await freshVar();
      st.rounds.push({ id: b.roundId.toString(), winning_square: winningSquare(b.roundId).toString(), start_slot: b.startSlot.toString(), end_slot: b.endSlot.toString(), reset_sig: sig });
      if (st.rounds.length > 500) st.rounds.shift();
      log({ step: "ore_round_reset", round: b.roundId.toString(), winning_square: winningSquare(b.roundId).toString(), top_miner: cand.toBase58(), candidates: cands.length, sig });
      return;
    } catch (e) {
      lastErr = (e as Error).message.slice(0, 400);
    }
  }
  throw new Error(`ORE reset failed for round ${b.roundId}: ${lastErr}`);
}


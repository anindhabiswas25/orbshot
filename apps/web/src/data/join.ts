// Join review (ORB-UX-001 §6). Before the one wallet prompt, the app
// rebuilds the expected join transaction from the quote with the SDK and
// requires the API's unsigned template to be byte-identical instruction by
// instruction: program, accounts (vault = recipient, entry, rules), cluster,
// round, seat, package, nonce, rules hash, ORE round (board), deadline,
// maximum debit and session key are all inside that comparison.
import { PublicKey, Transaction } from "@solana/web3.js";
import { CoreIx, fromHex, GRANT_LEN, type Grant, type Quote } from "@orbshot/sdk/v2";
import type { JoinTemplate } from "./api.ts";
import { unb64 } from "./api.ts";

export const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111";

export interface ReviewContext {
  wallet: string;
  genesis: string;
  programId: string;
  rulesHash: string;
  admissionSigner: string;
  offer: { offer_id: string; round_id: string; seat: number; expires_at: string };
  extras: number;
  sessionSigner: string;
  arena: number;
  setupCapMax: bigint;
}

/** Problems with the quote itself (empty = acceptable). */
export function checkQuote(q: Quote, c: ReviewContext): string[] {
  const p: string[] = [];
  const eq = (name: string, a: unknown, b: unknown) => {
    if (String(a) !== String(b)) p.push(`${name}: quoted ${String(a)}, expected ${String(b)}`);
  };
  eq("cluster", q.cluster, c.genesis);
  eq("program", q.program_id, c.programId);
  eq("wallet", q.wallet, c.wallet);
  eq("fee payer", q.fee_payer, c.wallet);
  eq("round", q.round_id, c.offer.round_id);
  eq("seat", q.seat, c.offer.seat);
  eq("offer", q.offer_id, c.offer.offer_id);
  eq("package", q.extra_picks, c.extras);
  eq("rules", q.rules_hash, c.rulesHash);
  eq("session key", q.session_signer, c.sessionSigner);
  eq("platform fee", q.orbshot_fee_lamports, "0");
  if (BigInt(q.setup_cap_lamports) > c.setupCapMax) p.push(`setup ${q.setup_cap_lamports} exceeds the rules cap ${c.setupCapMax}`);
  if (BigInt(q.grant_max_debit_lamports) > BigInt(q.max_wallet_debit_lamports)) p.push("signed debit cap above the disclosed maximum");
  if (Number(q.expires_at_unix_s) * 1000 > Date.parse(c.offer.expires_at) + 1000) p.push("quote outlives the offer");
  return p;
}

/** Decode the inline grant from an Ed25519 precompile instruction. */
export function grantFromEd25519(data: Uint8Array): { pubkey: Uint8Array; signature: Uint8Array; message: Uint8Array } | null {
  if (data.length < 16 || data[0] !== 1) return null;
  const u16 = (o: number) => data[o]! | (data[o + 1]! << 8);
  const sigOff = u16(2), pkOff = u16(6), msgOff = u16(10), msgLen = u16(12);
  if (u16(4) !== 0xffff || u16(8) !== 0xffff || u16(14) !== 0xffff) return null;
  if (msgLen !== GRANT_LEN || msgOff + msgLen > data.length) return null;
  return { pubkey: data.slice(pkOff, pkOff + 32), signature: data.slice(sigOff, sigOff + 64), message: data.slice(msgOff, msgOff + msgLen) };
}

/** Problems with the template (empty = byte-identical to the expected join). */
export function checkJoinTemplate(tpl: JoinTemplate, q: Quote, c: ReviewContext): { problems: string[]; tx: Transaction | null } {
  const p: string[] = [];
  let tx: Transaction;
  try {
    tx = Transaction.from(unb64(tpl.transaction));
  } catch {
    return { problems: ["unreadable transaction"], tx: null };
  }
  if (tx.feePayer?.toBase58() !== c.wallet) p.push("fee payer is not your wallet");
  if (tpl.decoded.instruction !== "join_round" || tpl.decoded.program !== c.programId) p.push("not a join_round for the pinned program");
  if (tx.instructions.length !== 2) p.push(`expected 2 instructions, found ${tx.instructions.length}`);
  const ed = tx.instructions.find((i) => i.programId.toBase58() === ED25519_PROGRAM);
  const g = ed ? grantFromEd25519(Uint8Array.from(ed.data)) : null;
  if (!g) return { problems: [...p, "admission grant missing or malformed"], tx };
  if (new PublicKey(g.pubkey).toBase58() !== c.admissionSigner) p.push("grant is not signed by the configured admission key");
  const grant: Grant = {
    programId: new PublicKey(c.programId).toBytes(), cluster: new PublicKey(c.genesis).toBytes(), arena: c.arena, roundId: BigInt(q.round_id),
    officialRound: BigInt(q.official_round_id), wallet: new PublicKey(c.wallet).toBytes(), seat: q.seat, extras: q.extra_picks, nonce: BigInt(q.grant_nonce),
    expiresAt: BigInt(q.expires_at_unix_s), rulesHash: fromHex(q.rules_hash), maxDebit: BigInt(q.grant_max_debit_lamports),
    sessionSigner: new PublicKey(c.sessionSigner).toBytes(),
  };
  const want = new CoreIx(new PublicKey(c.programId)).join(grant, g.signature, g.pubkey, 0);
  if (want.length !== tx.instructions.length) return { problems: [...p, "instruction count differs from the expected join"], tx };
  want.forEach((w, i) => {
    const got = tx.instructions[i]!;
    if (!got.programId.equals(w.programId)) p.push(`instruction ${i}: program differs`);
    if (got.keys.length !== w.keys.length || got.keys.some((k, j) => !k.pubkey.equals(w.keys[j]!.pubkey) || k.isSigner !== w.keys[j]!.isSigner || k.isWritable !== w.keys[j]!.isWritable)) p.push(`instruction ${i}: accounts differ`);
    if (!bytesEqual(Uint8Array.from(got.data), Uint8Array.from(w.data))) p.push(`instruction ${i}: data differs (grant, package, nonce, deadline or debit)`);
  });
  if (tpl.decoded.max_wallet_debit_lamports !== q.max_wallet_debit_lamports || tpl.decoded.grant_max_debit_lamports !== q.grant_max_debit_lamports) p.push("template debit differs from the quote");
  return { problems: p, tx };
}

function bytesEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

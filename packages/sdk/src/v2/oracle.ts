// Pyth Pro (Lazer) settlement evidence for orbshot-core: the Ed25519
// precompile instruction that verifies a Solana-format signed update, and
// the [precompile, submit_snapshot] pair. Byte-for-byte equal to
// pyth_lazer_solana_contract::{Ed25519SignatureOffsets::new, ed25519_program_args}
// (asserted against the SBF e2e transcript in test/v2.transcript.test.ts).
//
// Solana-format message: magic u32 | signature [64] | pubkey [32] | size u16 | payload.

import { Ed25519Program, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { hashv } from "./bytes.ts";
import type { CoreIx } from "./instructions.ts";

/** submit_snapshot data = tag u8 | kind u8 | ed_index u16 | len u16 | message. */
export const SNAPSHOT_MESSAGE_OFFSET = 6;

const MAGIC_LEN = 4, SIGNATURE_LEN = 64, PUBKEY_LEN = 32, SIZE_LEN = 2;

/** Ed25519 precompile args for one Pyth signature carried inside instruction `ixIndex` at `startingOffset`. */
export function pythEd25519Ix(message: Uint8Array, ixIndex: number, startingOffset = SNAPSHOT_MESSAGE_OFFSET): TransactionInstruction {
  if (message.length < MAGIC_LEN + SIGNATURE_LEN + PUBKEY_LEN + SIZE_LEN) throw new Error("pyth message too short");
  const signatureOffset = startingOffset + MAGIC_LEN;
  const publicKeyOffset = signatureOffset + SIGNATURE_LEN;
  const sizeOffset = publicKeyOffset + PUBKEY_LEN;
  const messageDataOffset = sizeOffset + SIZE_LEN;
  const rel = sizeOffset - startingOffset;
  const messageDataSize = message[rel]! | (message[rel + 1]! << 8);
  if (rel + SIZE_LEN + messageDataSize !== message.length) throw new Error("pyth message length mismatch");
  const data = new Uint8Array(16);
  const v = new DataView(data.buffer);
  data[0] = 1; // one signature, then one padding byte
  [signatureOffset, ixIndex, publicKeyOffset, ixIndex, messageDataOffset, messageDataSize, ixIndex].forEach((x, i) => v.setUint16(2 + 2 * i, x, true));
  return new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data: Buffer.from(data) });
}

/** The signer key and payload inside a Solana-format Pyth message. */
export function parsePythMessage(message: Uint8Array) {
  const signer = new PublicKey(message.slice(MAGIC_LEN + SIGNATURE_LEN, MAGIC_LEN + SIGNATURE_LEN + PUBKEY_LEN));
  const at = MAGIC_LEN + SIGNATURE_LEN + PUBKEY_LEN;
  const size = message[at]! | (message[at + 1]! << 8);
  const payload = message.slice(at + SIZE_LEN, at + SIZE_LEN + size);
  return { signer, payload, payloadHash: hashv(payload) };
}

/** [Ed25519 precompile (index 0), submit_snapshot (index 1)] for one boundary. */
export function snapshotInstructions(
  ix: CoreIx,
  p: { payer: PublicKey; roundId: bigint; rulesHash: Uint8Array; kind: 0 | 1; message: Uint8Array; pythTreasury: PublicKey },
): TransactionInstruction[] {
  return [pythEd25519Ix(p.message, 1), ix.submitSnapshot({ ...p, edIndex: 0 })];
}

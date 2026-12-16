// Wallet-bound admission grant (crates/orbshot-spec/src/grant.rs). The queue
// service signs these exact 219 bytes with the Config's admission key; the
// join transaction carries an Ed25519 precompile instruction over them with
// every instruction index set to u16::MAX (data inline).

import { bytes32, concat, i64, u16, u64, utf8 } from "./bytes.ts";

export const GRANT_LEN = 219;

export interface Grant {
  programId: Uint8Array;
  cluster: Uint8Array;
  arena: number;
  roundId: bigint;
  officialRound: bigint;
  wallet: Uint8Array;
  seat: number;
  extras: number;
  nonce: bigint;
  expiresAt: bigint;
  rulesHash: Uint8Array;
  maxDebit: bigint;
  sessionSigner: Uint8Array;
}

export function encodeGrant(g: Grant): Uint8Array {
  const b = concat(
    utf8("orbshot:grant:v2"),
    bytes32(g.programId, "program"),
    bytes32(g.cluster, "cluster"),
    Uint8Array.of(g.arena),
    u64(g.roundId),
    u64(g.officialRound),
    bytes32(g.wallet, "wallet"),
    Uint8Array.of(g.seat, g.extras),
    u64(g.nonce),
    i64(g.expiresAt),
    bytes32(g.rulesHash, "rules hash"),
    u64(g.maxDebit),
    bytes32(g.sessionSigner, "session signer"),
  );
  if (b.length !== GRANT_LEN) throw new Error("grant length");
  return b;
}

/** Ed25519 precompile data verifying `signature` by `pubkey` over `message`, all inline. */
export function ed25519InlineData(pubkey: Uint8Array, signature: Uint8Array, message: Uint8Array): Uint8Array {
  if (pubkey.length !== 32 || signature.length !== 64) throw new RangeError("ed25519 key/signature length");
  const SELF = 0xffff;
  return concat(Uint8Array.of(1, 0), ...[48, SELF, 16, SELF, 112, message.length, SELF].map(u16), pubkey, signature, message);
}

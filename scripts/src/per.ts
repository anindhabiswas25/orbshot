// PER (TEE endpoint) helpers shared by the devnet gates.
import { Connection, type Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { getAuthToken } from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import { errorName as sdkErrorName } from "@orbshot/sdk";
import { sleep } from "./devnet.ts";

export const TEE_RPC = process.env.MAGIC_TEE_RPC_URL?.replace(/\/$/, "") ?? "https://devnet-tee.magicblock.app";

export async function teeConnection(kp: Keypair): Promise<Connection> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { token } = await getAuthToken(TEE_RPC, kp.publicKey, (msg: Uint8Array) =>
        Promise.resolve(nacl.sign.detached(msg, kp.secretKey)),
      );
      return new Connection(`${TEE_RPC}?token=${token}`, "confirmed");
    } catch (e) {
      if (attempt >= 3) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

export async function sendEr(er: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  tx.recentBlockhash = (await er.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const sig = await er.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const res = await er.confirmTransaction(sig, "confirmed");
  if (res.value.err) {
    const custom = (res.value.err as { InstructionError?: [number, { Custom?: number }] }).InstructionError?.[1]?.Custom;
    const name = custom === undefined ? undefined : sdkErrorName(custom);
    throw Object.assign(new Error(`Error Code: ${name ?? JSON.stringify(res.value.err)}`), { sig });
  }
  return sig;
}

export async function perClock(er: Connection): Promise<number | null> {
  return er.getBlockTime(await er.getSlot("confirmed")).catch(() => null);
}

/** Waits for the PER clock (the one replace/seal checks) to reach `unix`. */
export async function waitPer(er: Connection, unix: number, label: string) {
  for (let i = 0; i < 60; i++) {
    const now = await perClock(er);
    if (now !== null && now >= unix) return;
    if (i % 4 === 0) console.log(`  waiting for PER ${label} (PER clock ${now})`);
    await sleep(500);
  }
  throw new Error(`PER clock did not reach ${label}`);
}


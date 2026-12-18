// A failed PER edit must be retried as a NEW transaction (Track B finding:
// the same blockhash + revision + signer re-sent identical bytes, which the
// PER reports as the earlier WrongPhase failure until the lock).
import { describe, expect, it, vi } from "vitest";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { BLOCKHASH_MAX_AGE_MS, PerClient, sessionSigner } from "../src/data/per.ts";

function fakeConn(failFirst: number) {
  let slot = 0;
  const sent: { sig: string; blockhash: string }[] = [];
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: bs58.encode(Buffer.alloc(32, 1 + Math.floor(slot++ / 3))), lastValidBlockHeight: 100 }),
    sendRawTransaction: async (raw: Uint8Array) => {
      const tx = Transaction.from(raw);
      const sig = bs58.encode(tx.signature!);
      sent.push({ sig, blockhash: tx.recentBlockhash! });
      return sig;
    },
    getSignatureStatuses: async ([sig]: string[]) => {
      const i = sent.findIndex((x) => x.sig === sig);
      return { value: [i < failFirst ? { err: { InstructionError: [0, { Custom: 6005 }] }, confirmationStatus: "confirmed" } : { err: null, confirmationStatus: "confirmed" }] };
    },
  };
  return { conn, sent };
}

describe("PerClient.replace retry", () => {
  it("never re-sends the bytes of a failed attempt", async () => {
    const { conn, sent } = fakeConn(1);
    const per = new PerClient("http://per", new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N"), conn as never);
    const signer = sessionSigner(Keypair.generate());
    const p = { roundId: 7n, owner: Keypair.generate().publicKey, revision: 1, market: [10, 20], extras: [] };
    await expect(per.replace(signer, p)).rejects.toThrow();
    const ok = await per.replace(signer, p);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.blockhash).not.toBe(sent[0]!.blockhash);
    expect(ok.sig).not.toBe(sent[0]!.sig);
  });

  it("reuses a cached blockhash while edits succeed", async () => {
    const { conn, sent } = fakeConn(0);
    const per = new PerClient("http://per", new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N"), conn as never);
    const signer = sessionSigner(Keypair.generate());
    const owner = Keypair.generate().publicKey;
    await per.replace(signer, { roundId: 7n, owner, revision: 1, market: [10], extras: [] });
    await per.replace(signer, { roundId: 7n, owner, revision: 2, market: [11], extras: [] });
    expect(sent[1]!.blockhash).toBe(sent[0]!.blockhash);
  });
});

describe("PerClient blockhash age", () => {
  it("refreshes a blockhash older than the PER validity margin", async () => {
    const { conn, sent } = fakeConn(0);
    const per = new PerClient("http://per", new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N"), conn as never);
    const signer = sessionSigner(Keypair.generate());
    const owner = Keypair.generate().publicKey;
    let clock = 1_000;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      await per.replace(signer, { roundId: 7n, owner, revision: 1, market: [10], extras: [] });
      clock += BLOCKHASH_MAX_AGE_MS + 1;
      // fakeConn hands out a new blockhash every third request
      await conn.getLatestBlockhash();
      await conn.getLatestBlockhash();
      await per.replace(signer, { roundId: 7n, owner, revision: 2, market: [11], extras: [] });
    } finally {
      spy.mockRestore();
    }
    expect(sent[1]!.blockhash).not.toBe(sent[0]!.blockhash);
  });
});

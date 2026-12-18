// Private edits on the MagicBlock Private Ephemeral Rollup (ORB-UX-001 §5,
// SDK contract step 5–6). Picks never go through the Orbshot API.
//
// * The session key is generated in memory per round, bound into the signed
//   grant (round-scoped, replace_selection only) and is lost on refresh.
//   It is never written to storage.
// * The session key gets its own PER token (no wallet prompt).
// * Owner read-back needs a PER token signed by the wallet (an
//   authentication signature, held in memory for the page's lifetime).
// * After a refresh, the owner may edit by signing each edit with the wallet
//   (the program accepts the owner as signer). That is offered explicitly,
//   never automatically.
import bs58 from "bs58";
import nacl from "tweetnacl";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CoreIx, CorePdas, canonicalSelection, decodeShot, programErrorName } from "@orbshot/sdk/v2";

export class PerError extends Error {
  constructor(readonly code: string, readonly sig: string | null, message: string) {
    super(message);
  }
}

/** Same protocol as @magicblock-labs/ephemeral-rollups-sdk getAuthToken (pinned 0.18.2), without its Node dependencies. */
export async function perToken(per: string, pubkey: PublicKey, sign: (m: Uint8Array) => Promise<Uint8Array>): Promise<{ token: string; expiresAt: number }> {
  const ch = await fetch(`${per}/auth/challenge?${new URLSearchParams({ pubkey: pubkey.toBase58() })}`, { signal: AbortSignal.timeout(8000) });
  const { challenge, error } = (await ch.json()) as { challenge?: string; error?: string };
  if (error) throw new Error(`PER challenge: ${error}`);
  if (!challenge) throw new Error("PER challenge missing");
  const sig = await sign(new TextEncoder().encode(challenge));
  const res = await fetch(`${per}/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pubkey: pubkey.toBase58(), challenge, signature: bs58.encode(sig) }), signal: AbortSignal.timeout(8000),
  });
  const j = (await res.json()) as { token?: string; expiresAt?: number; error?: string };
  if (res.status !== 200 || !j.token) throw new Error(`PER login: ${j.error ?? res.status}`);
  return { token: j.token, expiresAt: j.expiresAt ?? Date.now() + 30 * 86400_000 };
}

export function perConnection(per: string, token: string | null) {
  return new Connection(token ? `${per}?token=${token}` : per, { commitment: "confirmed", disableRetryOnRateLimit: true });
}

export function errName(err: unknown): string {
  const ie = (err as { InstructionError?: [number, unknown] })?.InstructionError;
  const c = (ie?.[1] as { Custom?: number })?.Custom;
  if (c !== undefined) return programErrorName(c) ?? `Custom(${c})`;
  return JSON.stringify(err);
}

export interface EditSigner {
  publicKey: PublicKey;
  /** Session: local keypair (no prompt). Owner: wallet signTransaction (one prompt per edit). */
  sign(tx: Transaction): Promise<Transaction>;
}

export function sessionSigner(k: Keypair): EditSigner {
  return { publicKey: k.publicKey, sign: async (tx) => (tx.sign(k), tx) };
}

/** Longest a PER blockhash is reused (its validity on the PER is ~9 s). */
export const BLOCKHASH_MAX_AGE_MS = 2_000;

export class PerClient {
  private ix: CoreIx;
  private pdas: CorePdas;
  private bh: { hash: string; height: number; at: number } | null = null;
  /** Blockhash of the last attempt that failed: a retry must not reuse it. */
  private failedHash: string | null = null;
  constructor(readonly per: string, readonly programId: PublicKey, readonly conn: Connection) {
    this.ix = new CoreIx(programId);
    this.pdas = new CorePdas(programId);
  }

  shotAddress(roundId: bigint, owner: PublicKey) {
    return this.pdas.shot(this.pdas.round(roundId), owner);
  }

  /**
   * One edit: replace the whole selection at `revision`. Resolves when the
   * PER confirms; rejects with the program error name (WrongPhase,
   * PicksLocked, RevisionConflict, SessionInvalid, InvalidDelegation…).
   */
  async replace(signer: EditSigner, p: { roundId: bigint; owner: PublicKey; revision: number; market: number[]; extras: number[] }): Promise<{ sig: string; ackMs: number }> {
    const ix = this.ix.replaceSelection({ signer: signer.publicKey, roundId: p.roundId, owner: p.owner, revision: p.revision, selection: canonicalSelection(p.market, p.extras) });
    const t = performance.now();
    // The PER produces ~20 blocks/s and a blockhash is valid for ~180 blocks
    // (~9 s): a longer cache silently drops late-window edits (seen as Timeout
    // at t0+8 s in Track B). Refresh after 2 s.
    if (!this.bh || t - this.bh.at > BLOCKHASH_MAX_AGE_MS) {
      // A retry after a failed attempt (e.g. WrongPhase right at t0 on the PER's
      // clock) must be a NEW transaction: the same blockhash, revision and
      // signer would produce the same signature, which the PER reports as the
      // earlier failure forever. Wait for the next blockhash.
      for (let i = 0; ; i++) {
        const l = await this.conn.getLatestBlockhash("confirmed");
        if (l.blockhash !== this.failedHash || i >= 40) {
          this.bh = { hash: l.blockhash, height: l.lastValidBlockHeight, at: t };
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const tx = await signer.sign(new Transaction({ feePayer: signer.publicKey, blockhash: this.bh.hash, lastValidBlockHeight: this.bh.height }).add(ix));
    const sig = await this.conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    for (;;) {
      const st = (await this.conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) {
        this.failedHash = this.bh?.hash ?? null;
        this.bh = null;
        throw new PerError(errName(st.err), sig, errName(st.err));
      }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return { sig, ackMs: performance.now() - t };
      if (performance.now() - t > 10_000) {
        this.failedHash = this.bh?.hash ?? null;
        this.bh = null;
        throw new PerError("Timeout", sig, "the edit was not confirmed in 10 s");
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Owner-scoped read of the private record (requires the wallet's PER token on this connection). */
  async readShot(roundId: bigint, owner: PublicKey) {
    const a = await this.conn.getAccountInfo(this.shotAddress(roundId, owner), "confirmed");
    if (!a) return null;
    const s = decodeShot(a.data);
    const cells = (xs: number[]) => xs.filter((c) => c !== 255);
    return { revision: s.revision, market: cells(s.market), extras: cells(s.extraCells), sealed: s.sealed, armed: s.armed };
  }
}

/** Ed25519 sign with an in-memory session key (for its PER token). */
export const signWith = (k: Keypair) => async (m: Uint8Array) => nacl.sign.detached(m, k.secretKey);

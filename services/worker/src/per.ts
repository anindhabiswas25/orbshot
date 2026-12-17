// Authenticated TEE (PER) connection for the keeper: PER clock, permission
// checks and ER sends. The keeper is never a permission member, so it can't
// read private records; it only sees whether a permission exists.
import { Connection, type Keypair, PublicKey } from "@solana/web3.js";
import { getAuthToken, permissionPdaFromAccount } from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import { timedFetch } from "./rpc-fetch.ts";

const TOKEN_TTL_MS = 10 * 60_000;

export class Per {
  private conn: Connection | null = null;
  private tokenAt = 0;

  constructor(
    private url: string,
    private keeper: Keypair,
    private permissionProgram: PublicKey,
  ) {}

  async connection(): Promise<Connection> {
    if (this.conn && Date.now() - this.tokenAt < TOKEN_TTL_MS) return this.conn;
    for (let attempt = 0; ; attempt++) {
      try {
        const { token } = await getAuthToken(this.url, this.keeper.publicKey, (m: Uint8Array) =>
          Promise.resolve(nacl.sign.detached(m, this.keeper.secretKey)),
        );
        this.conn = new Connection(`${this.url}?token=${token}`, { commitment: "confirmed", fetch: timedFetch });
        this.tokenAt = Date.now();
        return this.conn;
      } catch (e) {
        if (attempt >= 2) throw e;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }

  /** Forces a fresh token on the next call (e.g. after an auth error). */
  reset() {
    this.conn = null;
  }

  /** PER unix time (the clock replace/seal are judged by), or null. */
  async clock(): Promise<number | null> {
    try {
      const c = await this.connection();
      return await c.getBlockTime(await c.getSlot("confirmed"));
    } catch {
      this.reset();
      return null;
    }
  }

  /** For each record: is its permission present, owned by the permission program and private? */
  async permissions(shots: PublicKey[]): Promise<(boolean | null)[]> {
    if (!shots.length) return [];
    try {
      const c = await this.connection();
      const infos = await c.getMultipleAccountsInfo(shots.map((s) => permissionPdaFromAccount(s)));
      return infos.map((a) => !!a && a.owner.equals(this.permissionProgram) && a.data[34] === 1);
    } catch {
      this.reset();
      return shots.map(() => null);
    }
  }
}

// Chain access for the API. Everything behind `ChainPort` so contract tests
// can run against a fake chain; the real one is read-only (no keys).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { errorName, rulesToWire, type RulesConfigWire } from "@orbshot/sdk";
import { getConfigPda, getRulesPda, IDL, orbshotProgram, PROGRAM_ID, type Network } from "@orbshot/sdk/client";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export interface TxStatus {
  signature: string;
  status: "unknown" | "processed" | "confirmed" | "finalized" | "failed";
  slot: string | null;
  error: string | null;
}

export interface ActiveState {
  activeRound: string | null;
  rulesVersion: number;
  paused: boolean;
}

export interface ChainPort {
  /** Used by the SDK builders: round fetch and blockhash. */
  connection: Connection;
  network: Network;
  programId: PublicKey;
  slot(): Promise<number>;
  /** Base-layer clock (block time of a recent slot), seconds. */
  now(): Promise<number>;
  genesisHash(): Promise<string>;
  rules(version: number): Promise<{ wire: RulesConfigWire; hashHex: string }>;
  active(): Promise<ActiveState>;
  txStatus(signature: string): Promise<TxStatus>;
}

const hex = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b as number[])).toString("hex");

export const IDL_SHA256 = createHash("sha256")
  .update(readFileSync(new URL("../../../packages/sdk/idl/orbshot.json", import.meta.url)))
  .digest("hex");

/** Decoded Anchor RulesConfig (camelCase, BN) to the wire form. */
export function rulesWireFromAccount(r: any): RulesConfigWire {
  return rulesToWire({
    version: r.version,
    programVersion: r.programVersion,
    entryLamports: BigInt(r.entryLamports.toString()),
    minPlayers: r.minPlayers,
    maxPlayers: r.maxPlayers,
    lobbyTimeoutS: r.lobbyTimeoutS,
    prepTimeoutS: r.prepTimeoutS,
    startLeadS: r.startLeadS,
    predictionS: r.predictionS,
    suspenseS: r.suspenseS,
    settlementWindowS: r.settlementWindowS,
    gridCols: r.gridCols,
    gridRows: r.gridRows,
    maxShots: r.maxShots,
    feeBps: r.feeBps,
    channel: r.channel,
    maxStalenessUs: BigInt(r.maxStalenessUs.toString()),
    maxConfBps: r.maxConfBps,
    maxPriceMantissa: BigInt(r.maxPriceMantissa.toString()),
    maxAbsReturnPpb: BigInt(r.maxAbsReturnPpb.toString()),
    assets: r.assets.map((a: any) => ({
      assetId: a.assetId,
      ticker: Buffer.from(a.ticker).toString("ascii").replace(/\0+$/, ""),
      lazerFeedId: a.lazerFeedId,
      exponent: a.exponent,
      cellStepPpb: BigInt(a.cellStepPpb.toString()),
      erFeed: a.erFeed.toBase58(),
      erFeedOwner: a.erFeedOwner.toBase58(),
      profileVersion: a.profileVersion,
    })),
  });
}

export class SolanaChain implements ChainPort {
  readonly connection: Connection;
  readonly network: Network = "devnet";
  readonly programId = PROGRAM_ID;
  private program: any;
  private genesis: string | null = null;
  private rulesCache = new Map<number, { wire: RulesConfigWire; hashHex: string }>();
  private clock = { at: 0, value: 0, slot: 0 };

  constructor(rpcUrl: string) {
    if (/mainnet/i.test(rpcUrl)) throw new Error("refusing a mainnet RPC URL");
    this.connection = new Connection(rpcUrl, "confirmed");
    this.program = orbshotProgram(this.connection);
  }

  async preflight() {
    const g = await this.genesisHash();
    if (g !== DEVNET_GENESIS) throw new Error(`RPC genesis ${g} is not devnet`);
    const info = await this.connection.getAccountInfo(this.programId);
    if (!info?.executable) throw new Error("Orbshot program not executable on this cluster");
    if (IDL.address !== this.programId.toBase58()) throw new Error("IDL address mismatch");
    return { genesis: g, program: this.programId.toBase58(), idl_sha256: IDL_SHA256 };
  }

  async genesisHash() {
    return (this.genesis ??= await this.connection.getGenesisHash());
  }

  /** Slot and block time, cached ~1 s. */
  private async tick() {
    if (Date.now() - this.clock.at > 1000) {
      const slot = await this.connection.getSlot("confirmed");
      const t = await this.connection.getBlockTime(slot).catch(() => null);
      this.clock = { at: Date.now(), value: t ?? Math.floor(Date.now() / 1000), slot };
    }
    return this.clock;
  }
  async slot() {
    return (await this.tick()).slot;
  }
  async now() {
    const c = await this.tick();
    return c.value + Math.floor((Date.now() - c.at) / 1000);
  }

  async rules(version: number) {
    const hit = this.rulesCache.get(version);
    if (hit) return hit; // rules accounts are immutable once published
    const acc = await this.program.account.rules.fetch(getRulesPda(version));
    const v = { wire: rulesWireFromAccount(acc.rules), hashHex: hex(acc.configHash) };
    this.rulesCache.set(version, v);
    return v;
  }

  async active(): Promise<ActiveState> {
    const c = await this.program.account.config.fetch(getConfigPda());
    const a = c.activeRound as PublicKey;
    return { activeRound: a.equals(PublicKey.default) ? null : a.toBase58(), rulesVersion: c.activeRulesVersion, paused: !!c.paused };
  }

  async txStatus(signature: string): Promise<TxStatus> {
    const st = (await this.connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
    if (!st) return { signature, status: "unknown", slot: null, error: null };
    if (st.err) {
      const custom = JSON.stringify(st.err).match(/"Custom":(\d+)/)?.[1];
      return { signature, status: "failed", slot: String(st.slot), error: custom ? (errorName(Number(custom)) ?? `Custom(${custom})`) : JSON.stringify(st.err) };
    }
    const status = st.confirmationStatus === "finalized" ? "finalized" : st.confirmationStatus === "confirmed" ? "confirmed" : "processed";
    return { signature, status, slot: String(st.slot), error: null };
  }
}

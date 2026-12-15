// Chain access: config validation, keys, PDAs and the RoundView read.
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type Commitment } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { decodeProgramEvents, cancelledEntitlement, finalizedEntitlement } from "@orbshot/sdk";
import type { Phase, RoundView, SeatView, ShotLocation } from "./plan.ts";

const { AnchorProvider, Program, Wallet } = anchor;
const require = createRequire(import.meta.url);
export const idl = require("@orbshot/sdk/idl/orbshot.json");

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const root = new URL("../../../", import.meta.url);

function envKey(name: string, fallback: string): PublicKey {
  return new PublicKey(process.env[name] || fallback);
}

export interface Config {
  rpcUrl: string;
  teeUrl: string;
  programId: PublicKey;
  delegationProgram: PublicKey;
  permissionProgram: PublicKey;
  teeValidator: PublicKey;
  vrfProgram: PublicKey;
  vrfQueue: PublicKey;
  pythProgram: PublicKey;
  pythStorage: PublicKey;
  pythUrl: string;
  pythKey: string | undefined;
  keeper: Keypair;
  sponsor: Keypair;
  autoCreate: boolean;
  autoClaim: boolean;
  execute: boolean;
  proofDir: URL;
  cluster: string;
}

function loadKeypair(ref: string | undefined, fallback: string): Keypair {
  const path = ref ? new URL(ref, root) : new URL(fallback, root);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

export function loadConfig(env = process.env): Config {
  if ((env.ORB_NETWORK ?? "devnet") !== "devnet") throw new Error("ORB_NETWORK must be devnet");
  const rpcUrl = env.SOLANA_RPC_URL;
  if (!rpcUrl) throw new Error("SOLANA_RPC_URL is required");
  if (/mainnet/i.test(rpcUrl)) throw new Error("mainnet RPC refused");
  return {
    rpcUrl,
    teeUrl: (env.MAGIC_TEE_RPC_URL || "https://devnet-tee.magicblock.app").replace(/\/$/, ""),
    programId: new PublicKey(idl.address),
    delegationProgram: envKey("MAGIC_DELEGATION_PROGRAM_ID", "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh"),
    permissionProgram: envKey("MAGIC_PERMISSION_PROGRAM_ID", "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1"),
    teeValidator: envKey("MAGIC_TEE_VALIDATOR_ID", "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo"),
    vrfProgram: envKey("MAGIC_VRF_PROGRAM_ID", "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"),
    vrfQueue: envKey("MAGIC_VRF_QUEUE", "Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh"),
    pythProgram: envKey("PYTH_VERIFIER_PROGRAM_ID", "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"),
    pythStorage: envKey("PYTH_SIGNER_REGISTRY", "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"),
    pythUrl: env.PYTH_SIGNED_PRICE_URL || "https://pyth-lazer.dourolabs.app/v1/price",
    pythKey: env.PYTH_API_KEY || undefined,
    // Separate keys (PRD §11.1): the keeper pays fees and holds no authority;
    // the storage sponsor pays account rent. Neither is the upgrade/admin key.
    keeper: loadKeypair(env.KEEPER_KEYPAIR_SECRET_REF, "keys/keeper-keypair.json"),
    sponsor: loadKeypair(env.SPONSOR_KEYPAIR_SECRET_REF, "keys/sponsor-keypair.json"),
    autoCreate: (env.KEEPER_AUTO_CREATE ?? "true") === "true",
    autoClaim: (env.KEEPER_AUTO_CLAIM ?? "true") === "true",
    execute: (env.KEEPER_EXECUTE ?? "true") === "true",
    proofDir: new URL(env.PROOF_DIR ? `${env.PROOF_DIR.replace(/\/$/, "")}/` : "var/proofs/", root),
    cluster: "devnet",
  };
}

export class Chain {
  readonly conn: Connection;
  readonly program: InstanceType<typeof Program>;
  readonly coder: InstanceType<typeof Program>["coder"];
  /** Events in a transaction's logs, including CPI-emitted ones (VRF callback). */
  readonly events: { parseLogs(logs: readonly string[]): { name: string; data: any }[] };

  constructor(readonly cfg: Config) {
    this.conn = new Connection(cfg.rpcUrl, "confirmed");
    this.program = new Program(idl, new AnchorProvider(this.conn, new Wallet(cfg.keeper), { commitment: "confirmed" }));
    // The Program's coder: camelCase account and field names.
    this.coder = this.program.coder;
    const programId = cfg.programId.toBase58();
    const coder = this.coder as any;
    this.events = { parseLogs: (logs) => decodeProgramEvents(logs, programId, (b) => coder.events.decode(b)) };
  }

  get m(): any {
    return this.program.methods;
  }

  /** Fail closed on the wrong cluster, program or missing integrations (PRD §14.2). */
  async preflight() {
    // The env value can only confirm the pin, never widen it to another cluster.
    const pinned = process.env.EXPECTED_DEVNET_GENESIS_HASH;
    if (pinned && pinned !== DEVNET_GENESIS) throw new Error(`EXPECTED_DEVNET_GENESIS_HASH ${pinned} is not devnet`);
    const genesis = await this.conn.getGenesisHash();
    if (genesis !== DEVNET_GENESIS) throw new Error(`wrong cluster: ${genesis}`);
    const keys = [
      this.cfg.programId,
      this.cfg.delegationProgram,
      this.cfg.permissionProgram,
      this.cfg.vrfProgram,
      this.cfg.pythProgram,
    ];
    const infos = await this.conn.getMultipleAccountsInfo(keys);
    infos.forEach((a, i) => {
      if (!a?.executable) throw new Error(`program ${keys[i]} missing or not executable`);
    });
    const storage = await this.conn.getAccountInfo(this.cfg.pythStorage);
    if (!storage?.owner.equals(this.cfg.pythProgram)) throw new Error("Pyth storage not owned by the verifier");
    const config = await this.fetchConfig();
    if (config.admin.equals(this.cfg.keeper.publicKey)) throw new Error("keeper key must not be the admin key");
    return { genesis, keeper: this.cfg.keeper.publicKey.toBase58(), sponsor: this.cfg.sponsor.publicKey.toBase58() };
  }

  // ---- PDAs
  pda(...seeds: (Buffer | Uint8Array)[]) {
    return PublicKey.findProgramAddressSync(seeds, this.cfg.programId)[0];
  }
  configPda() {
    return this.pda(Buffer.from("config"));
  }
  rulesPda(v: number) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return this.pda(Buffer.from("rules"), b);
  }
  roundPda(id: bigint) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(id);
    return this.pda(Buffer.from("round"), b);
  }
  vaultPda(round: PublicKey) {
    return this.pda(Buffer.from("vault"), round.toBuffer());
  }
  entryPda(round: PublicKey, w: PublicKey) {
    return this.pda(Buffer.from("entry"), round.toBuffer(), w.toBuffer());
  }
  shotPda(round: PublicKey, w: PublicKey) {
    return this.pda(Buffer.from("shot"), round.toBuffer(), w.toBuffer());
  }
  evidencePda(round: PublicKey, kind: "open" | "close") {
    return this.pda(Buffer.from("evidence"), round.toBuffer(), Buffer.from([kind === "open" ? 0 : 1]));
  }
  delegationRecord(shot: PublicKey) {
    return PublicKey.findProgramAddressSync([Buffer.from("delegation"), shot.toBuffer()], this.cfg.delegationProgram)[0];
  }

  decode<T = any>(name: string, data: Buffer): T {
    return this.coder.accounts.decode(name, data) as T;
  }

  async fetchConfig(commitment: Commitment = "confirmed") {
    const a = await this.conn.getAccountInfo(this.configPda(), commitment);
    if (!a) throw new Error("config not initialized");
    return this.decode("config", a.data);
  }

  async baseTime(): Promise<number> {
    const slot = await this.conn.getSlot("confirmed");
    return (await this.conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  }

  /** Clock sysvar unix_timestamp at processed commitment (null if unreadable). */
  async baseClockProcessed(): Promise<number | null> {
    const a = await this.conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "processed").catch(() => null);
    return a && a.data.length >= 40 ? Number(a.data.readBigInt64LE(32)) : null;
  }

  /**
   * Slot, time, error and logs of transactions by signature. Raw batched
   * JSON-RPC: devnet history contains version-1 transactions, which
   * web3.js 1.x can't decode, and the indexer needs only the logs.
   */
  async txLogs(sigs: string[], commitment: Commitment = "confirmed") {
    if (!sigs.length) return [];
    const res: any[] = await (this.conn as any)._rpcBatchRequest(
      sigs.map((s) => ({
        methodName: "getTransaction",
        args: [s, { encoding: "json", commitment, maxSupportedTransactionVersion: 1 }],
      })),
    );
    return res.map((r, i) => {
      if (r.error) throw new Error(`getTransaction ${sigs[i]}: ${r.error.message}`);
      const t = r.result;
      return t
        ? { slot: t.slot as number, blockTime: (t.blockTime ?? null) as number | null, err: t.meta?.err ?? null, logs: (t.meta?.logMessages ?? []) as string[] }
        : null;
    });
  }

  /** All Round accounts (startup rebuild and periodic rescans). */
  async allRounds(): Promise<{ pubkey: PublicKey; round: any }[]> {
    const disc = idl.accounts.find((a: any) => a.name === "Round").discriminator as number[];
    const accs = await this.conn.getProgramAccounts(this.cfg.programId, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 0, bytes: anchor.utils.bytes.bs58.encode(Buffer.from(disc)) } }],
    });
    return accs.map((a) => ({ pubkey: a.pubkey, round: this.decode("round", a.account.data) }));
  }

  /** One batched read of a round, its vault, entries and shot records. */
  async readRound(roundKey: PublicKey, commitment: Commitment = "confirmed") {
    const first = await this.conn.getAccountInfo(roundKey, commitment);
    if (!first) return null;
    const round = this.decode("round", first.data);
    const wallets: PublicKey[] = round.roster.slice(0, round.entryCount);
    const keys = [
      roundKey,
      this.vaultPda(roundKey),
      ...wallets.map((w) => this.entryPda(roundKey, w)),
      ...wallets.map((w) => this.shotPda(roundKey, w)),
    ];
    const res = await this.conn.getMultipleAccountsInfoAndContext(keys, commitment);
    const [roundInfo, vaultInfo, ...rest] = res.value;
    const r = this.decode("round", roundInfo!.data);
    const n = wallets.length;
    const entries = rest.slice(0, n).map((a) => (a ? this.decode("entry", a.data) : null));
    const shots = rest.slice(n, 2 * n);
    return { slot: res.context.slot, round: r, vault: vaultInfo, entries, shots, wallets };
  }

  toView(roundKey: PublicKey, read: NonNullable<Awaited<ReturnType<Chain["readRound"]>>>, permissions: (boolean | null)[]): RoundView {
    const { round: r, vault, entries, shots, wallets } = read;
    const phase = Object.keys(r.status)[0] as Phase;
    const entry = BigInt(r.entryLamports.toString());
    const seats: SeatView[] = wallets.map((w, seat) => {
      const info: AccountInfo<Buffer> | null = shots[seat] ?? null;
      let shot: ShotLocation = "missing";
      let rec: any = null;
      if (info?.owner.equals(this.cfg.programId)) shot = "base";
      else if (info?.owner.equals(this.cfg.delegationProgram)) shot = "delegated";
      if (info && shot !== "missing") rec = this.decode("shotRecord", info.data);
      const e = entries[seat];
      let entitlement = 0n;
      if (phase === "cancelled") entitlement = cancelledEntitlement(entry);
      if (phase === "finalized")
        entitlement = finalizedEntitlement(seat, r.entryCount, entry, r.validBitmap, r.winnerBitmap);
      return {
        seat,
        wallet: w.toBase58(),
        shot,
        armed: !!rec?.armed,
        sealed: !!rec?.sealed,
        permission: permissions[seat] ?? null,
        claimed: !!e?.claimed,
        entitlement,
      };
    });
    const big = (v: any) => BigInt(v.toString());
    return {
      pubkey: roundKey.toBase58(),
      roundId: big(r.roundId),
      phase,
      entryCount: r.entryCount,
      minPlayers: r.minPlayers,
      maxPlayers: r.maxPlayers,
      lobbyDeadline: Number(r.lobbyDeadline),
      prepDeadline: Number(r.prepDeadline),
      t0: Number(r.t0),
      tLock: Number(r.tLock),
      tEnd: Number(r.tEnd),
      settleDeadline: Number(r.settleDeadline),
      ready: r.ready,
      vrfRequested: r.vrfRequested,
      pairSelected: r.pairSelected,
      shotBitmap: r.shotBitmap,
      delegatedBitmap: r.delegatedBitmap,
      registeredBitmap: r.registeredBitmap,
      scoredBitmap: r.scoredBitmap,
      openSnapshot: big(r.openTimestampUs) !== 0n,
      closeSnapshot: big(r.closeTimestampUs) !== 0n,
      outstanding: big(r.grossDeposits) - big(r.claimedTotal),
      vaultExists: !!vault && vault.lamports > 0,
      seats,
    };
  }
}

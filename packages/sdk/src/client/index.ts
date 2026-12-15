// @orbshot/sdk/client: chain-facing helpers on web3.js 1.x + Anchor TS
// (PRD §12.4). The package root stays dependency-light (math, rules, PDAs on
// @solana/kit, proof verification); this entry point adds:
//   - web3 PDA helpers
//   - unsigned transaction templates: join, claim, cancel_timeout, close_shot (base) and
//     replace_shots (PER, signed locally; cells never leave the client)
//   - inspectTemplate: what a wallet must check before signing
//   - PER auth adapter and the owner's private shot read
import anchor from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Message,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import { getAuthToken, permissionPdaFromAccount, verifyTeeRpcIntegrity } from "@magicblock-labs/ephemeral-rollups-sdk";
import { createRequire } from "node:module";
import { validateCells } from "../math.ts";

const { Program } = anchor;
const require = createRequire(import.meta.url);
export const IDL = require("../../idl/orbshot.json");
export const PROGRAM_ID = new PublicKey(IDL.address as string);
export const TEE_DEVNET = "https://devnet-tee.magicblock.app";

// ------------------------------------------------------------------- PDAs

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
const pda = (programId: PublicKey, ...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];

export const getConfigPda = (p = PROGRAM_ID) => pda(p, Buffer.from("config"));
export const getRulesPda = (version: number, p = PROGRAM_ID) => pda(p, Buffer.from("rules"), u32(version));
export const getRoundPda = (id: bigint, p = PROGRAM_ID) => pda(p, Buffer.from("round"), u64(id));
export const getVaultPda = (round: PublicKey, p = PROGRAM_ID) => pda(p, Buffer.from("vault"), round.toBuffer());
export const getEntryPda = (round: PublicKey, wallet: PublicKey, p = PROGRAM_ID) =>
  pda(p, Buffer.from("entry"), round.toBuffer(), wallet.toBuffer());
export const getShotPda = (round: PublicKey, wallet: PublicKey, p = PROGRAM_ID) =>
  pda(p, Buffer.from("shot"), round.toBuffer(), wallet.toBuffer());
/** Snapshot evidence; kind 0 = open, 1 = close. */
export const getEvidencePda = (round: PublicKey, kind: 0 | 1, p = PROGRAM_ID) =>
  pda(p, Buffer.from("evidence"), round.toBuffer(), Buffer.from([kind]));

// ---------------------------------------------------------------- program

/** Instruction builder and account decoder; never signs or sends. */
export function orbshotProgram(connection: Connection, programId = PROGRAM_ID): any {
  const idl = { ...IDL, address: programId.toBase58() };
  return new Program(idl, { connection } as any);
}

// -------------------------------------------------------------- templates

export type Network = "devnet" | "localnet";

/** Wire form: contracts domain.schema.json#/$defs/TransactionTemplate. */
export interface TransactionTemplate {
  network: Network;
  program_id: string;
  recent_blockhash: string;
  last_valid_block_height: string;
  serialized_message_base64: string;
  required_signers: string[];
  expected_round: string;
  expected_rules_hash: string;
  expires_at: string;
}

/** Blockhash lifetime is ~150 blocks; advertise a conservative expiry. */
const TEMPLATE_TTL_S = 60;

async function template(
  conn: Connection,
  ixs: TransactionInstruction[],
  feePayer: PublicKey,
  signers: PublicKey[],
  expected: { network: Network; programId: PublicKey; round: PublicKey; rulesHashHex: string },
): Promise<TransactionTemplate> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions: ixs }).compileToLegacyMessage();
  return {
    network: expected.network,
    program_id: expected.programId.toBase58(),
    recent_blockhash: blockhash,
    last_valid_block_height: String(lastValidBlockHeight),
    serialized_message_base64: Buffer.from(msg.serialize()).toString("base64"),
    required_signers: [...new Set([feePayer, ...signers].map((k) => k.toBase58()))],
    expected_round: expected.round.toBase58(),
    expected_rules_hash: expected.rulesHashHex,
    expires_at: String(Math.floor(Date.now() / 1000) + TEMPLATE_TTL_S),
  };
}

const hex = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b as number[])).toString("hex");

interface Base {
  connection: Connection;
  network: Network;
  programId?: PublicKey;
}

async function roundInfo(program: any, round: PublicKey) {
  const r = await program.account.round.fetch(round);
  return { r, rulesHashHex: hex(r.rulesHash) };
}

export interface JoinArgs extends Base {
  round: PublicKey;
  wallet: PublicKey;
  /** Fee and rent payer; defaults to the wallet. */
  payer?: PublicKey;
}

/** join_round: the wallet deposits exactly the round's entry under the round's committed rules hash. */
export async function buildJoinRound(a: JoinArgs): Promise<TransactionTemplate> {
  const programId = a.programId ?? PROGRAM_ID;
  const program = orbshotProgram(a.connection, programId);
  const { r, rulesHashHex } = await roundInfo(program, a.round);
  const payer = a.payer ?? a.wallet;
  const ix = await program.methods
    .joinRound(Array.from(r.rulesHash), r.entryLamports)
    .accountsStrict({
      config: getConfigPda(programId),
      round: a.round,
      vault: getVaultPda(a.round, programId),
      entry: getEntryPda(a.round, a.wallet, programId),
      wallet: a.wallet,
      payer,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  return template(a.connection, [ix], payer, [a.wallet], { network: a.network, programId, round: a.round, rulesHashHex });
}

export interface ClaimArgs extends Base {
  round: PublicKey;
  /** The seat's own wallet. The program pays only this canonical wallet. */
  wallet: PublicKey;
  feePayer: PublicKey;
}

/** claim_for: permissionless; the payout recipient is always the entry's own wallet. */
export async function buildClaimFor(a: ClaimArgs): Promise<TransactionTemplate> {
  const programId = a.programId ?? PROGRAM_ID;
  const program = orbshotProgram(a.connection, programId);
  const { rulesHashHex } = await roundInfo(program, a.round);
  const ix = await program.methods
    .claimFor()
    .accountsStrict({
      round: a.round,
      vault: getVaultPda(a.round, programId),
      entry: getEntryPda(a.round, a.wallet, programId),
      wallet: a.wallet,
    })
    .instruction();
  return template(a.connection, [ix], a.feePayer, [], { network: a.network, programId, round: a.round, rulesHashHex });
}

export interface CloseShotArgs extends Base {
  round: PublicKey;
  /** The seat's wallet (the record's PDA seed). */
  wallet: PublicKey;
  feePayer: PublicKey;
}

/** close_shot: permissionless rent reclaim for a shot record of a terminal
 *  round once it is back on base; the rent goes only to its recorded payer. */
export async function buildCloseShot(a: CloseShotArgs): Promise<TransactionTemplate> {
  const programId = a.programId ?? PROGRAM_ID;
  const program = orbshotProgram(a.connection, programId);
  const { rulesHashHex } = await roundInfo(program, a.round);
  const shot = getShotPda(a.round, a.wallet, programId);
  const info = await a.connection.getAccountInfo(shot, "confirmed");
  if (!info) throw new Error("shot record does not exist (already closed?)");
  if (!info.owner.equals(programId)) throw new Error("shot record is still delegated to the PER");
  const rec: any = program.coder.accounts.decode("shotRecord", info.data);
  const ix = await program.methods.closeShot().accountsStrict({ round: a.round, shot, rentPayer: rec.rentPayer }).instruction();
  return template(a.connection, [ix], a.feePayer, [], { network: a.network, programId, round: a.round, rulesHashHex });
}

export interface CancelArgs extends Base {
  round: PublicKey;
  feePayer: PublicKey;
}

/** cancel_timeout: anyone, once a deadline has passed without progress. */
export async function buildCancelTimeout(a: CancelArgs): Promise<TransactionTemplate> {
  const programId = a.programId ?? PROGRAM_ID;
  const program = orbshotProgram(a.connection, programId);
  const { r, rulesHashHex } = await roundInfo(program, a.round);
  const ix = await program.methods
    .cancelTimeout()
    .accountsStrict({ config: getConfigPda(programId), round: a.round, rules: getRulesPda(r.rulesVersion, programId) })
    .instruction();
  return template(a.connection, [ix], a.feePayer, [], { network: a.network, programId, round: a.round, rulesHashHex });
}

export interface ShotArgs {
  /** Authenticated PER connection (see perConnection). Never a public RPC. */
  per: Connection;
  round: PublicKey;
  owner: PublicKey;
  /** Owner wallet, or a SessionTokenV2 ephemeral signer. */
  signer: PublicKey;
  sessionToken?: PublicKey | null;
  /** Previous accepted revision + 1. */
  revision: number;
  /** 1–2 strictly ascending cells; empty clears. */
  cells: number[];
  rulesHashHex: string;
  network: Network;
  programId?: PublicKey;
}

/**
 * replace_shots for the PER. Build, sign and send it client-side only: the
 * cells are in the message, so the template must never go to a server.
 */
export async function buildReplaceShots(a: ShotArgs): Promise<TransactionTemplate> {
  if (a.cells.length) validateCells(a.cells);
  const programId = a.programId ?? PROGRAM_ID;
  const program = orbshotProgram(a.per, programId);
  const shot = getShotPda(a.round, a.owner, programId);
  const ix = await program.methods
    .replaceShots(a.revision, Buffer.from(a.cells))
    .accountsPartial({ signer: a.signer, shot, permission: permissionPdaFromAccount(shot), sessionToken: a.sessionToken ?? null } as any)
    .instruction();
  return template(a.per, [ix], a.signer, [], { network: a.network, programId, round: a.round, rulesHashHex: a.rulesHashHex });
}

// ----------------------------------------------------------- inspection

const COMPUTE_BUDGET = ComputeBudgetProgram.programId.toBase58();

export interface TemplateExpectation {
  programId?: PublicKey;
  network?: Network;
  /** The only fee payer the signer accepts. */
  feePayer: PublicKey;
  /** Instruction name, e.g. "join_round". */
  instruction: string;
  round: PublicKey;
  /** For claims: the recipient must be this wallet. For close_shot: the
   *  record must be this wallet's canonical shot PDA. */
  wallet?: PublicKey;
  /** For close_shot: the rent must go to this account. */
  rentPayer?: PublicKey;
  rulesHashHex?: string;
  maxComputeUnitPriceMicroLamports?: bigint;
}

export interface InspectedTemplate {
  message: Message;
  instruction: string;
  accounts: Record<string, string>;
  args: Record<string, unknown>;
}

/**
 * What a wallet must check before signing a server-built template (PRD §12.2):
 * fee payer, every program, the instruction, its round, its recipient and the
 * rules hash. Throws on any mismatch.
 */
export function inspectTemplate(t: TransactionTemplate, e: TemplateExpectation): InspectedTemplate {
  const programId = e.programId ?? PROGRAM_ID;
  const fail = (m: string): never => {
    throw new Error(`template rejected: ${m}`);
  };
  if (e.network && t.network !== e.network) fail(`network ${t.network}`);
  if (t.program_id !== programId.toBase58()) fail(`program ${t.program_id}`);
  if (Number(t.expires_at) * 1000 < Date.now()) fail("expired");
  const message = Message.from(Buffer.from(t.serialized_message_base64, "base64"));
  if (message.recentBlockhash !== t.recent_blockhash) fail("blockhash mismatch");
  const payer = message.accountKeys[0]!;
  if (!payer.equals(e.feePayer)) fail(`fee payer ${payer.toBase58()}`);

  const coder = new anchor.BorshInstructionCoder({ ...IDL, address: programId.toBase58() });
  let found: InspectedTemplate | null = null;
  for (const ix of message.instructions) {
    const prog = message.accountKeys[ix.programIdIndex]!.toBase58();
    const data = anchor.utils.bytes.bs58.decode(ix.data);
    if (prog === COMPUTE_BUDGET) {
      // Allow limit and price only; cap the price if asked.
      if (data[0] === 3 && e.maxComputeUnitPriceMicroLamports !== undefined) {
        const price = Buffer.from(data).readBigUInt64LE(1);
        if (price > e.maxComputeUnitPriceMicroLamports) fail(`compute unit price ${price}`);
      } else if (data[0] !== 2 && data[0] !== 3) fail("unexpected compute budget instruction");
      continue;
    }
    if (prog !== programId.toBase58()) fail(`unexpected program ${prog}`);
    if (found) fail("more than one Orbshot instruction");
    const decoded = coder.decode(Buffer.from(data));
    if (!decoded) fail("undecodable instruction");
    const def = IDL.instructions.find((i: any) => i.name === decoded!.name);
    if (!def) fail(`unknown instruction ${decoded!.name}`);
    if (ix.accounts.length < def.accounts.length) fail("missing accounts");
    const accounts: Record<string, string> = {};
    def.accounts.forEach((a: any, i: number) => (accounts[a.name] = message.accountKeys[ix.accounts[i]!]!.toBase58()));
    found = { message, instruction: decoded!.name, accounts, args: decoded!.data as Record<string, unknown> };
  }
  if (!found) fail("no Orbshot instruction");
  const f = found!;
  if (f.instruction !== e.instruction) fail(`instruction ${f.instruction}, expected ${e.instruction}`);
  if (f.accounts.round !== e.round.toBase58() || t.expected_round !== e.round.toBase58()) fail("round mismatch");
  if (e.wallet && f.accounts.shot && f.accounts.shot !== getShotPda(e.round, e.wallet, programId).toBase58()) fail("shot is not the wallet's canonical record");
  if (e.wallet && !f.accounts.shot && f.accounts.wallet !== e.wallet.toBase58()) fail(`recipient ${f.accounts.wallet}`);
  if (e.rentPayer && f.accounts.rent_payer !== e.rentPayer.toBase58()) fail(`rent payer ${f.accounts.rent_payer}`);
  if (e.wallet && f.accounts.entry && f.accounts.entry !== getEntryPda(e.round, e.wallet, programId).toBase58()) fail("entry is not the wallet's canonical entry");
  if (e.rulesHashHex) {
    if (t.expected_rules_hash !== e.rulesHashHex) fail("rules hash mismatch");
    const argHash = (f.args as any).expected_rules_hash;
    if (argHash && hex(argHash) !== e.rulesHashHex) fail("instruction rules hash mismatch");
  }
  return f;
}

/** Signs an inspected template's message. */
export function signTemplate(t: TransactionTemplate, signers: Keypair[]): Transaction {
  const tx = Transaction.populate(Message.from(Buffer.from(t.serialized_message_base64, "base64")));
  tx.sign(...signers);
  return tx;
}

// ------------------------------------------------------------------- PER

export interface PerAuth {
  publicKey: PublicKey;
  signMessage: (msg: Uint8Array) => Promise<Uint8Array>;
}

/**
 * Authenticated TEE connection: attestation check, then challenge-signed
 * token. The token is a bearer secret: never log the returned URL.
 */
export async function perConnection(auth: PerAuth, teeUrl = TEE_DEVNET, opts: { verifyIntegrity?: boolean } = {}): Promise<Connection> {
  const url = teeUrl.replace(/\/$/, "");
  if (opts.verifyIntegrity ?? true) {
    // Throws if the endpoint's attestation does not verify.
    await verifyTeeRpcIntegrity(url);
  }
  const { token } = await getAuthToken(url, auth.publicKey, auth.signMessage);
  return new Connection(`${url}?token=${token}`, "confirmed");
}

export interface ShotState {
  revision: number;
  count: number;
  cells: number[];
  armed: boolean;
  sealed: boolean;
  lastAcceptedAt: number;
}

/** The owner's own record, read through their authenticated PER connection. */
export async function getMyShot(per: Connection, round: PublicKey, owner: PublicKey, programId = PROGRAM_ID): Promise<ShotState | null> {
  const info = await per.getAccountInfo(getShotPda(round, owner, programId));
  if (!info) return null;
  const program = orbshotProgram(per, programId);
  const s: any = program.coder.accounts.decode("shotRecord", info.data);
  return {
    revision: s.revision,
    count: s.count,
    cells: Array.from(s.cells as number[]).slice(0, s.count),
    armed: s.armed,
    sealed: s.sealed,
    lastAcceptedAt: Number(s.lastAcceptedAt),
  };
}

export interface ShotAck {
  signature: string;
  /** Time to hand the transaction to the PER (send RPC returned). */
  sendMs: number;
  /** Time until the owner's authorized record showed exactly this revision and these cells. */
  ackMs: number;
  state: ShotState;
}

/** Why a shot update is not acknowledged. `unknown`: read the record before trying again. */
export class ShotNotAccepted extends Error {
  constructor(readonly reason: "failed" | "conflict" | "unknown", message: string, readonly detail?: unknown) {
    super(message);
  }
}

/**
 * Sends a signed `replace_shots` and returns once the owner's own record,
 * read through their authenticated PER connection, shows exactly `revision`
 * and `cells` (ORB-ENG-002 §7, §9). The record read is the acknowledgment;
 * the signature status is polled alongside only so a rejection fails fast.
 * Nothing is marked accepted on send alone, and no confirmation is skipped:
 * the program's own checks decided acceptance before the record changed.
 */
export async function sendShotAndAck(
  per: Connection,
  tx: Transaction,
  expect: { round: PublicKey; owner: PublicKey; revision: number; cells: number[]; programId?: PublicKey },
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<ShotAck> {
  const pollMs = opts.pollMs ?? 40;
  const deadline = Date.now() + (opts.timeoutMs ?? 8_000);
  const start = performance.now();
  const signature = await per.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 });
  const sendMs = performance.now() - start;
  const want = [...expect.cells].sort((a, b) => a - b).join(",");
  for (;;) {
    const [st, rec] = await Promise.all([
      per.getSignatureStatuses([signature]).then((r) => r.value[0]).catch(() => null),
      getMyShot(per, expect.round, expect.owner, expect.programId).catch(() => null),
    ]);
    if (rec && rec.revision === expect.revision && rec.cells.join(",") === want)
      return { signature, sendMs: Math.round(sendMs), ackMs: Math.round(performance.now() - start), state: rec };
    if (rec && rec.revision >= expect.revision)
      throw new ShotNotAccepted("conflict", `record is at revision ${rec.revision} with other cells`, rec);
    if (st?.err) throw new ShotNotAccepted("failed", `PER transaction failed: ${JSON.stringify(st.err)}`, st.err);
    if (Date.now() > deadline) throw new ShotNotAccepted("unknown", "no acknowledgment before the timeout; read the record before retrying");
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Sends a signed PER transaction and waits for confirmation. */
export async function sendPer(per: Connection, tx: Transaction): Promise<string> {
  const sig = await per.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const res = await per.confirmTransaction(sig, "confirmed");
  if (res.value.err) throw Object.assign(new Error(`PER transaction failed: ${JSON.stringify(res.value.err)}`), { logs: [] });
  return sig;
}

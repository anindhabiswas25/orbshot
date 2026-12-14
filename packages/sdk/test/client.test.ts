import { test } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage } from "@solana/web3.js";
import {
  getConfigPda, getEntryPda, getRoundPda, getVaultPda, inspectTemplate, orbshotProgram, PROGRAM_ID, signTemplate, type TransactionTemplate,
} from "../src/client/index.ts";
import { entryPda, roundPda } from "../src/index.ts";

const conn = new Connection("http://127.0.0.1:1"); // never contacted
const program = orbshotProgram(conn);
const round = getRoundPda(7n);
const blockhash = Keypair.generate().publicKey.toBase58();
const rulesHash = Buffer.alloc(32, 7);

function tpl(ixs: any[], payer: PublicKey, over: Partial<TransactionTemplate> = {}): TransactionTemplate {
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToLegacyMessage();
  return {
    network: "devnet", program_id: PROGRAM_ID.toBase58(), recent_blockhash: blockhash, last_valid_block_height: "1",
    serialized_message_base64: Buffer.from(msg.serialize()).toString("base64"), required_signers: [payer.toBase58()],
    expected_round: round.toBase58(), expected_rules_hash: rulesHash.toString("hex"), expires_at: String(Math.floor(Date.now() / 1000) + 60),
    ...over,
  };
}

const join = (wallet: PublicKey, hash = rulesHash) =>
  program.methods.joinRound(Array.from(hash), new (require("bn.js"))(100_000_000)).accountsStrict({
    config: getConfigPda(), round, vault: getVaultPda(round), entry: getEntryPda(round, wallet), wallet, payer: wallet, systemProgram: SystemProgram.programId,
  }).instruction();
const claim = (wallet: PublicKey) =>
  program.methods.claimFor().accountsStrict({ round, vault: getVaultPda(round), entry: getEntryPda(round, wallet), wallet }).instruction();
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

test("web3 PDAs equal the kit PDAs", async () => {
  const w = Keypair.generate().publicKey;
  assert.equal(round.toBase58(), (await roundPda(7n))[0]);
  assert.equal(getEntryPda(round, w).toBase58(), (await entryPda(round.toBase58() as any, w.toBase58() as any))[0]);
});

test("accepts a correct join and claim, signs only after inspection", async () => {
  const w = Keypair.generate();
  const t = tpl([await join(w.publicKey)], w.publicKey);
  const i = inspectTemplate(t, { feePayer: w.publicKey, instruction: "join_round", round, rulesHashHex: rulesHash.toString("hex") });
  assert.equal(i.accounts.wallet, w.publicKey.toBase58());
  assert.ok(signTemplate(t, [w]).verifySignatures());
  const payer = Keypair.generate().publicKey;
  inspectTemplate(tpl([await claim(w.publicKey)], payer), { feePayer: payer, instruction: "claim_for", round, wallet: w.publicKey });
});

test("rejects a swapped recipient, fee payer, instruction, rules hash, foreign program or expiry", async () => {
  const w = Keypair.generate().publicKey;
  const thief = Keypair.generate().publicKey;
  const payer = Keypair.generate().publicKey;
  const bad = (t: TransactionTemplate, e: any, re: RegExp) => assert.throws(() => inspectTemplate(t, e), re);
  bad(tpl([await claim(thief)], payer), { feePayer: payer, instruction: "claim_for", round, wallet: w }, /recipient/);
  bad(tpl([await claim(w)], thief), { feePayer: payer, instruction: "claim_for", round, wallet: w }, /fee payer/);
  bad(tpl([await claim(w)], payer), { feePayer: payer, instruction: "join_round", round }, /instruction/);
  bad(tpl([await join(w, Buffer.alloc(32, 9))], w), { feePayer: w, instruction: "join_round", round, rulesHashHex: rulesHash.toString("hex") }, /rules hash/);
  const drain = SystemProgram.transfer({ fromPubkey: w, toPubkey: thief, lamports: 1 });
  bad(tpl([drain, await join(w)], w), { feePayer: w, instruction: "join_round", round }, /unexpected program/);
  bad(tpl([await join(w)], w, { expires_at: "1" }), { feePayer: w, instruction: "join_round", round }, /expired/);
});

import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CoreIx, encodeGrant, fromHex, type Grant, type Quote } from "@orbshot/sdk/v2";
import { checkJoinTemplate, checkQuote, type ReviewContext } from "../src/data/join.ts";
import type { JoinTemplate } from "../src/data/api.ts";
import { b64 } from "../src/data/api.ts";

const PROGRAM = "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig";
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const RULES = "20bdbc665cab5720aa2434fbb86647df01d3d68569fdb71d6faf96548270a7da";

function fixture(over: Partial<Grant> = {}) {
  const wallet = Keypair.generate();
  const session = Keypair.generate();
  const admission = nacl.sign.keyPair();
  const quote = {
    schema: "orbshot.quote.v2", cluster: GENESIS, program_id: PROGRAM, round_id: "92", official_round_id: "92", wallet: wallet.publicKey.toBase58(),
    seat: 1, offer_id: "offer-1", grant_nonce: "55", session_signer: session.publicKey.toBase58(), session_scope: "replace_selection:round", rules_hash: RULES,
    market_entry_lamports: "100000000", extra_picks: 0, max_mining_cells: 0, mining_cap_lamports: "0", unit_lamports: "0", dust_lamports: "0",
    setup_cap_lamports: "0", setup_refundable_lamports: "0", orbshot_fee_lamports: "0", subtotal_lamports: "100000000", wallet_rent_cap_lamports: "1500000",
    wallet_network_fee_cap_lamports: "15000", grant_max_debit_lamports: "101500000", max_wallet_debit_lamports: "101515000", expires_at_unix_s: "2000000000",
    deploy_before_slot: "0", mining_policy: "shared-budget-v1", settlement_policy: "v1", timing: { admission_s: 15, picks_s: 12, locked_s: 6 },
    fee_payer: wallet.publicKey.toBase58(), rent_beneficiary: wallet.publicKey.toBase58(), refund_policy: "full-refund-on-cancel; unused-mining-released; no-rollover", quote_hash: "00".repeat(32),
  } as Quote;
  const grant: Grant = {
    programId: new PublicKey(PROGRAM).toBytes(), cluster: new PublicKey(GENESIS).toBytes(), arena: 0, roundId: 92n, officialRound: 92n, wallet: wallet.publicKey.toBytes(),
    seat: 1, extras: 0, nonce: 55n, expiresAt: 2000000000n, rulesHash: fromHex(RULES), maxDebit: 101500000n, sessionSigner: session.publicKey.toBytes(), ...over,
  };
  const sig = nacl.sign.detached(encodeGrant(grant), admission.secretKey);
  const ixs = new CoreIx(new PublicKey(PROGRAM)).join(grant, sig, admission.publicKey, 0);
  const tx = new Transaction({ feePayer: wallet.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(...ixs);
  const tpl: JoinTemplate = {
    transaction: b64(tx.serialize({ requireAllSignatures: false, verifySignatures: false })), required_signers: [wallet.publicKey.toBase58()],
    blockhash: "11111111111111111111111111111111", last_valid_block_height: 1, quote_hash: quote.quote_hash,
    decoded: { program: PROGRAM, instruction: "join_round", seat: 1, extras: 0, grant_max_debit_lamports: quote.grant_max_debit_lamports, max_wallet_debit_lamports: quote.max_wallet_debit_lamports, accounts: [] },
  };
  const ctx: ReviewContext = {
    wallet: wallet.publicKey.toBase58(), genesis: GENESIS, programId: PROGRAM, rulesHash: RULES, admissionSigner: new PublicKey(admission.publicKey).toBase58(),
    offer: { offer_id: "offer-1", round_id: "92", seat: 1, expires_at: new Date(2000000000 * 1000).toISOString() }, extras: 0, sessionSigner: session.publicKey.toBase58(), arena: 0, setupCapMax: 8_000_000n,
  };
  return { quote, tpl, ctx };
}

describe("join review (ORB-UX-001 §6)", () => {
  it("accepts a template that is byte-identical to the expected join", () => {
    const f = fixture();
    expect(checkQuote(f.quote, f.ctx)).toEqual([]);
    expect(checkJoinTemplate(f.tpl, f.quote, f.ctx).problems).toEqual([]);
  });

  it("rejects a grant with a higher maximum debit than the quote", () => {
    const f = fixture({ maxDebit: 900_000_000n });
    expect(checkJoinTemplate(f.tpl, f.quote, f.ctx).problems.join()).toMatch(/data differs/);
  });

  it("rejects another round, package, nonce, deadline, rules or session key", () => {
    for (const over of [{ roundId: 93n }, { extras: 3 }, { nonce: 56n }, { expiresAt: 2000000001n }, { rulesHash: new Uint8Array(32) }, { sessionSigner: Keypair.generate().publicKey.toBytes() }] as Partial<Grant>[]) {
      const f = fixture(over);
      expect(checkJoinTemplate(f.tpl, f.quote, f.ctx).problems.length, JSON.stringify(Object.keys(over))).toBeGreaterThan(0);
    }
  });

  it("rejects a grant not signed by the configured admission key", () => {
    const f = fixture();
    f.ctx.admissionSigner = Keypair.generate().publicKey.toBase58();
    expect(checkJoinTemplate(f.tpl, f.quote, f.ctx).problems.join()).toMatch(/admission key/);
  });

  it("rejects quotes for another cluster, wallet, package or with a fee", () => {
    const f = fixture();
    expect(checkQuote({ ...f.quote, cluster: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }, f.ctx).join()).toMatch(/cluster/);
    expect(checkQuote({ ...f.quote, wallet: Keypair.generate().publicKey.toBase58() }, f.ctx).join()).toMatch(/wallet/);
    expect(checkQuote({ ...f.quote, extra_picks: 2 }, f.ctx).join()).toMatch(/package/);
    expect(checkQuote({ ...f.quote, orbshot_fee_lamports: "1" as "0" }, f.ctx).join()).toMatch(/fee/);
    expect(checkQuote({ ...f.quote, setup_cap_lamports: "8000001" }, f.ctx).join()).toMatch(/setup/);
  });

  it("rejects a tampered fee payer", () => {
    const f = fixture();
    const tx = Transaction.from(Buffer.from(f.tpl.transaction, "base64"));
    tx.feePayer = Keypair.generate().publicKey;
    const bad = { ...f.tpl, transaction: b64(tx.serialize({ requireAllSignatures: false, verifySignatures: false })) };
    expect(checkJoinTemplate(bad, f.quote, f.ctx).problems.join()).toMatch(/fee payer/);
  });
});

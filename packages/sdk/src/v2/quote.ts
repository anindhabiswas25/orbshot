// Join quote (PRD §7.1): every amount the join transaction can move, bound
// to cluster, program, round, official ORE round, seat, nonce, session scope
// and rules. `quote_hash` = SHA256("orbshot:quote:v2\n" || canonical JSON of
// every field except the hash), with sorted keys and u64s as strings.

import { hashv, hex, utf8 } from "./bytes.ts";
import { miningTerms } from "./spec.ts";

export interface QuoteInput {
  cluster: string; // genesis hash (base58)
  programId: string;
  roundId: bigint;
  officialRoundId: bigint;
  wallet: string;
  seat: number;
  offerId: string;
  grantNonce: bigint;
  sessionSigner: string | null;
  rulesHash: string;
  extras: number;
  entryLamports: bigint;
  extraUnitLamports: bigint;
  /** From chain reads at quote time. */
  rent: { entry: bigint; walletMiner: bigint; oreMiner: bigint; authorityFloor: bigint };
  walletMinerExists: boolean;
  oreMiner: { exists: boolean; checkpointFee: bigint };
  authorityLamports: bigint;
  checkpointFee: bigint;
  setupCapMax: bigint;
  networkFeeCap: bigint;
  expiresAtUnix: bigint;
  deployBeforeSlot: bigint;
  feePayer: string;
}

export interface Quote {
  schema: "orbshot.quote.v2";
  cluster: string;
  program_id: string;
  round_id: string;
  official_round_id: string;
  wallet: string;
  seat: number;
  offer_id: string;
  grant_nonce: string;
  session_signer: string | null;
  session_scope: "replace_selection:round";
  rules_hash: string;
  market_entry_lamports: string;
  extra_picks: number;
  max_mining_cells: number;
  mining_cap_lamports: string;
  unit_lamports: string;
  dust_lamports: string;
  setup_cap_lamports: string;
  /** Part of setup_cap that is a refundable deposit (ORE authority rent floor), returned at settlement. */
  setup_refundable_lamports: string;
  orbshot_fee_lamports: "0";
  subtotal_lamports: string;
  wallet_rent_cap_lamports: string;
  wallet_network_fee_cap_lamports: string;
  /** Exactly the `max_debit` signed into the grant (program-enforced). */
  grant_max_debit_lamports: string;
  max_wallet_debit_lamports: string;
  expires_at_unix_s: string;
  deploy_before_slot: string;
  mining_policy: "shared-budget-v1";
  settlement_policy: "v1";
  timing: { admission_s: 15; picks_s: 12; locked_s: 6 };
  fee_payer: string;
  rent_beneficiary: string;
  refund_policy: "full-refund-on-cancel; unused-mining-released; no-rollover";
  quote_hash: string;
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export const quoteHash = (q: Omit<Quote, "quote_hash">) => hex(hashv(utf8("orbshot:quote:v2\n"), utf8(canonicalJson(q))));

export function buildQuote(i: QuoteInput): Quote {
  const t = miningTerms(i.extras, i.extraUnitLamports);
  let setup = 0n;
  let refundable = 0n;
  let walletMinerRent = 0n;
  if (i.extras > 0) {
    if (!i.oreMiner.exists) setup += i.rent.oreMiner + i.checkpointFee;
    else if (i.oreMiner.checkpointFee === 0n) setup += i.checkpointFee;
    if (i.authorityLamports < i.rent.authorityFloor) {
      refundable = i.rent.authorityFloor - i.authorityLamports;
      setup += refundable;
    }
    if (setup > i.setupCapMax) throw new Error("SETUP_CAP_EXCEEDED");
    walletMinerRent = i.walletMinerExists ? 0n : i.rent.walletMiner;
  }
  const rentCap = i.rent.entry + walletMinerRent;
  const subtotal = i.entryLamports + t.cap + setup;
  const grantMax = subtotal + rentCap;
  const body: Omit<Quote, "quote_hash"> = {
    schema: "orbshot.quote.v2",
    cluster: i.cluster,
    program_id: i.programId,
    round_id: i.roundId.toString(),
    official_round_id: i.officialRoundId.toString(),
    wallet: i.wallet,
    seat: i.seat,
    offer_id: i.offerId,
    grant_nonce: i.grantNonce.toString(),
    session_signer: i.sessionSigner,
    session_scope: "replace_selection:round",
    rules_hash: i.rulesHash,
    market_entry_lamports: i.entryLamports.toString(),
    extra_picks: i.extras,
    max_mining_cells: i.extras > 0 ? t.cells : 0,
    mining_cap_lamports: t.cap.toString(),
    unit_lamports: t.unit.toString(),
    dust_lamports: t.dust.toString(),
    setup_cap_lamports: setup.toString(),
    setup_refundable_lamports: refundable.toString(),
    orbshot_fee_lamports: "0",
    subtotal_lamports: subtotal.toString(),
    wallet_rent_cap_lamports: rentCap.toString(),
    wallet_network_fee_cap_lamports: i.networkFeeCap.toString(),
    grant_max_debit_lamports: grantMax.toString(),
    max_wallet_debit_lamports: (grantMax + i.networkFeeCap).toString(),
    expires_at_unix_s: i.expiresAtUnix.toString(),
    deploy_before_slot: i.deployBeforeSlot.toString(),
    mining_policy: "shared-budget-v1",
    settlement_policy: "v1",
    timing: { admission_s: 15, picks_s: 12, locked_s: 6 },
    fee_payer: i.feePayer,
    rent_beneficiary: i.wallet,
    refund_policy: "full-refund-on-cancel; unused-mining-released; no-rollover",
  };
  return { ...body, quote_hash: quoteHash(body) };
}

/** Recompute and compare; a wallet must refuse a quote whose hash does not match. */
export function verifyQuote(q: Quote): boolean {
  const { quote_hash, ...body } = q;
  return quoteHash(body) === quote_hash;
}

// A23 deployment cost gate (rules v3 §8). Pure decision logic plus a thin
// CLI. Integer arithmetic only: lamports are bigint, USD prices are parsed
// from decimal strings into micro-dollars, every conversion rounds UP to the
// next cent, and the gate passes only when the rounded total is strictly
// below the ceiling. Anything unknown, stale or inconsistent is BLOCKED.
//
//   tsx src/cost-gate.ts --rehearsal ../docs/verification/local/deploy-rehearsal-current.json \
//     --elf ../target/deploy/orbshot_core_program.so --price 55.13 --price-source kraken \
//     --price-at 2026-12-16T09:32:00Z [--allowlist 10] [--extra-payer keeper=5000000] [--retries 1]

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const SIGNATURE_FEE = 5_000n;
export const MAINNET_LAMPORTS_PER_BYTE = 2_575n;
/** System-account overhead counted by the rent formula. */
export const ACCOUNT_OVERHEAD = 128n;
/** orbshot-core Allow account (state.rs `Allow::LEN`). */
export const ALLOW_LEN = 80n;

export type Status = "PASS" | "FAIL" | "BLOCKED";

export interface Rehearsal {
  elf_bytes: number;
  elf_sha256: string;
  lamports_per_byte: number;
  transactions: { count: number; total_fees: number };
  capital: { final_spent: number; peak_drawdown: number; conserved: boolean };
}

export interface Quote {
  /** Decimal USD per SOL, e.g. "55.13". */
  usdPerSol: string;
  source: string;
  /** ISO-8601 time of the quote. */
  at: string;
}

export interface GateInput {
  rehearsal: Rehearsal | null;
  /** The ELF that would be deployed: size and sha256 of the file on disk. */
  elf: { bytes: number; sha256: string } | null;
  quote: Quote | null;
  now: Date;
  /** Ceiling in whole cents (2000 = $20.00); the total must be strictly below it. */
  ceilingCents?: bigint;
  maxQuoteAgeS?: number;
  /** Live rent rate of the target cluster, if read; must equal the rehearsal's. */
  clusterLamportsPerByte?: bigint | null;
  /** Wallets allowlisted at launch (one Allow account + one set_allowed tx each). */
  allowlistWallets?: number;
  /** Additional funded payers (keeper, admission signer…): lamports each. */
  extraPayers?: { name: string; lamports: bigint }[];
  /** Full re-uploads budgeted for failed attempts (fees of every write again). */
  retries?: number;
  /** Priority fee allowance per transaction (lamports). */
  priorityLamportsPerTx?: bigint;
}

export interface GateResult {
  status: Status;
  reasons: string[];
  ceiling_usd: string;
  total_lamports: string | null;
  total_usd: string | null;
  total_cents_rounded_up: string | null;
  headroom_usd: string | null;
  components: Record<string, string>;
  quote: Quote | null;
  elf: { bytes: number; sha256: string } | null;
}

/** "55.13" → 55_130_000 micro-USD. Rejects signs, exponents, >6 decimals. */
export function parseUsdMicros(s: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) return null;
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** lamports × micro-USD/SOL → cents, rounded up. */
export const lamportsToCentsUp = (lamports: bigint, usdMicrosPerSol: bigint) =>
  ceilDiv(lamports * usdMicrosPerSol, LAMPORTS_PER_SOL * 10_000n);
export const centsToUsd = (c: bigint) => `${c < 0n ? "-" : ""}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, "0")}`;

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function decide(i: GateInput): GateResult {
  const ceiling = i.ceilingCents ?? 2000n;
  const reasons: string[] = [];
  const out: GateResult = {
    status: "BLOCKED", reasons, ceiling_usd: centsToUsd(ceiling), total_lamports: null, total_usd: null,
    total_cents_rounded_up: null, headroom_usd: null, components: {}, quote: i.quote, elf: i.elf,
  };

  // ---- inputs that must be known
  const r = i.rehearsal;
  if (!r) reasons.push("rehearsal missing");
  else {
    if (!isNonNegInt(r.capital?.final_spent) || !isNonNegInt(r.capital?.peak_drawdown) || !isNonNegInt(r.transactions?.count) || !isNonNegInt(r.transactions?.total_fees))
      reasons.push("rehearsal incomplete: capital/transactions missing");
    if (r.capital && r.capital.conserved !== true) reasons.push("rehearsal did not conserve lamports");
    if (!/^[0-9a-f]{64}$/.test(r.elf_sha256 ?? "")) reasons.push("rehearsal has no ELF hash");
    if (BigInt(r.lamports_per_byte ?? 0) !== MAINNET_LAMPORTS_PER_BYTE) reasons.push(`rehearsal rent ${r.lamports_per_byte} != mainnet ${MAINNET_LAMPORTS_PER_BYTE} lamports/byte`);
  }
  if (!i.elf) reasons.push("ELF missing");
  else if (r && (i.elf.sha256 !== r.elf_sha256 || i.elf.bytes !== r.elf_bytes))
    reasons.push(`ELF changed since the rehearsal (${i.elf.bytes} B ${i.elf.sha256.slice(0, 12)} vs rehearsed ${r.elf_bytes} B ${String(r.elf_sha256).slice(0, 12)}): re-run core-deploy-rehearsal`);
  if (i.clusterLamportsPerByte !== undefined && i.clusterLamportsPerByte !== null && i.clusterLamportsPerByte !== MAINNET_LAMPORTS_PER_BYTE)
    reasons.push(`cluster rent ${i.clusterLamportsPerByte} != rehearsed ${MAINNET_LAMPORTS_PER_BYTE} lamports/byte`);

  const q = i.quote;
  const micros = q ? parseUsdMicros(q.usdPerSol) : null;
  if (!q) reasons.push("SOL/USD price missing");
  else {
    if (micros === null || micros === 0n) reasons.push(`SOL/USD price unparseable or zero: ${JSON.stringify(q.usdPerSol)}`);
    if (!q.source) reasons.push("SOL/USD price has no source");
    const at = Date.parse(q.at);
    if (!Number.isFinite(at)) reasons.push("SOL/USD price has no valid timestamp");
    else {
      const age = (i.now.getTime() - at) / 1000;
      if (age < -60) reasons.push(`SOL/USD price is from the future (${Math.round(-age)} s)`);
      if (age > (i.maxQuoteAgeS ?? 300)) reasons.push(`SOL/USD price is stale (${Math.round(age)} s old, max ${i.maxQuoteAgeS ?? 300} s)`);
    }
  }
  const allow = i.allowlistWallets ?? 0;
  const retries = i.retries ?? 1;
  if (!isNonNegInt(allow) || !isNonNegInt(retries)) reasons.push("allowlist/retries must be non-negative integers");
  for (const p of i.extraPayers ?? []) if (p.lamports < 0n || !p.name) reasons.push(`extra payer ${p.name || "?"} invalid`);
  if (reasons.length || !r || micros === null) return out;

  // ---- budget (lamports), every component explicit
  const prio = i.priorityLamportsPerTx ?? 250n; // 100,000 µlamports/CU × ≈2,500 CU
  const deployTx = BigInt(r.transactions.count);
  const c: Record<string, bigint> = {
    rehearsed_final_spend: BigInt(Math.max(r.capital.final_spent, r.capital.peak_drawdown)),
    priority_fees: deployTx * prio,
    retries: BigInt(retries) * deployTx * (SIGNATURE_FEE + prio),
    allowlist_rent: BigInt(allow) * (ALLOW_LEN + ACCOUNT_OVERHEAD) * MAINNET_LAMPORTS_PER_BYTE,
    allowlist_fees: BigInt(allow) * (SIGNATURE_FEE + prio),
  };
  for (const p of i.extraPayers ?? []) c[`extra_payer:${p.name}`] = p.lamports;
  const total = Object.values(c).reduce((a, b) => a + b, 0n);
  const cents = lamportsToCentsUp(total, micros);
  out.components = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.toString()]));
  out.total_lamports = total.toString();
  out.total_cents_rounded_up = cents.toString();
  out.total_usd = centsToUsd(cents);
  out.headroom_usd = centsToUsd(ceiling - cents);
  if (cents < ceiling) out.status = "PASS";
  else {
    out.status = "FAIL";
    reasons.push(`$${centsToUsd(cents)} (rounded up) is not strictly below $${centsToUsd(ceiling)}`);
  }
  return out;
}

/** Largest ELF size whose rehearsed-cost model stays strictly under the ceiling (for reports). */
export function maxElfUnder(ceilingCents: bigint, usdMicrosPerSol: bigint, fixedLamports: bigint, perByteLamports: bigint): bigint {
  // fixed + bytes × perByte < ceiling (in lamports, rounded down so the cents round-up still passes)
  const maxLamports = (ceilingCents * LAMPORTS_PER_SOL * 10_000n - 1n) / usdMicrosPerSol;
  return maxLamports <= fixedLamports ? 0n : (maxLamports - fixedLamports) / perByteLamports;
}

// ------------------------------------------------------------------ CLI

function arg(name: string, argv: string[]): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const rehearsalPath = arg("rehearsal", argv);
  const elfPath = arg("elf", argv);
  const read = <T>(p: string | undefined): T | null => {
    try {
      return p ? (JSON.parse(readFileSync(p, "utf8")) as T) : null;
    } catch {
      return null;
    }
  };
  let elf: GateInput["elf"] = null;
  try {
    if (elfPath) {
      const b = readFileSync(elfPath);
      elf = { bytes: b.length, sha256: createHash("sha256").update(b).digest("hex") };
    }
  } catch {
    elf = null;
  }
  const price = arg("price", argv);
  const extra = argv.flatMap((a, i) => (a === "--extra-payer" ? [argv[i + 1]!] : [])).map((s) => {
    const [name, l] = s.split("=");
    return { name: name ?? "", lamports: /^\d+$/.test(l ?? "") ? BigInt(l!) : -1n };
  });
  const res = decide({
    rehearsal: read<Rehearsal>(rehearsalPath),
    elf,
    quote: price ? { usdPerSol: price, source: arg("price-source", argv) ?? "", at: arg("price-at", argv) ?? "" } : null,
    now: new Date(),
    maxQuoteAgeS: arg("max-age", argv) ? Number(arg("max-age", argv)) : undefined,
    clusterLamportsPerByte: arg("cluster-rent", argv) ? BigInt(arg("cluster-rent", argv)!) : undefined,
    allowlistWallets: arg("allowlist", argv) ? Number(arg("allowlist", argv)) : 0,
    extraPayers: extra,
    retries: arg("retries", argv) ? Number(arg("retries", argv)) : 1,
  });
  console.log(JSON.stringify({ gate: "A23", generated_at: new Date().toISOString(), mainnet_writes: "NOT RUN", ...res }, null, 2));
  process.exit(res.status === "PASS" ? 0 : res.status === "FAIL" ? 1 : 2);
}

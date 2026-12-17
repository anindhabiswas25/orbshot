// Exact amounts. Lamports and raw token units stay bigint end to end; the
// display rounds nothing away silently: SOL is shown with up to 9 decimals
// and trailing zeros trimmed to a minimum of 2.

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export function toBig(v: bigint | string | number | null | undefined): bigint | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`unsafe integer amount ${v}`);
    return BigInt(v);
  }
  if (!/^-?\d+$/.test(v)) throw new Error(`not an integer amount: ${v}`);
  return BigInt(v);
}

/** Exact decimal SOL string from lamports, e.g. 133333334n → "0.133333334". */
export function sol(lamports: bigint | string | number | null | undefined, minDecimals = 2): string {
  const l = toBig(lamports);
  if (l === null) return "–";
  const neg = l < 0n;
  const a = neg ? -l : l;
  const whole = a / LAMPORTS_PER_SOL;
  let frac = (a % LAMPORTS_PER_SOL).toString().padStart(9, "0");
  while (frac.length > minDecimals && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${neg ? "−" : ""}${whole.toString()}${frac.length ? "." + frac : ""}`;
}

/** Signed amount with an explicit symbol (never colour alone). */
export function signedSol(lamports: bigint | string | null | undefined): string {
  const l = toBig(lamports);
  if (l === null) return "–";
  if (l === 0n) return "±0.00";
  return l > 0n ? `+${sol(l)}` : sol(l);
}

export function lamports(l: bigint | string | number | null | undefined): string {
  const v = toBig(l);
  if (v === null) return "–";
  const s = (v < 0n ? -v : v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${v < 0n ? "−" : ""}${s}`;
}

/** Raw token units with their decimals, kept separate from SOL. */
export function tokenUnits(raw: bigint | string | null | undefined, decimals: number): string {
  const v = toBig(raw);
  if (v === null) return "–";
  const d = 10n ** BigInt(decimals);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "−" : ""}${a / d}${frac ? "." + frac : ""}`;
}

/** Signed return in parts per billion → percent text with sign, exact to 4 dp (truncated). */
export function returnPct(ppb: string | null | undefined): string {
  if (ppb === null || ppb === undefined) return "–";
  const v = BigInt(ppb);
  // 1% = 10,000,000 ppb; 4 decimals of a percent = 1,000 ppb.
  const neg = v < 0n;
  const a = neg ? -v : v;
  const units = a / 1_000n; // 0.0001 %
  const whole = units / 10_000n;
  const frac = (units % 10_000n).toString().padStart(4, "0");
  const sign = v === 0n ? "±" : neg ? "−" : "+";
  return `${sign}${whole}.${frac}%`;
}

/** Price mantissa with exponent → decimal string (exact). */
export function price(mantissa: string | null | undefined, exponent: number): string {
  if (mantissa === null || mantissa === undefined) return "–";
  const v = BigInt(mantissa);
  if (exponent >= 0) return (v * 10n ** BigInt(exponent)).toString();
  const d = 10n ** BigInt(-exponent);
  const neg = v < 0n;
  const a = neg ? -v : v;
  let frac = (a % d).toString().padStart(-exponent, "0");
  frac = frac.replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${neg ? "−" : ""}${(a / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

export const short = (k: string | null | undefined, n = 4) => (k ? (k.length > 2 * n + 1 ? `${k.slice(0, n)}…${k.slice(-n)}` : k) : "–");

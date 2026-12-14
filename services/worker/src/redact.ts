// Credentials ride in URLs here: the TEE auth token (`?token=`), the RPC
// provider key (`api-key=`) and the Postgres password (`user:pw@`). Library
// errors (fetch, web3.js, pg) can echo those URLs, so every string that is
// logged or stored passes through `redact` first.

const PATTERNS: [RegExp, string][] = [
  [/([?&](?:token|api-key|api_key|apikey|key|access_token)=)[^&\s"'<>]+/gi, "$1***"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)[^\s@/"']+@/gi, "$1***@"],
];

export function redact(s: string): string {
  let out = s;
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}

/** JSON line with BigInt as strings and credentials redacted. */
export const logLine = (o: Record<string, unknown>) =>
  redact(JSON.stringify({ t: new Date().toISOString(), ...o }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

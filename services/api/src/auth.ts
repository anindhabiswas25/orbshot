// Wallet auth (PRD §12.1): Sign-In with Solana challenge, one-time nonce,
// verify the exact issued bytes with the wallet's Ed25519 key, consume
// atomically, then a 15-minute HMAC token. The token is convenience only: it
// never replaces an on-chain signer.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import type { Db } from "./db.ts";

export const CHALLENGE_TTL_S = 300;
export const TOKEN_TTL_S = 900;
const ISSUER = "orbshot-api";
const AUDIENCE = "orbshot";

export interface AuthConfig {
  secret: Buffer;
  domain: string;
  uri: string;
  chainId: string;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function siwsMessage(c: AuthConfig, wallet: string, nonce: string, issuedAt: Date, expiresAt: Date) {
  return [
    `${c.domain} wants you to sign in with your Solana account:`,
    wallet,
    "",
    "Sign in to Orbshot. This does not authorize any transaction or transfer.",
    "",
    `URI: ${c.uri}`,
    "Version: 1",
    `Chain ID: ${c.chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join("\n");
}

export async function challenge(db: Db, c: AuthConfig, wallet: string) {
  new PublicKey(wallet); // throws on a malformed key
  const nonce = randomBytes(32).toString("hex");
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_S * 1000);
  const message = siwsMessage(c, wallet, nonce, issuedAt, expiresAt);
  await db.query(
    "insert into auth_challenges (nonce_hash, wallet, domain, expires_at, message, issued_at) values ($1,$2,$3,$4,$5,$6)",
    [sha(nonce), wallet, c.domain, expiresAt, message, issuedAt],
  );
  // Housekeeping: drop long-expired challenges.
  await db.query("delete from auth_challenges where expires_at < now() - interval '1 hour'");
  return {
    wallet,
    nonce,
    domain: c.domain,
    uri: c.uri,
    version: "1" as const,
    chain_id: c.chainId,
    issued_at: issuedAt.toISOString(),
    expiration_time: expiresAt.toISOString(),
    message,
  };
}

export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function verify(db: Db, c: AuthConfig, wallet: string, message: string, signatureB64: string) {
  const nonce = message.match(/^Nonce: ([0-9a-f]{64})$/m)?.[1];
  if (!nonce) throw new AuthError(400, "BadRequest", "message has no nonce");
  let sig: Buffer;
  let key: PublicKey;
  try {
    sig = Buffer.from(signatureB64, "base64");
    key = new PublicKey(wallet);
  } catch {
    throw new AuthError(400, "BadRequest", "malformed wallet or signature");
  }
  if (sig.length !== 64 || !nacl.sign.detached.verify(new TextEncoder().encode(message), sig, key.toBytes()))
    throw new AuthError(401, "InvalidSignature", "signature does not verify");
  // Exact bytes, wallet, domain, expiry and single use, consumed atomically.
  const r = await db.query(
    `update auth_challenges set consumed_at = now()
     where nonce_hash = $1 and wallet = $2 and domain = $3 and message = $4 and consumed_at is null and expires_at > now()
     returning nonce_hash`,
    [sha(nonce), wallet, c.domain, message],
  );
  if (!r.rowCount) throw new AuthError(401, "ChallengeInvalid", "challenge unknown, expired, already used or altered");
  return issueToken(c.secret, wallet);
}

export function issueToken(secret: Buffer, wallet: string, nowS = Math.floor(Date.now() / 1000)) {
  const header = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const exp = nowS + TOKEN_TTL_S;
  const body = b64u(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: wallet, iat: nowS, exp, jti: randomUUID() }));
  const sig = b64u(createHmac("sha256", secret).update(`${header}.${body}`).digest());
  return { access_token: `${header}.${body}.${sig}`, token_type: "Bearer" as const, expires_at: String(exp), wallet };
}

export interface Claims {
  sub: string;
  exp: number;
  jti: string;
}

/** Verifies signature, issuer, audience, expiry and revocation. */
export async function authenticate(db: Db, secret: Buffer, header: string | undefined): Promise<Claims> {
  const token = header?.match(/^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/)?.[1];
  if (!token) throw new AuthError(401, "Unauthenticated", "missing bearer token");
  const [h, b, s] = token.split(".") as [string, string, string];
  const want = createHmac("sha256", secret).update(`${h}.${b}`).digest();
  const got = Buffer.from(s, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new AuthError(401, "Unauthenticated", "bad token signature");
  let claims: any;
  try {
    if (JSON.parse(Buffer.from(h, "base64url").toString()).alg !== "HS256") throw new Error();
    claims = JSON.parse(Buffer.from(b, "base64url").toString());
  } catch {
    throw new AuthError(401, "Unauthenticated", "malformed token");
  }
  if (claims.iss !== ISSUER || claims.aud !== AUDIENCE) throw new AuthError(401, "Unauthenticated", "wrong issuer or audience");
  if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) throw new AuthError(401, "Unauthenticated", "token expired");
  const revoked = await db.query("select 1 from auth_revocations where jti = $1", [claims.jti]);
  if (revoked.rowCount) throw new AuthError(401, "Unauthenticated", "token revoked");
  return claims as Claims;
}

export async function revoke(db: Db, c: Claims) {
  await db.query("insert into auth_revocations (jti, expires_at) values ($1, to_timestamp($2)) on conflict do nothing", [c.jti, c.exp]);
  await db.query("delete from auth_revocations where expires_at < now()");
}

// API process: devnet preflight, then HTTP + WebSocket.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildApp } from "./app.ts";
import { SolanaChain } from "./chain.ts";
import { connect } from "./db.ts";
import { serveMetrics } from "./metrics.ts";

const root = new URL("../../../", import.meta.url);
const env = (k: string, d?: string) => {
  const v = process.env[k] || d;
  if (v === undefined) throw new Error(`${k} is required`);
  return v;
};
// The V1 (Anchor) surface exists on devnet only. V2 (orbshot-core) runs on
// devnet, localnet (the local combined stack) and mainnet; its own preflight
// (assertProductionTarget) binds the genesis to ORB_NETWORK. ORB_API_V1=off
// serves V2 without the V1 routes, V1 preflight or V1 health.
const network = process.env.ORB_NETWORK ?? "devnet";
if (!["devnet", "localnet", "mainnet"].includes(network)) throw new Error(`ORB_NETWORK must be devnet, localnet or mainnet, got ${network}`);
const v1On = (process.env.ORB_API_V1 ?? (network === "devnet" ? "on" : "off")) === "on";
if (v1On && network !== "devnet") throw new Error("ORB_API_V1=on requires ORB_NETWORK=devnet (the V1 program is devnet-only)");
if (!v1On && !process.env.ORBSHOT_V2_PROGRAM_ID) throw new Error("ORB_API_V1=off needs ORBSHOT_V2_PROGRAM_ID: no surface would be served");

/** HMAC secret for API tokens: a file reference, never the value in env. */
function authSecret(): Buffer {
  const ref = process.env.API_AUTH_SECRET_REF;
  const file = ref ? new URL(ref, root) : new URL("var/api-auth.secret", root);
  if (!existsSync(file)) {
    if (ref) throw new Error(`API_AUTH_SECRET_REF ${ref} not found`);
    mkdirSync(new URL("var/", root), { recursive: true });
    writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  const s = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
  if (s.length < 32) throw new Error("auth secret must be at least 32 bytes of hex");
  return s;
}

const port = Number(env("API_PORT", "8080"));
const host = env("API_HOST", "127.0.0.1");
const publicUrl = env("API_PUBLIC_URL", `http://${host}:${port}`);
const chain = new SolanaChain(env("SOLANA_RPC_URL"));
const pre = v1On ? await chain.preflight() : { v1: "off" };
const db = connect();

// ORB-ENG-004 /v2 (orbshot-core), opt-in: ORBSHOT_V2_PROGRAM_ID + GRANT_ISSUER_KEYPAIR.
async function v2Config() {
  const id = process.env.ORBSHOT_V2_PROGRAM_ID;
  if (!id) return undefined;
  const { Connection, Keypair, PublicKey } = await import("@solana/web3.js");
  const { CoreReader } = await import("@orbshot/sdk/v2");
  const conn = new Connection(env("SOLANA_RPC_URL"), "confirmed");
  const genesisHash = await conn.getGenesisHash();
  const issuer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env("GRANT_ISSUER_KEYPAIR"), "utf8"))));
  // ORB-LAB-001 §A.4: one profile, resolved against the chain at start.
  const sdk = await import("@orbshot/sdk/v2");
  let profile: { kind: "production" } | { kind: "lab"; deployment: { name: string; elfSha256: string } };
  if (sdk.requestedProfile(process.env) === "lab") {
    const lab = await import("@orbshot/sdk/v2/lab"); // absent from production images
    profile = await lab.resolveLabProfile(process.env, lab.connectionProbe(conn), id);
  } else {
    sdk.assertProductionTarget(genesisHash, id, process.env.ORB_NETWORK);
    profile = { kind: "production" };
  }
  return {
    profile,
    key: { cluster: genesisHash, programId: id }, reader: new CoreReader(conn, new PublicKey(id)), grantIssuer: issuer, authSecret: secret,
    genesisHash, network, blockhash: () => conn.getLatestBlockhash("confirmed"),
    txStatus: async (sig: string) => {
      const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
      return st ? { status: st.err ? "failed" : (st.confirmationStatus ?? "processed"), slot: st.slot, err: st.err } : { status: "unknown", slot: null, err: null };
    },
  };
}
/** API_TRUST_PROXY: unset/false = none; otherwise the proxy's address/CIDR list. Never "true" or a bare hop count. */
function trustProxy(v: string | undefined): boolean | string {
  if (!v || v === "false") return false;
  if (v === "true" || /^\d+$/.test(v)) throw new Error("API_TRUST_PROXY must name the proxy address or CIDR (true/hop counts would trust a client-sent X-Forwarded-For)");
  return v;
}
const secret = authSecret();
const { app } = await buildApp(db, chain, {
  v2: await v2Config(),
  auth: { secret, domain: new URL(publicUrl).host, uri: publicUrl, chainId: `solana:${network}` },
  v1: v1On,
  trustProxy: trustProxy(process.env.API_TRUST_PROXY),
  startStream: v1On,
  corsOrigins: (process.env.API_ORIGIN_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  endpoints: {
    tee_rpc: env("MAGIC_TEE_RPC_URL", "https://devnet-tee.magicblock.app").replace(/\/$/, ""),
    er_rpc: env("MAGIC_ER_RPC_URL", "https://devnet.magicblock.app"),
    stream: publicUrl.replace(/^http/, "ws") + "/v1/stream",
  },
  programs: {
    delegation: env("MAGIC_DELEGATION_PROGRAM_ID", "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh"),
    permission: env("MAGIC_PERMISSION_PROGRAM_ID", "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1"),
    vrf: env("MAGIC_VRF_PROGRAM_ID", "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"),
    pyth_verifier: env("PYTH_VERIFIER_PROGRAM_ID", "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"),
  },
  teeValidator: env("MAGIC_TEE_VALIDATOR_ID", "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo"),
  stream: { maxConnectionsPerIp: Number(env("API_WS_MAX_PER_IP", "20")) },
  // Per-IP requests/minute: read, auth, tx.
  rateLimits: env("API_RATE_LIMITS", "600,20,30").split(",").map(Number) as [number, number, number],
});
await app.listen({ port, host });
const metricsPort = Number(process.env.API_METRICS_PORT ?? 9465);
const metrics = metricsPort ? serveMetrics(metricsPort, process.env.API_METRICS_HOST || "127.0.0.1") : null;
console.log(JSON.stringify({ step: "api_listening", url: publicUrl, ...pre }));
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    metrics?.close();
    await app.close();
    await db.end();
    process.exit(0);
  });

// Spike 4 — MagicBlock VRF on devnet base layer (PRD §6, gate G3).
//
// Usage: pnpm spike:vrf
// Proves: one request → scoped callback → pair stored; TS recomputation of the
// PRD §6 rejection-sampling selection matches on-chain; spoofed callback and
// duplicate request are rejected. Records callback latency.
import { BN } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { BASE_RPC, assertDevnet, errorSummary, loadKeypair, pda, programFor, record, sleep } from "./common.ts";

const ASSETS = [1, 2, 6, 13, 14, 15];
const DOMAIN = Buffer.from("orbshot:pair:v1");

/** Independent TS implementation of PRD §6 pair selection. */
export function selectPair(round: PublicKey, randomness: Uint8Array, assets: number[]): [number, number] {
  const n = BigInt(assets.length);
  const m = (n * (n - 1n)) / 2n;
  const limit = ((1n << 64n) / m) * m;
  for (let counter = 0; counter < 32; counter++) {
    const c = Buffer.alloc(4);
    c.writeUInt32LE(counter);
    const h = createHash("sha256").update(DOMAIN).update(round.toBuffer()).update(randomness).update(c).digest();
    const word = h.readBigUInt64LE(0);
    if (word >= limit) continue;
    let idx = word % m;
    for (let i = 0n; i < n; i++) {
      const row = n - 1n - i;
      if (idx < row) return [assets[Number(i)], assets[Number(i + 1n + idx)]];
      idx -= row;
    }
  }
  throw new Error("exhausted");
}

type PairProbe = { requested: boolean; fulfilled: boolean; randomness: number[]; assetX: number; assetY: number; requestedAt: BN; fulfilledAt: BN };

async function main() {
  const conn = new Connection(BASE_RPC, "confirmed");
  await assertDevnet(conn);
  const payer = loadKeypair();
  const program = programFor(conn, payer);
  const ns = (program.account as unknown as Record<string, { fetch(k: PublicKey): Promise<unknown> }>)["pairProbe"];

  const nonce = BigInt(Date.now());
  const nonceLe = Buffer.alloc(8);
  nonceLe.writeBigUInt64LE(nonce);
  const pairProbe = pda([Buffer.from("pair_probe"), payer.publicKey.toBuffer(), nonceLe]);

  const started = Date.now();
  const sig = await program.methods.requestPair(new BN(nonce.toString())).accountsPartial({ payer: payer.publicKey, pairProbe }).rpc();
  record("vrf", { case: "request", sig, pairProbe: pairProbe.toBase58() });

  let probe: PairProbe | null = null;
  for (let i = 0; i < 90; i++) {
    probe = (await ns.fetch(pairProbe)) as PairProbe;
    if (probe.fulfilled) break;
    await sleep(1000);
  }
  const results: boolean[] = [];
  if (!probe?.fulfilled) {
    record("vrf", { case: "callback", pass: false, error: "no callback within 90s" });
    results.push(false);
  } else {
    const local = selectPair(pairProbe, Uint8Array.from(probe.randomness), ASSETS);
    const matches = local[0] === probe.assetX && local[1] === probe.assetY;
    const sigs = await conn.getSignaturesForAddress(pairProbe, { limit: 5 });
    record("vrf", {
      case: "callback",
      pass: matches && probe.assetX < probe.assetY,
      latencyMs: Date.now() - started,
      chainLatencyS: probe.fulfilledAt.sub(probe.requestedAt).toString(),
      randomnessHex: Buffer.from(probe.randomness).toString("hex"),
      onchainPair: [probe.assetX, probe.assetY],
      tsRecomputedPair: local,
      callbackSig: sigs[0]?.signature,
    });
    results.push(matches);
  }

  // Spoofed callback: a random key posing as the VRF identity must be rejected.
  const fake = Keypair.generate();
  try {
    const s = await program.methods
      .consumePair(Array(32).fill(9))
      .accountsPartial({ vrfProgramIdentity: fake.publicKey, pairProbe })
      .signers([fake])
      .rpc();
    record("vrf", { case: "spoofed callback rejected", pass: false, got: s });
    results.push(false);
  } catch (e) {
    record("vrf", { case: "spoofed callback rejected", pass: true, error: errorSummary(e) });
    results.push(true);
  }

  // Duplicate request on the same probe must fail (one request per round).
  try {
    await program.methods.requestPair(new BN(nonce.toString())).accountsPartial({ payer: payer.publicKey, pairProbe }).rpc();
    record("vrf", { case: "duplicate request rejected", pass: false });
    results.push(false);
  } catch (e) {
    record("vrf", { case: "duplicate request rejected", pass: true, error: errorSummary(e) });
    results.push(true);
  }

  const pass = results.every(Boolean);
  record("vrf", { case: "summary", pass });
  if (!pass) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

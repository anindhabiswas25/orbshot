// Upgrade guard (security review: "pause upgrades during active rounds").
//
//   pnpm --filter @orbshot/scripts upgrade-check            before: refuse unless quiescent
//   pnpm --filter @orbshot/scripts upgrade-check -- --after after `solana program deploy`
//
// Before: refuses unless config.active_round is empty, no Round is
// non-terminal, no Vault is open (money still owed) and no ShotRecord is
// delegated. Records back on base are reported (rent only), not blocking.
// Prints the local build's SHA-256.
// After: the deployed program data must equal target/deploy/orbshot.so.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { accounts, assertDevnet, configPda, conn, idl, log, PROGRAM_ID, program, root } from "./devnet.ts";

const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const DELEGATION = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const after = process.argv.includes("--after");
await assertDevnet();

const so = readFileSync(new URL("target/deploy/orbshot.so", root));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function byType(owner: PublicKey, name: string) {
  const disc = idl.accounts.find((a: any) => a.name === name).discriminator as number[];
  return conn.getProgramAccounts(owner, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: anchor.utils.bytes.bs58.encode(Buffer.from(disc)) } }],
  });
}

if (!after) {
  const config = await accounts.config.fetch(configPda);
  const rounds = await byType(PROGRAM_ID, "Round");
  const live = rounds
    .map((r) => ({ key: r.pubkey.toBase58(), round: program.coder.accounts.decode("round", r.account.data) }))
    .filter((r) => !("finalized" in r.round.status || "cancelled" in r.round.status))
    .map((r) => `${r.round.roundId} ${Object.keys(r.round.status)[0]}`);
  const vaults = (await byType(PROGRAM_ID, "Vault")).map((v) => v.pubkey.toBase58());
  const onBase = (await byType(PROGRAM_ID, "ShotRecord")).length;
  // Delegated records are owned by the delegation program; match our layout's discriminator there.
  const delegated = (await byType(DELEGATION, "ShotRecord")).map((s) => s.pubkey.toBase58());
  const state = {
    active_round: config.activeRound.toBase58(),
    paused: config.paused,
    live_rounds: live,
    open_vaults: vaults,
    delegated_records: delegated,
    records_on_base: onBase,
    build_sha256: sha(so),
    build_bytes: so.length,
  };
  log("upgrade_check", state);
  const blockers = [
    !config.activeRound.equals(PublicKey.default) && "an active round",
    live.length && `${live.length} non-terminal round(s)`,
    vaults.length && `${vaults.length} open vault(s)`,
    delegated.length && `${delegated.length} delegated record(s)`,
  ].filter(Boolean);
  if (blockers.length) {
    console.log(`UPGRADE BLOCKED: ${blockers.join(", ")}. Stop the worker's lobby creation (KEEPER_AUTO_CREATE=false) and let rounds finish.`);
    process.exit(1);
  }
  console.log("UPGRADE OK: quiescent. Keep KEEPER_AUTO_CREATE=false until `upgrade-check -- --after` passes.");
} else {
  const pda = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER_V3)[0];
  const pd = (await conn.getAccountInfo(pda, "confirmed"))!;
  const deployed = pd.data.subarray(45, 45 + so.length);
  const ok = sha(deployed) === sha(so) && pd.data.subarray(45 + so.length).every((b) => b === 0);
  log("upgrade_verify", { build_sha256: sha(so), deployed_sha256: sha(deployed), slot: pd.data.readBigUInt64LE(4).toString(), ok });
  if (!ok) {
    console.log("DEPLOYED BYTES DIFFER FROM THE BUILD");
    process.exit(1);
  }
  console.log("UPGRADE VERIFIED");
}
process.exit(0);

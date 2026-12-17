// orbshot-core governance instructions for the runbook (pause / unpause).
//
//   tsx src/v2-governance.ts pause|unpause --admin <pubkey> [--flags N] [--rpc URL]
//       Prints the exact instruction (program, accounts, data) for the admin
//       multisig proposal, plus the current config pause flags read from the
//       RPC. Never signs.
//   tsx src/v2-governance.ts pause|unpause --keypair <admin.json> --send --rpc URL
//       Signs and sends ONLY when the RPC's genesis is not mainnet-beta (local
//       or devnet rehearsal). Mainnet always goes through the multisig.
//
// Pause flags (programs/orbshot-core): bit 0 = admissions. In-flight rounds
// still settle and refund while admissions are paused.
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CoreIx, CoreReader } from "@orbshot/sdk/v2";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const action = process.argv[2];
if (action !== "pause" && action !== "unpause") throw new Error("usage: v2-governance.ts pause|unpause --admin <pubkey> | --keypair <file> --send");
const program = new PublicKey(arg("--program") ?? process.env.ORBSHOT_V2_PROGRAM_ID ?? "EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N");
const rpc = arg("--rpc") ?? process.env.SOLANA_RPC_URL;
const keypair = arg("--keypair");
const kp = keypair ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypair, "utf8")))) : null;
const admin = kp?.publicKey ?? new PublicKey(arg("--admin") ?? (() => { throw new Error("--admin <pubkey> or --keypair <file>"); })());
const flags = Number(arg("--flags") ?? (action === "pause" ? 1 : 0));
const ix = new CoreIx(program).setPause(admin, flags);
const out: Record<string, unknown> = {
  action, program: program.toBase58(), flags,
  instruction: { program_id: ix.programId.toBase58(), accounts: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })), data_hex: Buffer.from(ix.data).toString("hex"), data_base64: Buffer.from(ix.data).toString("base64") },
};
if (rpc) {
  const conn = new Connection(rpc, "confirmed");
  const genesis = await conn.getGenesisHash();
  const cfg = await new CoreReader(conn, program).global().then((g) => g.config).catch(() => null);
  Object.assign(out, { genesis, mainnet: genesis === MAINNET_GENESIS, config_admin: cfg?.admin?.toBase58?.() ?? null, current_pause: cfg?.pause ?? null });
  if (process.argv.includes("--send")) {
    if (!kp) throw new Error("--send needs --keypair");
    if (genesis === MAINNET_GENESIS) throw new Error("refusing to sign on mainnet-beta: submit the printed instruction through the admin multisig");
    const tx = new Transaction().add(ix);
    tx.feePayer = kp.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(kp);
    const sig = await conn.sendRawTransaction(tx.serialize());
    await conn.confirmTransaction(sig, "confirmed");
    const after = await new CoreReader(conn, program).global().then((g) => g.config.pause);
    Object.assign(out, { sent: sig, pause_after: after });
  }
}
console.log(JSON.stringify(out, null, 1));

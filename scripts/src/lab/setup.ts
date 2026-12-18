// Orb lab setup (ORB-LAB-001 §A.5, §C). DEVNET ONLY, valueless test SOL.
//
//   tsx --env-file=../.env src/lab/setup.ts [--fund-from <keypair.json>] [--max-sol 2]
//
// After preflight: creates keys/harness/player5.json (the sixth wallet) if
// missing, allowlists player0..5 on chain (admin = the harness keeper), and
// with --fund-from tops up the keeper and players to fixed targets from that
// devnet wallet, never moving more than --max-sol in total. Prints public
// keys and balances only.
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import { CoreIx, CorePdas } from "@orbshot/sdk/v2";
import { conn, harnessKey, preflight, PROGRAM, ROOT, sendBase } from "./common.ts";

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};

const pf = await preflight();
console.log(JSON.stringify({ step: "preflight", ...pf }));
const p5 = resolve(ROOT, "keys/harness/player5.json");
if (!existsSync(p5)) {
  writeFileSync(p5, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  console.log(JSON.stringify({ step: "created_key", name: "player5" }));
}
const keeper = harnessKey("keeper");
const players = [0, 1, 2, 3, 4, 5].map((i) => harnessKey(`player${i}`));
const ix = new CoreIx(PROGRAM);
const pdas = new CorePdas(PROGRAM);
for (const [i, p] of players.entries()) {
  if (!(await conn.getAccountInfo(pdas.allow(p.publicKey), "confirmed"))) {
    const r = await sendBase([ix.setAllowed(keeper.publicKey, p.publicKey, true)], [keeper]);
    console.log(JSON.stringify({ step: "allowlisted", name: `player${i}`, wallet: p.publicKey.toBase58(), sig: r.sig }));
  }
}

const from = arg("--fund-from");
if (from) {
  const src = Keypair.fromSecretKey(Uint8Array.from(JSON.parse((await import("node:fs")).readFileSync(from, "utf8"))));
  const cap = Math.round(Number(arg("--max-sol") ?? "2") * LAMPORTS_PER_SOL);
  const targets: [string, Keypair, number][] = [
    ["keeper", keeper, 1.2 * LAMPORTS_PER_SOL],
    ...players.map((p, i): [string, Keypair, number] => [`player${i}`, p, 0.16 * LAMPORTS_PER_SOL]),
  ];
  let moved = 0;
  for (const [name, k, target] of targets) {
    const b = await conn.getBalance(k.publicKey, "confirmed");
    const top = Math.min(Math.round(target - b), cap - moved);
    if (top <= 0) continue;
    const r = await sendBase([SystemProgram.transfer({ fromPubkey: src.publicKey, toPubkey: k.publicKey, lamports: top })], [src]);
    moved += top;
    console.log(JSON.stringify({ step: "funded", name, from: src.publicKey.toBase58(), lamports: top, sig: r.sig }));
  }
  console.log(JSON.stringify({ step: "funding_total", lamports: moved, sol: moved / LAMPORTS_PER_SOL }));
}
for (const [name, k] of [["keeper", keeper], ...players.map((p, i) => [`player${i}`, p] as const), ["observer", harnessKey("observer")]] as const) {
  console.log(JSON.stringify({ name, wallet: k.publicKey.toBase58(), sol: (await conn.getBalance(k.publicKey, "confirmed")) / LAMPORTS_PER_SOL }));
}

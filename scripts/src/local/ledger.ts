// Per-wallet financial ledger for the local combined stack (ORB-QA-003 §4).
//
//   tsx src/local/ledger.ts --from 1 --to 120 --out DIR
//
// For every completed round, collects every base-layer transaction that
// touches the round account (join, settlement, mining, claims, closes),
// attributes each account's lamport and token delta to the orbshot-core
// instruction that moved it, and reconciles each actor independently:
//
//   wallet      opening/closing SOL and ORE raw units, entry deposit, mining
//               cap, setup, payer rent, fees, refunds, prize, mining SOL,
//               net ORE, exact signatures. Expected values come from the
//               rules (deposit, cap = extras x unit), the SDK entitlement
//               formula (market), the round's own mining positions, and the
//               account lifecycles (rent paid at creation = rent refunded at
//               close, to the original payer); never from the wallet delta.
//   ore_auth    the wallet's ORE authority: funded at join, deployed principal
//               out once, official returns in, swept at settle, floor kept.
//   vault       nets to zero and is closed.
//   keeper      fees, rent paid and refunded per account, permanent rent.
//   external    accounts created and kept by third-party programs (ORE miner),
//               reported as unrecoverable setup, never as a loss.
//
// Fails (exit 1) on any unexplained lamport or token unit, duplicate payout
// or outstanding liability in a completed round.

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Connection, PublicKey, type VersionedTransactionResponse } from "@solana/web3.js";
import { CorePdas, EXT, finalizedEntitlement, miningTerms, ore, TAG } from "@orbshot/sdk/v2";
import { BASE_RPC, ROOT } from "./env.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const FROM = BigInt(arg("--from", "1")!);
const TO = BigInt(arg("--to", "100000")!);
const OUT = resolve(arg("--out", resolve(ROOT, "var/local/ledger"))!);
const API = arg("--api", "http://127.0.0.1:8091")!;
const conn = new Connection(BASE_RPC, "confirmed");
const deployment = JSON.parse((await import("node:fs")).readFileSync(resolve(ROOT, "var/local/deployment.json"), "utf8"));
const PROGRAM = new PublicKey(deployment.program_id);
const pdas = new CorePdas(PROGRAM);
const keeper = new PublicKey(deployment.keys.keeper.pubkey);
const TAGNAME = new Map<number, string>(Object.entries(TAG).map(([k, v]) => [Number(v), k]));
const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

async function api(path: string) {
  const r = await fetch(API + path);
  if (!r.ok) return null;
  return ((await r.json()) as { data: any }).data;
}

async function signaturesFor(addr: PublicKey) {
  const out: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(addr, { before, limit: 1000 }, "confirmed");
    for (const s of page) if (!s.err) out.push(s.signature);
    if (page.length < 1000) break;
    before = page.at(-1)!.signature;
  }
  return out.reverse();
}

const txCache = new Map<string, VersionedTransactionResponse>();
async function tx(sig: string) {
  let t = txCache.get(sig);
  if (!t) {
    t = (await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))!;
    txCache.set(sig, t);
  }
  return t;
}

interface Move { sig: string; slot: number; tags: string[]; delta: bigint; created: boolean; closed: boolean; pre: bigint; post: bigint; feePayer: boolean; fee: bigint }

/** Per-account movement in one transaction, attributed to its orbshot-core instruction tags. */
function moves(t: VersionedTransactionResponse, sig: string) {
  const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta?.loadedAddresses }).keySegments().flat();
  const tags = t.transaction.message.compiledInstructions.filter((ix) => keys[ix.programIdIndex]!.equals(PROGRAM)).map((ix) => TAGNAME.get(ix.data[0]!) ?? `tag${ix.data[0]}`);
  const m = new Map<string, Move>();
  keys.forEach((k, i) => {
    const pre = BigInt(t.meta!.preBalances[i]!), post = BigInt(t.meta!.postBalances[i]!);
    m.set(k.toBase58(), { sig, slot: t.slot, tags, delta: post - pre, created: pre === 0n && post > 0n, closed: pre > 0n && post === 0n, pre, post, feePayer: i === 0, fee: i === 0 ? BigInt(t.meta!.fee) : 0n });
  });
  const tok = new Map<string, bigint>();
  for (const b of t.meta?.postTokenBalances ?? []) if (b.mint === EXT.oreMint.toBase58() && b.owner) tok.set(b.owner, (tok.get(b.owner) ?? 0n) + BigInt(b.uiTokenAmount.amount));
  for (const b of t.meta?.preTokenBalances ?? []) if (b.mint === EXT.oreMint.toBase58() && b.owner) tok.set(b.owner, (tok.get(b.owner) ?? 0n) - BigInt(b.uiTokenAmount.amount));
  return { m, tags, tok };
}

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const has = (mv: Move, t: string) => mv.tags.includes(t);

const rounds: any[] = [];
const failures: string[] = [];
const cfg = await api("/v2/config");
const entryLamports = BigInt(cfg.rules.entryLamports);
const floorRent = BigInt(await conn.getMinimumBalanceForRentExemption(0));
const extraUnit = BigInt(cfg.rules.extraUnitLamports ?? cfg.rules.extra_unit_lamports ?? 10_000_000);

for (let id = FROM; id <= TO; id++) {
  const r = await api(`/v2/rounds/${id}`);
  if (!r) break;
  const result = await api(`/v2/rounds/${id}/result`);
  const entries = (await api(`/v2/rounds/${id}/entries`)) ?? [];
  const mining = await api(`/v2/rounds/${id}/mining`);
  const roundKey = pdas.round(id);
  const vault = pdas.vault(roundKey);
  const sigs = await signaturesFor(roundKey);
  const txs = await Promise.all(sigs.map(async (s) => ({ s, ...moves(await tx(s), s) })));
  // Complete = result published and the cleanup queue closed every account.
  const completed = !!result?.completed && (await dbCleanup(id)) === "done";
  const R: any = { round_id: id.toString(), status: r.status, completed, official_round_id: r.official_round_id, winners: result?.winners ?? [], signatures: sigs.length, wallets: [], actors: {}, checks: [] };
  const check = (name: string, ok: boolean, detail: unknown) => {
    R.checks.push({ name, ok, detail });
    if (!ok && completed) failures.push(`round ${id}: ${name} ${j(detail)}`);
  };

  // ------------------------------------------------ market entitlement (SDK formula)
  let funded = 0, valid = 0, winners = 0;
  for (const e of entries) {
    funded |= 1 << e.seat;
    if (e.market && e.market.length > 0) valid |= 1 << e.seat;
  }
  for (const s of result?.winners ?? []) winners |= 1 << s;

  for (const e of entries) {
    const w = new PublicKey(e.wallet);
    const W = w.toBase58();
    const auth = pdas.oreAuth(w);
    const entryKey = pdas.entry(roundKey, w);
    const mine = (k: PublicKey) => txs.map((t) => t.m.get(k.toBase58())).filter((x): x is Move => !!x);
    const wm = mine(w), am = mine(auth), em = mine(entryKey);
    const terms = miningTerms(e.extras, extraUnit);
    const pos = mining?.positions?.find((p: any) => p.seat === e.seat);
    const comps = Object.fromEntries((await dbReceipts(id, W)).map((c) => [c.component, c]));

    // Expected market (refund when cancelled, SDK entitlement when finalized).
    const expMarket = r.status === "CANCELLED" ? entryLamports : winners ? finalizedEntitlement(e.seat, funded, entryLamports, valid, winners) : entryLamports;
    const join = wm.filter((x) => has(x, "join_round"));
    const joinTx = join[0];
    const vaultIn = joinTx ? txs.find((t) => t.s === joinTx.sig)!.m.get(vault.toBase58())?.delta ?? 0n : 0n;
    const authIn = joinTx ? (txs.find((t) => t.s === joinTx.sig)!.m.get(auth.toBase58())?.delta ?? 0n) : 0n;
    const createdInJoin = joinTx ? [...txs.find((t) => t.s === joinTx.sig)!.m.entries()].filter(([k, v]) => v.created && k !== auth.toBase58()) : [];
    const entryRent = em.find((x) => x.created)?.post ?? 0n;
    const entryRefund = em.find((x) => x.closed)?.pre ?? 0n;
    const entryRefundTo = em.find((x) => x.closed) ? txs.find((t) => t.s === em.find((x) => x.closed)!.sig)!.m : null;
    const walletMinerRent = sum(createdInJoin.filter(([k]) => k === pdas.walletMiner(w).toBase58()).map(([, v]) => v.post));
    const setup = authIn - terms.cap;
    const fees = sum(wm.map((x) => x.fee));
    const market = sum(wm.filter((x) => has(x, "claim_for")).map((x) => x.delta + x.fee));
    const claimTxs = wm.filter((x) => has(x, "claim_for") && x.delta + x.fee > 0n);
    const solPaid = sum(wm.filter((x) => has(x, "settle_mining_sol")).map((x) => x.delta + x.fee));
    // Unused principal goes straight back to the wallet in deploy_ore / release_unused.
    const released = sum(wm.filter((x) => has(x, "deploy_ore") || has(x, "release_unused")).map((x) => x.delta + x.fee));
    const rentBack = sum(wm.filter((x) => x.tags.some((t) => t.startsWith("close_"))).map((x) => x.delta + x.fee));
    const actual = sum(wm.map((x) => x.delta));
    const expReleased = BigInt(pos?.released ?? (e.extras > 0 ? terms.cap : 0));
    // A skipped position (no deploy) releases the cap and returns the whole unused setup.
    const deployedAny = am.some((x) => has(x, "deploy_ore"));
    const setupReturned = e.extras > 0 && !deployedAny ? setup : 0n;
    const expected = -entryLamports - terms.cap - setup - entryRent - walletMinerRent - fees + expReleased + expMarket + solPaid + entryRefund;
    const tokens = sum(txs.map((t) => t.tok.get(W) ?? 0n));
    // ORE authority: funded once at join; at deploy pays principal to the
    // official round, rent of a new ORE miner and the release back to the
    // wallet; official returns arrive at checkpoint; settle sweeps everything
    // (returns + floor) to the wallet, leaving it at zero.
    const minerKey = ore.miner(auth).toBase58();
    const minerRent = sum(txs.filter((t) => t.m.get(minerKey)?.created).map((t) => t.m.get(minerKey)!.post));
    const authDeploy = -sum(am.filter((x) => has(x, "deploy_ore")).map((x) => x.delta));
    const deployedOut = authDeploy - minerRent - (released > 0n && am.some((x) => has(x, "deploy_ore")) ? released : 0n);
    const authNet = sum(am.map((x) => x.delta));
    const officialIn = sum(am.filter((x) => has(x, "checkpoint")).map((x) => x.delta));
    const sweptOut = -sum(am.filter((x) => has(x, "settle_mining_sol")).map((x) => x.delta));
    const authPre = am[0]?.pre ?? 0n;
    const floorTopUp = authPre < floorRent ? floorRent - authPre : 0n;
    const setupResidual = setup - minerRent - floorTopUp;

    const L = {
      wallet: W, seat: e.seat, extras: e.extras, signatures: [...new Set(wm.map((x) => x.sig))],
      opening_lamports: wm[0]?.pre ?? null, closing_lamports: wm.at(-1)?.post ?? null, net_lamports: actual,
      entry: { deposit: entryLamports, vault_in: vaultIn, cap: terms.cap, unit: terms.unit, dust: terms.dust, setup, entry_rent: entryRent, wallet_miner_rent: walletMinerRent, fees },
      market: { expected: expMarket, paid: market, receipt: comps.market?.amount_paid ?? null, claim_txs: claimTxs.length },
      mining: { requested_mask: pos?.requested_mask ?? 0, executed_mask: pos?.executed_mask ?? 0, deployed_principal: deployedOut, position_deployed: pos?.deployed ?? "0", released, position_released: pos?.released ?? "0", official_returns: officialIn, swept: sweptOut, sol_paid: solPaid, receipt_sol: comps.mining_sol?.amount_paid ?? null, ore_auth_net: authNet },
      skip_reason: pos?.skip_reason ?? null, state: pos?.state ?? null,
      setup: { total: setup, returned_unused: setupReturned, ore_miner_rent_external: minerRent, authority_floor: floorTopUp, residual: setupResidual, permanent_wallet_miner_rent: walletMinerRent },
      ore_raw_units: { delta: tokens, receipt: comps.ore?.raw_units ?? null },
      rent: { entry_paid: entryRent, entry_refunded: entryRefund, refunded_to_wallet: rentBack },
      unexplained_lamports: actual - expected,
    };
    R.wallets.push(L);
    const S = `seat ${e.seat}`;
    check(`${S} vault receives exactly the deposit`, vaultIn === entryLamports, { vault_in: vaultIn });
    check(`${S} market paid equals SDK entitlement`, !completed || market === expMarket, { market, expMarket });
    check(`${S} market paid equals receipt`, comps.market == null || BigInt(comps.market.amount_paid) === market, { market, receipt: comps.market?.amount_paid });
    check(`${S} at most one paying claim`, claimTxs.length <= 1, { claims: claimTxs.map((x) => x.sig) });
    check(`${S} mining SOL equals receipt and the authority sweep`, (comps.mining_sol == null || BigInt(comps.mining_sol.amount_paid) === solPaid) && solPaid === sweptOut, { solPaid, sweptOut, receipt: comps.mining_sol?.amount_paid });
    check(`${S} deployed principal counted once (authority outflow = position)`, deployedOut === BigInt(pos?.deployed ?? 0), { deployedOut, position: pos?.deployed });
    check(`${S} ORE raw units equal receipt`, comps.ore == null || BigInt(comps.ore.raw_units ?? 0) === tokens, { tokens, receipt: comps.ore?.raw_units });
    check(`${S} entry rent returned to the wallet that paid it`, !completed || entryRefund === 0n || (entryRefund === entryRent && (entryRefundTo?.get(W)?.delta ?? 0n) + (entryRefundTo?.get(W)?.fee ?? 0n) >= entryRefund), { entryRent, entryRefund });
    check(`${S} zero unexplained lamports`, actual === expected, { actual, expected });
    if (completed && e.extras > 0) {
      const closing = am.at(-1)?.post ?? 0n;
      check(`${S} ORE authority swept to zero (floor returned)`, closing === 0n && authNet === -authPre, { closing, authNet, authPre });
      check(`${S} released principal equals cap - deployed (+ unused setup when skipped)`, released === expReleased && expReleased === (deployedAny ? terms.cap - BigInt(pos?.deployed ?? 0) : terms.cap + setupReturned), { released, expReleased, setupReturned, cap: terms.cap, deployed: pos?.deployed, skip_reason: pos?.skip_reason });
      check(`${S} sweep equals official returns + floor`, deployedAny ? sweptOut === officialIn + floorTopUp + authPre : sweptOut === 0n && officialIn === 0n, { sweptOut, officialIn, floorTopUp, authPre });
      check(`${S} setup = new ORE miner rent + floor (+ checkpoint fee)`, !deployedAny || setupResidual === 0n || setupResidual === 10_000n, { setup, minerRent, floorTopUp, setupResidual });
    }
  }

  // ------------------------------------------------ vault, keeper, external
  const vm = txs.map((t) => t.m.get(vault.toBase58())).filter((x): x is Move => !!x);
  const vaultNet = sum(vm.map((x) => x.delta));
  const vaultNow = await conn.getAccountInfo(vault, "confirmed");
  R.actors.vault = { net: vaultNet, closed: !vaultNow };
  const km = txs.map((t) => t.m.get(keeper.toBase58())).filter((x): x is Move => !!x);
  const kRentPaid: bigint[] = [], kRentBack: bigint[] = [];
  const createdBy = new Map<string, { rent: bigint; payer: string; owner?: string }>();
  for (const t of txs) {
    const payer = [...t.m.entries()].find(([, v]) => v.feePayer)?.[0];
    for (const [k, v] of t.m) if (v.created) createdBy.set(k, { rent: v.post, payer: payer ?? "?" });
  }
  for (const t of txs) for (const [k, v] of t.m) if (v.closed && createdBy.get(k)?.payer === keeper.toBase58()) kRentBack.push(v.pre);
  for (const [, c] of createdBy) if (c.payer === keeper.toBase58()) kRentPaid.push(c.rent);
  R.actors.keeper = { fees: sum(km.map((x) => x.fee)), net: sum(km.map((x) => x.delta)), rent_paid: sum(kRentPaid), rent_refunded: sum(kRentBack) };
  // Third-party accounts created during the round and still open (ORE miner/automation): permanent setup.
  const external: any[] = [];
  for (const [k, c] of createdBy) {
    const a = await conn.getAccountInfo(new PublicKey(k), "confirmed");
    if (a && !a.owner.equals(PROGRAM) && !a.owner.equals(EXT.system)) external.push({ account: k, owner: a.owner.toBase58(), rent: BigInt(a.lamports), payer: c.payer });
  }
  R.actors.external = external;
  check("vault nets to zero and is closed", !completed || (vaultNet === 0n && !vaultNow), R.actors.vault);
  check("no outstanding seats", !completed || (result?.outstanding_seats ?? []).length === 0, result?.outstanding_seats);
  check("round account closed after completion", !completed || !(await conn.getAccountInfo(roundKey, "confirmed")), {});
  rounds.push(R);
}

async function dbCleanup(id: bigint) {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: (process.env.DATABASE_URL ?? "").replace(/\/[^/]+$/, "/orbshot_local") });
  await c.connect();
  try {
    return ((await c.query(`select state from round_cleanup where cluster=$1 and program_id=$2 and round_id=$3`, [deployment.genesis, deployment.program_id, id.toString()])).rows[0]?.state as string | undefined) ?? null;
  } finally {
    await c.end();
  }
}

async function dbReceipts(id: bigint, wallet: string) {
  const { default: pg } = await import("pg");
  const url = (process.env.DATABASE_URL ?? "").replace(/\/[^/]+$/, "/orbshot_local");
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const q = await c.query(`select component, amount_due, amount_paid, raw_units, finalized_slot, signature from settlement_components where cluster=$1 and program_id=$2 and round_id=$3 and wallet=$4`, [deployment.genesis, deployment.program_id, id.toString(), wallet]);
    return q.rows as { component: string; amount_due: string | null; amount_paid: string; raw_units: string | null; finalized_slot: string | null; signature: string | null }[];
  } finally {
    await c.end();
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, "ledger.jsonl"), rounds.map((r) => j(r)).join("\n") + "\n");
const done = rounds.filter((r) => r.completed);
const bySeats = new Map<number, number>();
for (const r of done) bySeats.set(r.wallets.length, (bySeats.get(r.wallets.length) ?? 0) + 1);
const summary = {
  rounds: rounds.length, completed: done.length, by_seats: Object.fromEntries(bySeats), statuses: Object.fromEntries([...new Set(rounds.map((r) => r.status))].map((s) => [s, rounds.filter((r) => r.status === s).length])),
  wallet_rows: done.reduce((a, r) => a + r.wallets.length, 0),
  unexplained_lamports: done.reduce((a, r) => a + r.wallets.reduce((b: bigint, w: any) => b + (w.unexplained_lamports < 0n ? -w.unexplained_lamports : w.unexplained_lamports), 0n), 0n),
  duplicate_payouts: done.reduce((a, r) => a + r.wallets.filter((w: any) => w.market.claim_txs > 1).length, 0),
  deployed_principal: done.reduce((a, r) => a + r.wallets.reduce((b: bigint, w: any) => b + w.mining.deployed_principal, 0n), 0n),
  external_accounts: done.reduce((a, r) => a + r.actors.external.length, 0),
  external_rent: done.reduce((a, r) => a + r.actors.external.reduce((b: bigint, x: any) => b + x.rent, 0n), 0n),
  keeper_fees: done.reduce((a, r) => a + r.actors.keeper.fees, 0n),
  keeper_rent_paid: done.reduce((a, r) => a + r.actors.keeper.rent_paid, 0n),
  keeper_rent_refunded: done.reduce((a, r) => a + r.actors.keeper.rent_refunded, 0n),
  failures,
};
writeFileSync(resolve(OUT, "ledger-summary.json"), j(summary) + "\n");
console.log(j({ ...summary, failures: failures.slice(0, 20), failure_count: failures.length }));
process.exit(failures.length ? 1 : 0);

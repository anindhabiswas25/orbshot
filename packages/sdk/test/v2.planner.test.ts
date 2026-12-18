// A07 mapping golden vectors (independent Python reference) and the round
// planner's state machine (keeper / CLI recovery).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { actionInstructions, CoreIx, fromHex, hex, launchProfile, mapSeed, oreMap, planRound, proofTarget, tileMask, type EntryAccount, type RoundAccount, type RoundSnapshot } from "../src/v2/index.ts";

// Quote integers ≥ 2^53 so u64 values survive JSON.parse exactly.
const vectors = JSON.parse(readFileSync(new URL("../../../prototypes/reference/mapping_vectors.json", import.meta.url), "utf8").replace(/:\s*(\d{16,})/g, ': "$1"'));

test("A07: TypeScript map equals the independent Python golden vectors", () => {
  for (const c of vectors.cases) {
    const input = {
      programId: fromHex(c.program_id), cluster: fromHex(c.genesis_hash), orbshotRound: BigInt(c.orbshot_round), officialRound: BigInt(c.official_round),
      rulesHash: fromHex(c.rules_hash), vrfOutput: fromHex(c.vrf_output),
    };
    assert.equal(hex(mapSeed(input)), c.seed);
    const m = oreMap(input)!;
    assert.deepEqual(m, c.map);
    assert.equal(tileMask(m, c.selection), c.mask);
  }
});

test("A07: 10,000 generated maps are 25 distinct cells with 56 misses", () => {
  let seed = 1n;
  for (let n = 0; n < 10_000; n++) {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    const out = new Uint8Array(32);
    new DataView(out.buffer).setBigUint64(0, seed, true);
    const m = oreMap({ programId: new Uint8Array(32), cluster: new Uint8Array(32), orbshotRound: BigInt(n), officialRound: 7n, rulesHash: new Uint8Array(32), vrfOutput: out })!;
    assert.equal(new Set(m).size, 25);
    assert.ok(m.every((c) => c >= 0 && c < 81));
    const all = Array.from({ length: 81 }, (_, i) => i);
    assert.equal(all.filter((c) => !m.includes(c)).length, 56);
  }
});

// ------------------------------------------------------------------ planner

const W = Array.from({ length: 4 }, () => Keypair.generate().publicKey);

function round(p: Omit<Partial<RoundAccount>, "masks"> & { flags?: number; masks?: Partial<RoundAccount["masks"]> }): RoundAccount {
  const flags = p.flags ?? 0;
  const names = { READY: 1, PAIR_REQUESTED: 2, PAIR_SELECTED: 4, HAS_BEST: 8, MAP_REQUESTED: 16, MAPPED: 32, OUTCOME: 64, COMPLETED: 128 } as const;
  const masks = { funded: 0b111, shot: 0, delegated: 0, registered: 0, scored: 0, valid: 0, winner: 0, mining: 0, market: 0, release: 0b111, resolved: 0b111, noDeploy: 0b111, checkpoint: 0, sol: 0, ore: 0, closed: 0, ...p.masks };
  return {
    status: "OPEN", aux: 0, cancelReason: 0, roundId: 1n, officialRound: 100n, rulesHash: new Uint8Array(32), createdSlot: 0n, offerDeadline: 15n,
    prepDeadline: 75n, sealedAt: 0n, t0: 30n, tLock: 42n, tEnd: 48n, settleDeadline: 168n, assetX: 1, assetY: 2, entryCount: 3, validCount: 0,
    winnerCount: 0, winningSquare: null, openPrices: [0n, 0n], closePrices: [0n, 0n], x: 0n, y: 0n, bestScore: 0n, grossDeposits: 300_000_000n,
    claimedTotal: 0n, miningReserved: 0n, miningDeployed: 0n, miningReleased: 0n, miningSolPaid: 0n, orePaid: 0n, selectionCommit: new Uint8Array(32),
    map: [], mapSeed: new Uint8Array(32), oreEntropy: new Uint8Array(32), rentPayer: W[3]!, roster: [],
    ...p, flags, masks, has: (f: keyof typeof names) => (flags & names[f]) !== 0,
  } as RoundAccount;
}
const entry = (seat: number, e: Partial<EntryAccount> = {}) => ({ seat, wallet: W[seat]!, miningState: "DISABLED", market: [255, 255], extraCells: [255, 255, 255], ...e }) as EntryAccount;
const snap = (r: RoundAccount, x: Partial<RoundSnapshot> = {}): RoundSnapshot => ({
  round: r, rules: launchProfile(), entries: [entry(0), entry(1), entry(2)], shots: {}, evidence: { open: false, close: false },
  board: { roundId: 100n, endSlot: 1000n }, now: { unix: 0n, slot: 500n }, deploymentsPaused: false, orePinOk: true, ...x,
});
const kinds = (s: RoundSnapshot) => planRound(s).map((a) => a.kind);

test("planner: lobby and preparation", () => {
  assert.deepEqual(kinds(snap(round({}))), ["wait"]);
  assert.deepEqual(kinds(snap(round({}), { now: { unix: 15n, slot: 0n } })), ["seal_lobby"]);
  const prep = round({ status: "PREPARING" });
  assert.deepEqual(kinds(snap(prep, { now: { unix: 20n, slot: 0n } })), ["request_pair", "init_shot", "init_shot", "init_shot"]);
  assert.deepEqual(kinds(snap(round({ status: "PREPARING", flags: 2 | 4, masks: { shot: 0b111 } }), { now: { unix: 20n, slot: 0n } })), ["schedule_round"]);
  assert.deepEqual(kinds(snap(prep, { now: { unix: 75n, slot: 0n } })), ["cancel_timeout"], "prep deadline wins");
});

test("planner: shot lane and settlement", () => {
  const sched = round({ status: "SCHEDULED", flags: 2 | 4 });
  const base = Object.fromEntries(W.slice(0, 3).map((w) => [w.toBase58(), "base" as const]));
  assert.deepEqual(kinds(snap(sched, { shots: base, now: { unix: 20n, slot: 0n } })), ["delegate_shot", "delegate_shot", "delegate_shot"]);
  assert.deepEqual(kinds(snap(sched, { now: { unix: 30n, slot: 0n } })), ["cancel_timeout"], "not ready at t0 cancels");
  const live = round({ status: "SCHEDULED", flags: 1 | 2 | 4 });
  const del = Object.fromEntries(W.slice(0, 3).map((w) => [w.toBase58(), "delegated" as const]));
  assert.deepEqual(kinds(snap(live, { shots: del, now: { unix: 48n, slot: 0n }, evidence: { open: true, close: false } })), ["submit_snapshot", "per:seal_and_return_shot", "per:seal_and_return_shot", "per:seal_and_return_shot"]);
  const settling = round({ status: "SETTLING", flags: 1 | 2 | 4, masks: { registered: 0b111, scored: 0b111 } });
  assert.deepEqual(kinds(snap(settling, { now: { unix: 50n, slot: 0n }, evidence: { open: true, close: true } })), ["finalize_round"]);
  assert.deepEqual(kinds(snap(settling, { now: { unix: 168n, slot: 0n } })), ["cancel_timeout"], "deadline wins over finalize");
});

test("planner: mining, barrier and result", () => {
  const masks = { mining: 0b010, release: 0b101, resolved: 0b101, noDeploy: 0b101, market: 0b111 };
  const e1 = entry(1, { miningState: "RESERVED", market: [3, 17], extraCells: [40, 255, 255] });
  const fin = round({ status: "FINALIZED", flags: 1 | 2 | 4 | 16 | 32, masks, map: [3, ...Array(24).fill(90)] });
  assert.deepEqual(kinds(snap(fin, { entries: [entry(0), e1, entry(2)] })), ["deploy_ore"]);
  assert.deepEqual(kinds(snap(fin, { entries: [entry(0), e1, entry(2)], now: { unix: 0n, slot: 992n } })), ["release_unused"], "guard window → skip");
  assert.deepEqual(kinds(snap(fin, { entries: [entry(0), e1, entry(2)], deploymentsPaused: true })), ["release_unused"]);
  const dep = entry(1, { miningState: "DEPLOYED" });
  const fin2 = round({ status: "FINALIZED", flags: 1 | 2 | 4 | 16 | 32, masks: { ...masks, release: 0b111, resolved: 0b111 }, miningDeployed: 1n });
  assert.deepEqual(kinds(snap(fin2, { entries: [entry(0), dep, entry(2)] })), ["wait"], "awaiting official reset");
  assert.deepEqual(kinds(snap(fin2, { entries: [entry(0), dep, entry(2)], board: { roundId: 101n, endSlot: 2000n } })), ["checkpoint", "record_ore_outcome"]);
  const cp = entry(1, { miningState: "CHECKPOINTED" });
  assert.deepEqual(kinds(snap(round({ status: "FINALIZED", flags: 0xff & ~128, masks: { ...masks, release: 0b111, resolved: 0b111, checkpoint: 0b010 } }), { entries: [entry(0), cp, entry(2)] })), ["settle_mining_sol", "claim_ore"]);
  const done = round({ status: "FINALIZED", flags: 0xff & ~128, masks: { market: 0b111 } });
  assert.deepEqual(kinds(snap(done)), ["publish_result"]);
  const cancelled = round({ status: "CANCELLED", masks: { market: 0b111 } });
  assert.deepEqual(kinds(snap(cancelled)), ["publish_result"], "cancelled before deployment needs no ORE outcome");
  // A normal result needs the verified outcome even with nothing deployed.
  const noDeploy = round({ status: "FINALIZED", flags: 0xff & ~128 & ~64, masks: { market: 0b111 } });
  assert.deepEqual(kinds(snap(noDeploy)), ["wait"], "zero deployments still wait for the official reset");
  assert.deepEqual(kinds(snap(noDeploy, { board: { roundId: 101n, endSlot: 2000n } })), ["record_ore_outcome"]);
  // Missing evidence (ORE closed the round before capture): RECOVERY, never retried, never published.
  const missing = round({ status: "FINALIZED", flags: 0xff & ~128 & ~64, aux: 64, masks: { market: 0b111 } });
  const plan = planRound(snap(missing, { board: { roundId: 101n, endSlot: 2000n } }));
  assert.deepEqual(plan.map((a) => a.kind), ["wait"]);
  assert.match(plan[0]!.reason, /RECOVERY: official outcome missing/);
});

test("planner: close-eligible after the result", () => {
  const r = round({ status: "FINALIZED", flags: 0xff, roster: W.slice(0, 3) });
  const s = snap(r, { shots: { [W[0]!.toBase58()]: "returned" }, open: { vault: true, evidenceOpen: true, evidenceClose: false } });
  assert.deepEqual(kinds(s), ["close_shot", "close_entry", "close_entry", "close_entry", "close_evidence", "close_vault"]);
  assert.deepEqual(kinds(snap(r, { entries: [], open: { vault: false, evidenceOpen: false, evidenceClose: false } })), ["close_round"]);
  // The record closes from the roster even after its entry is gone; the round waits for it.
  const shotOnly = snap(r, { entries: [], shots: { [W[1]!.toBase58()]: "returned" }, open: { vault: false, evidenceOpen: false, evidenceClose: false } });
  assert.deepEqual(planRound(shotOnly).map((a) => [a.kind, a.seat]), [["close_shot", 1]]);
});

test("planner: a record still delegated after a cancelled round is returned before any close", () => {
  // Cancelled at t0 (not ready) after two seats delegated: the records sit in
  // the delegation program until sealed on the PER at t_end.
  const c = round({ status: "CANCELLED", flags: 2 | 4 | 128, roster: W.slice(0, 3), masks: { market: 0b111, closed: 0 } });
  const del = { [W[0]!.toBase58()]: "delegated" as const, [W[1]!.toBase58()]: "delegated" as const, [W[2]!.toBase58()]: "base" as const };
  const closedChildren = { vault: false, evidenceOpen: false, evidenceClose: false };
  const before = snap(c, { entries: [], shots: del, now: { unix: 47n, slot: 0n }, open: closedChildren });
  assert.deepEqual(kinds(before), ["close_shot"], "before t_end only the undelegated record closes; close_round waits");
  const after = snap(c, { entries: [], shots: del, now: { unix: 48n, slot: 0n }, open: closedChildren });
  assert.deepEqual(planRound(after).map((a) => [a.kind, a.seat]), [["per:seal_and_return_shot", 0], ["per:seal_and_return_shot", 1], ["close_shot", 2]]);
  const returned = snap(c, { entries: [], shots: { [W[0]!.toBase58()]: "returned", [W[1]!.toBase58()]: "absent" }, now: { unix: 60n, slot: 0n }, open: closedChildren });
  assert.deepEqual(kinds(returned), ["close_shot"]);
  const never = round({ status: "CANCELLED", flags: 128, tEnd: 0n, roster: W.slice(0, 1), masks: { market: 0b1 } });
  assert.deepEqual(kinds(snap(never, { entries: [], shots: { [W[0]!.toBase58()]: "delegated" }, now: { unix: 999n, slot: 0n }, open: closedChildren })), [], "never scheduled: no seal is possible, nothing closes the round");
});

export const _unused = PublicKey;

test("mark_ready: one seat per instruction, within the packet limit at capacity 20", async () => {
  const { actionInstructions, CoreIx } = await import("../src/v2/index.ts");
  const { Transaction } = await import("@solana/web3.js");
  const roster = Array.from({ length: 20 }, () => Keypair.generate().publicKey);
  const r = round({ status: "SCHEDULED", flags: 2 | 4, roster, masks: { funded: (1 << 20) - 1 } });
  const payer = Keypair.generate();
  const ixs = actionInstructions(new CoreIx(), snap(r), { kind: "mark_ready", seat: 17, wallet: roster[17], priority: 1, reason: "t" } as any, { payer: payer.publicKey } as any)!;
  assert.equal(ixs.length, 1);
  assert.equal(ixs[0]!.keys.length, 3, "round + (shot, delegation record) for seat 17 only");
  assert.deepEqual(Array.from(ixs[0]!.data.subarray(1)), [1, 17]);
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: PublicKey.default.toBase58() }).add(...ixs);
  tx.sign(payer);
  assert.ok(tx.serialize().length <= 1232);
});

test("proofTarget: boundary feeds are looked up by asset id, never by position", () => {
  // Launch profile ids 1..6 sit at positions 0..5. Every one of the 30 ordered
  // pairs must request exactly its own two Lazer feeds (the devnet run found
  // assets[id] asking for the neighbouring feed and failing WrongFeed).
  const rules = launchProfile();
  const feedOf = new Map(rules.assets.map((a) => [a.assetId, a.lazerFeedId]));
  for (const x of rules.assets) for (const y of rules.assets) {
    if (x.assetId === y.assetId) continue;
    const s = snap(round({ assetX: x.assetId, assetY: y.assetId, t0: 30n, tEnd: 48n }));
    assert.deepEqual(proofTarget(s, 0), { timestampUs: 30_000_000n, feeds: [feedOf.get(x.assetId), feedOf.get(y.assetId)] });
    assert.deepEqual(proofTarget(s, 1).feeds, [feedOf.get(x.assetId), feedOf.get(y.assetId)]);
  }
  assert.throws(() => proofTarget(snap(round({ assetX: 7, assetY: 1 })), 0), /asset 7 not in rules/);
});

test("keeper: delegate_shot carries that seat's mark_ready in the same transaction", () => {
  const ix = new CoreIx();
  const s = snap(round({ status: "SCHEDULED", flags: 2 | 4, roster: [W[0]!, W[1]!, W[2]!] }), { now: { unix: 20n, slot: 0n } });
  const ixs = actionInstructions(ix, s, { kind: "delegate_shot", wallet: W[1]!, seat: 1, priority: 0, reason: "" }, { payer: W[3]! });
  assert.equal(ixs!.length, 2);
  assert.equal(ixs![0]!.data[0], 18, "delegate_shot first");
  assert.equal(ixs![1]!.data[0], 19, "then mark_ready");
  assert.deepEqual(Array.from(ixs![1]!.data), [19, 1, 1], "one seat: seat 1");
});


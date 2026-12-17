// Independent rescue keeper (ORB-QA-003 §2): acts only on steps the primary
// left pending past the grace period, captures the ORE outcome with a short
// grace, and raises deadline alerts before ORE closes the bound round.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { CoreReader, decodeRound, launchProfile, type Submit } from "@orbshot/sdk/v2";
import { encodeEntry, encodeRound, world, type RoundInit } from "@orbshot/sdk/v2/testkit";
import { rescueDecision, rescuePass } from "../src/rescue.ts";

const rules = launchProfile();
const wallets = Array.from({ length: 2 }, () => Keypair.generate().publicKey);
const payer = Keypair.generate().publicKey;

function setup(round: Partial<RoundInit>, board = { roundId: 10n, endSlot: 5000n }, slot = 100n) {
  const W = world({ rules, admissionSigner: payer, nextRoundId: 6n, board, clock: { slot, unix: 2_000n }, arena: { hasActive: true, activeRound: 5n } });
  const key = W.pdas.round(5n);
  const base: RoundInit = { status: "CANCELLED", roundId: 5n, officialRound: 9n, rulesHash: W.hash, roster: wallets, rentPayer: payer, masks: { funded: 0b11, release: 0b11, resolved: 0b11, no_deploy: 0b11 }, ...round };
  W.f.set(key, encodeRound(base));
  wallets.forEach((w, seat) => W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key })));
  return { ...W, key, base };
}

test("rescue: nothing is sent while the primary is within its grace period", async () => {
  const W = setup({});
  const s = (await new CoreReader(W.f).snapshot(5n))!;
  const seen = new Map<string, number>();
  const t0 = 1_000_000;
  assert.deepEqual(rescueDecision(s, seen, t0, null).run, [], "first sighting starts the clock");
  assert.deepEqual(rescueDecision(s, seen, t0 + 29_000, null).run, []);
  assert.deepEqual(rescueDecision(s, seen, t0 + 30_000, null).run, ["claim_for"], "refunds overdue after 30 s");
});

test("rescue: overdue refunds are paid to the recorded wallets; a second keeper's duplicate costs nothing", async () => {
  const W = setup({});
  const sent: string[] = [];
  const submit: Submit = async (ixs, _k, a) => {
    assert.ok(ixs[0]!.keys[3]!.pubkey.equals(wallets[a.seat!]!), "recipient is the wallet on chain");
    sent.push(`${a.kind}:${a.seat}`);
    const r = decodeRound(W.f.map.get(W.key.toBase58())!.data);
    W.base.masks = { ...W.base.masks, market: r.masks.market | (1 << a.seat!) };
    W.f.set(W.key, encodeRound(W.base));
    return { signature: `s${a.seat}`, status: "confirmed" };
  };
  const state = new Map<string, number>();
  const conn = { getAccountInfo: async () => null } as any;
  const o = { cluster: "c", payer, window: 10n };
  await rescuePass(new CoreReader(W.f), conn, submit, state, { ...o, nowMs: 0 });
  assert.deepEqual(sent, []);
  const p = await rescuePass(new CoreReader(W.f), conn, submit, state, { ...o, nowMs: 31_000 });
  assert.deepEqual(sent.sort(), ["claim_for:0", "claim_for:1"]);
  assert.equal(p[0]!.ran[0], "claim_for");
  const again = await rescuePass(new CoreReader(W.f), conn, submit, state, { ...o, nowMs: 62_000 });
  assert.ok(again.every((x) => x.ran.every((k) => k !== "claim_for")), "paid seats are not planned again");
});

test("rescue: the ORE outcome is captured with the short grace; deadline alerts escalate", async () => {
  // Finalized, market paid, nothing deployed; the official round 9 has reset (board 10).
  const W = setup({ status: "FINALIZED", flags: ["READY", "PAIR_REQUESTED", "PAIR_SELECTED"], masks: { funded: 0b11, market: 0b11, release: 0b11, resolved: 0b11, no_deploy: 0b11 } }, { roundId: 10n, endSlot: 9_000n }, 50_000n);
  const s = (await new CoreReader(W.f).snapshot(5n))!;
  const seen = new Map<string, number>();
  rescueDecision(s, seen, 0, 100_000n);
  const d = rescueDecision(s, seen, 10_000, 55_000n);
  assert.deepEqual(d.run, ["record_ore_outcome"]);
  assert.deepEqual(d.alerts.map((a) => [a.kind, a.severity, a.slots_left]), [["ORE_OUTCOME_CAPTURE_DEADLINE", "warning", "5000"]]);
  const late = rescueDecision(s, seen, 10_000, 51_000n);
  assert.equal(late.alerts[0]!.severity, "critical");
  assert.deepEqual(rescueDecision(s, seen, 10_000, 200_000n).alerts, [], "far from the deadline: no alert");
  // Missing evidence recorded on chain: critical RECOVERY alert, never retried.
  const M = setup({ status: "FINALIZED", aux: 64, flags: ["READY"], masks: { funded: 0b11, market: 0b11, release: 0b11, resolved: 0b11, no_deploy: 0b11 } }, { roundId: 10n, endSlot: 9_000n }, 50_000n);
  const m = rescueDecision((await new CoreReader(M.f).snapshot(5n))!, new Map(), 99_000, null);
  assert.deepEqual(m.run, []);
  assert.deepEqual(m.alerts.map((a) => a.kind), ["ORE_OUTCOME_MISSING"]);
});

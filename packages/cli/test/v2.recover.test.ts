// RPC-only recovery (ORB-ENG-004 §8) against a simulated chain: each
// submitted action applies its effect to the fake accounts, so commands run
// to a fixed point exactly as they would against a validator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CoreReader, decodeRound, finalizedEntitlement, foldSelection, launchProfile, mapFromSeed, type Submit } from "@orbshot/sdk/v2";
import { encodeArena, encodeEntry, encodeRound, world, type RoundInit } from "@orbshot/sdk/v2/testkit";
import { inspect, runRecovery, verifyProof } from "../src/recover.ts";

const rules = launchProfile();
const wallets = Array.from({ length: 3 }, () => Keypair.generate().publicKey);
const payer = Keypair.generate().publicKey;

function setup(round: Partial<RoundInit>) {
  const W = world({ rules, admissionSigner: payer, nextRoundId: 6n, board: { roundId: 10n, endSlot: 5000n }, clock: { slot: 100n, unix: 2_000n }, arena: { hasActive: true, activeRound: 5n } });
  const key = W.pdas.round(5n);
  const base: RoundInit = { status: "CANCELLED", roundId: 5n, officialRound: 9n, rulesHash: W.hash, roster: wallets, rentPayer: payer, masks: { funded: 0b111, release: 0b111, resolved: 0b111, no_deploy: 0b111 }, ...round };
  W.f.set(key, encodeRound(base));
  wallets.forEach((w, seat) => W.f.set(W.pdas.entry(key, w), encodeEntry({ seat, wallet: w, round: key })));
  return { ...W, key, base };
}

test("claim recovers every unpaid seat to its recorded wallet, then stops", async () => {
  const W = setup({});
  const sent: string[] = [];
  const submit: Submit = async (ixs, _key, a) => {
    sent.push(`${a.kind}:${a.seat}`);
    // claim_for pays the wallet recorded in the Entry (account 3), not the payer.
    assert.ok(ixs[0]!.keys[3]!.pubkey.equals(wallets[a.seat!]!));
    const r = decodeRound(W.f.map.get(W.key.toBase58())!.data);
    W.f.set(W.key, encodeRound({ ...W.base, masks: { ...W.base.masks, market: r.masks.market | (1 << a.seat!) } }));
    W.base.masks = { ...W.base.masks, market: r.masks.market | (1 << a.seat!) };
    return { signature: `sig${a.seat}`, status: "confirmed" };
  };
  const reports = await runRecovery(new CoreReader(W.f), 5n, "claim", submit, { cluster: "c", payer });
  assert.deepEqual(sent.sort(), ["claim_for:0", "claim_for:1", "claim_for:2"]);
  const again = await runRecovery(new CoreReader(W.f), 5n, "claim", submit, { cluster: "c", payer });
  assert.equal(again[0]!.results.length, 0, "nothing left to claim: zero additional money movement");
  assert.ok(reports.length >= 1);
});

test("--wallet limits recovery to one recorded wallet", async () => {
  const W = setup({});
  const sent: number[] = [];
  const submit: Submit = async (_i, _k, a) => {
    sent.push(a.seat!);
    return { signature: null, status: "failed" };
  };
  await runRecovery(new CoreReader(W.f), 5n, "claim", submit, { cluster: "c", payer, wallet: wallets[1] });
  assert.deepEqual(sent, [1]);
});

test("finish-round drives a paid cancelled round to publish_result, then close-eligible", async () => {
  const W = setup({ masks: { funded: 0b111, market: 0b111, release: 0b111, resolved: 0b111, no_deploy: 0b111 } });
  const kinds: string[] = [];
  const submit: Submit = async (_i, _k, a) => {
    kinds.push(a.kind);
    if (a.kind === "publish_result") {
      W.f.set(W.key, encodeRound({ ...W.base, flags: ["COMPLETED"], masks: { funded: 0b111, market: 0b111, release: 0b111, resolved: 0b111, no_deploy: 0b111 } }));
      W.f.set(W.pdas.arena(), encodeArena({ hasActive: false, lastResultRound: 5n }));
    }
    return { signature: "s", status: "confirmed" };
  };
  await runRecovery(new CoreReader(W.f), 5n, "finish-round", submit, { cluster: "c", payer, maxSteps: 3 });
  assert.equal(kinds[0], "publish_result");
  const s = (await new CoreReader(W.f).snapshot(5n))!;
  assert.deepEqual(inspect(s).outstanding, []);
  assert.ok(inspect(s).next.some((n) => n.kind === "close_entry"), "rent reclaim is offered after the result");
});

test("verify-proof recomputes commitment, winners, entitlements and map", async () => {
  const seed = new Uint8Array(32).fill(3);
  const map = mapFromSeed(seed)!;
  const picks: [number, number][] = [[10, 20], [11, 255], [255, 255]];
  const scores = [5_000_000n, 1_000_000n, 0n];
  // Registration order 2,0,1 (not seat order).
  let commit: Uint8Array = new Uint8Array(32);
  for (const seat of [2, 0, 1]) commit = foldSelection(commit, seat, picks[seat]!, [255, 255, 255]);
  const masks = { funded: 0b111, registered: 0b111, scored: 0b111, valid: 0b011, winner: 0b010, market: 0b111, release: 0b111, resolved: 0b111, no_deploy: 0b111 };
  const W = setup({ status: "FINALIZED", flags: ["MAPPED", "COMPLETED"], selectionCommit: commit, map, mapSeed: seed, masks });
  wallets.forEach((w, seat) =>
    W.f.set(W.pdas.entry(W.key, w), encodeEntry({ seat, wallet: w, round: W.key, market: picks[seat], score: scores[seat], flags: 7, marketPaid: finalizedEntitlement(seat, 0b111, rules.entryLamports, 0b011, 0b010) })),
  );
  const s = (await new CoreReader(W.f).snapshot(5n))!;
  const v = verifyProof(s, [2, 0, 1]);
  assert.ok(v.ok, JSON.stringify(v.checks));
  assert.deepEqual(v.checks.map((c) => [c.name, c.ok]), [["selection_commit", true], ["winners", true], ["entitlements", true], ["ore_map", true], ["completion_barrier", true]]);
  assert.equal(verifyProof(s, [0, 1, 2]).checks[0]!.ok, false, "wrong registration order is a mismatch");
  assert.equal(verifyProof(s).checks[0]!.ok, null, "without event history the commitment is reported unverified, not failed");

  // A tampered payout is caught.
  W.f.set(W.pdas.entry(W.key, wallets[1]!), encodeEntry({ seat: 1, wallet: wallets[1]!, round: W.key, market: picks[1], score: scores[1], flags: 7, marketPaid: 1n }));
  const bad = verifyProof((await new CoreReader(W.f).snapshot(5n))!, [2, 0, 1]);
  assert.equal(bad.ok, false);
  void PublicKey;
});

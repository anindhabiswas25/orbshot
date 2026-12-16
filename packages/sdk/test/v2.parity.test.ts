// SDK v2 ↔ orbshot-core parity: every byte-level contract is compared with
// fixtures/orbshot-core/parity.json, which the Rust test
// programs/orbshot-core/tests/parity_fixture.rs writes from the program's
// own types (and the instruction bytes the SBF suite actually sends).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  CorePdas, CoreIx, decodeRules, encodeGrant, encodeRules, foldSelection, fromHex, hex, launchProfile, LEN, mapCallerSeed, mapSeed,
  miningTerms, OFFSETS, oreMap, ore, permissionPda, PROGRAM_ERRORS, rulesHash, selectOrderedPair, TAG, tileMask, vrfCallerSeed, vrfIdentity,
  CORE_PROGRAM_ID, canonicalSelection, validateSelection, finalizedEntitlement, buildQuote, verifyQuote, parseEventLine,
} from "../src/v2/index.ts";

const fx = JSON.parse(readFileSync(new URL("../../../fixtures/orbshot-core/parity.json", import.meta.url), "utf8"));

test("program id", () => assert.equal(CORE_PROGRAM_ID.toBase58(), fx.program_id));

test("rules encoding and hash", () => {
  const bytes = encodeRules(launchProfile());
  assert.equal(hex(bytes), fx.rules.bytes_hex);
  assert.equal(hex(rulesHash(bytes)), fx.rules.hash_hex);
  assert.deepEqual(encodeRules(decodeRules(bytes)), bytes, "decode∘encode is identity");
});

test("grant bytes", () => {
  const g = fx.grant;
  const bytes = encodeGrant({
    programId: CORE_PROGRAM_ID.toBytes(), cluster: fromHex(fx.cluster_hex), arena: 0, roundId: BigInt(g.round_id),
    officialRound: BigInt(g.official_round), wallet: new PublicKey(g.wallet).toBytes(), seat: g.seat, extras: g.extras,
    nonce: BigInt(g.nonce), expiresAt: BigInt(g.expires_at), rulesHash: fromHex(fx.rules.hash_hex), maxDebit: BigInt(g.max_debit),
    sessionSigner: fromHex(g.session_signer_hex),
  });
  assert.equal(hex(bytes), g.bytes_hex);
});

test("PDAs", () => {
  const p = new CorePdas();
  const wallet = new PublicKey(fx.grant.wallet);
  const round = p.round(42n);
  const want = fx.pdas;
  assert.equal(p.config().toBase58(), want.config);
  assert.equal(p.arena().toBase58(), want.arena);
  assert.equal(p.rules(fromHex(fx.rules.hash_hex)).toBase58(), want.rules);
  assert.equal(round.toBase58(), want.round_42);
  assert.equal(p.vault(round).toBase58(), want.vault);
  assert.equal(p.entry(round, wallet).toBase58(), want.entry);
  assert.equal(p.shot(round, wallet).toBase58(), want.shot);
  assert.equal(p.evidence(round, 0).toBase58(), want.evidence_open);
  assert.equal(p.evidence(round, 1).toBase58(), want.evidence_close);
  assert.equal(p.walletMiner(wallet).toBase58(), want.wallet_miner);
  assert.equal(p.oreAuth(wallet).toBase58(), want.ore_auth);
  assert.equal(ore.miner(p.oreAuth(wallet)).toBase58(), want.ore_miner);
  assert.equal(vrfIdentity().toBase58(), want.vrf_identity);
  assert.equal(p.programIdentity().toBase58(), want.program_identity);
  assert.equal(permissionPda(p.shot(round, wallet)).toBase58(), want.permission);
});

test("ORE map, masks, pair and VRF seeds", () => {
  const input = {
    programId: CORE_PROGRAM_ID.toBytes(), cluster: fromHex(fx.cluster_hex), orbshotRound: 42n, officialRound: 509207n,
    rulesHash: fromHex(fx.rules.hash_hex), vrfOutput: fromHex(fx.map.vrf_output_hex),
  };
  assert.equal(hex(mapSeed(input)), fx.map.seed_hex);
  const m = oreMap(input)!;
  assert.deepEqual(m, fx.map.map);
  assert.equal(new Set(m).size, 25);
  assert.equal(tileMask(m, [10, 20, 30]), fx.map.mask_10_20_30);
  const round = new CorePdas().round(42n).toBytes();
  assert.deepEqual(selectOrderedPair(round, fromHex(fx.pair.randomness_hex), fx.pair.asset_ids), fx.pair.selected);
  assert.equal(hex(vrfCallerSeed(round, fromHex(fx.rules.hash_hex))), fx.seeds.vrf_caller_seed_hex);
  assert.equal(hex(foldSelection(new Uint8Array(32), 3, [10, 20], [30, 255, 255])), fx.seeds.fold_hex);
  assert.equal(hex(mapCallerSeed(round, 509207n, new Uint8Array(32).fill(0x44))), fx.seeds.map_caller_seed_hex);
});

test("mining terms", () => {
  for (const t of fx.mining_terms) {
    const m = miningTerms(t.extras);
    assert.deepEqual([m.cells, m.cap.toString(), m.unit.toString(), m.dust.toString()], [t.cells, t.cap, t.unit, t.dust]);
  }
});

test("account layouts", () => {
  const camel: Record<string, string> = {};
  for (const [name, offsets] of Object.entries(OFFSETS)) {
    const want = fx.layouts[name];
    for (const [field, off] of Object.entries(offsets)) assert.equal(off, want[field], `${name}.${field}`);
    if (name in LEN) assert.equal((LEN as Record<string, number>)[name], want.__len, `${name} length`);
    camel[name] = name;
  }
  assert.equal(fx.masks_base, OFFSETS.Round.m);
});

test("error catalogue and instruction tags", () => {
  PROGRAM_ERRORS.forEach((name, i) => assert.equal(fx.errors[String(6000 + i)], name));
  assert.equal(PROGRAM_ERRORS.length, Object.keys(fx.errors).length);
  for (const [name, t] of Object.entries(fx.tags)) assert.equal((TAG as Record<string, number>)[name], t, name);
});

test("instruction encodings match the SBF suite", () => {
  const g = fx.grant;
  const ix = new CoreIx();
  const grant = {
    programId: CORE_PROGRAM_ID.toBytes(), cluster: fromHex(fx.cluster_hex), arena: 0, roundId: 42n, officialRound: 509207n,
    wallet: new PublicKey(g.wallet).toBytes(), seat: 7, extras: 2, nonce: 99n, expiresAt: 1800000015n, rulesHash: fromHex(fx.rules.hash_hex),
    maxDebit: 125000000n, sessionSigner: fromHex(g.session_signer_hex),
  };
  // Signature bytes are taken from the fixture's precompile data (offset 48..112).
  const ed = fromHex(fx.ix.ed25519_join_hex);
  const [edIx, join] = ix.join(grant, ed.slice(48, 112), ed.slice(16, 48));
  assert.equal(hex(edIx!.data), fx.ix.ed25519_join_hex);
  assert.equal(hex(join!.data), fx.ix.join_round_hex);
  assert.deepEqual(
    join!.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })),
    fx.ix.join_round_accounts,
  );
  const wallet = new PublicKey(g.wallet);
  const sel = ix.replaceSelection({ signer: wallet, roundId: 42n, owner: wallet, revision: 3, selection: canonicalSelection([10, 20], [30, 40]) });
  assert.equal(hex(sel.data), fx.ix.replace_selection_hex);
});

test("selection rules", () => {
  assert.deepEqual(validateSelection(canonicalSelection([40, 3], [80, 1, 2]), 3), { market: 2, extras: 3 });
  assert.deepEqual(canonicalSelection([40], [1]).extras, [255, 255, 255], "extras cleared below two market shots");
  assert.throws(() => validateSelection(canonicalSelection([3, 40], [1, 2, 80]), 2), /INVALID_SELECTION/);
  assert.throws(() => validateSelection({ market: [11, 11], extras: [255, 255, 255] }, 0), /DUPLICATE_CELL/);
  assert.throws(() => validateSelection({ market: [3, 40], extras: [3, 255, 255] }, 1), /DUPLICATE_CELL/);
});

test("A05 entitlements", () => {
  const funded = 0b11111;
  const valid = 0b01111;
  const winners = 0b00111;
  const pays = [0, 1, 2, 3, 4].map((s) => finalizedEntitlement(s, funded, 100_000_000n, valid, winners));
  assert.deepEqual(pays, [133_333_334n, 133_333_333n, 133_333_333n, 0n, 100_000_000n]);
  assert.equal(pays.reduce((a, b) => a + b, 0n), 500_000_000n);
});

test("quote hash binds every field", () => {
  const q = buildQuote({
    cluster: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", programId: CORE_PROGRAM_ID.toBase58(), roundId: 42n, officialRoundId: 509207n,
    wallet: fx.grant.wallet, seat: 7, offerId: "00000000-0000-4000-8000-000000000001", grantNonce: 99n, sessionSigner: null,
    rulesHash: fx.rules.hash_hex, extras: 2, entryLamports: 100_000_000n, extraUnitLamports: 10_000_000n,
    rent: { entry: 3_229_440n, walletMiner: 1_670_400n, oreMiner: 6_124_800n, authorityFloor: 890_880n }, walletMinerExists: false,
    oreMiner: { exists: false, checkpointFee: 0n }, authorityLamports: 0n, checkpointFee: 10_000n, setupCapMax: 10_000_000n,
    networkFeeCap: 10_000n, expiresAtUnix: 1_800_000_015n, deployBeforeSlot: 490_000_292n, feePayer: fx.grant.wallet,
  });
  assert.equal(q.mining_cap_lamports, "20000000");
  assert.equal(q.unit_lamports, "5000000");
  assert.equal(q.setup_cap_lamports, (6_124_800n + 10_000n + 890_880n).toString());
  assert.ok(verifyQuote(q));
  assert.ok(!verifyQuote({ ...q, max_wallet_debit_lamports: "1" }), "changed debit invalidates the quote");
});

test("event decoding", () => {
  const parts = ["orb2", Buffer.from([16]), Buffer.from(new BigUint64Array([42n]).buffer), Buffer.from([1]), Buffer.from(new Uint32Array([5]).buffer),
    Buffer.from(new Uint32Array([5]).buffer), Buffer.from(new BigUint64Array([10_000_000n]).buffer), Buffer.from(new BigUint64Array([6_134_800n]).buffer)];
  const line = "Program data: " + parts.map((p) => Buffer.from(p).toString("base64")).join(" ");
  const ev = parseEventLine(line)!;
  assert.equal(ev.name, "mining.deployed");
  assert.equal(ev.roundId, 42n);
  assert.equal(ev.fields.deployed, "10000000");
});

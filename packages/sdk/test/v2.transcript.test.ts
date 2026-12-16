// Transcript parity: every orbshot-core instruction that succeeded in the
// real SBF e2e round (programs/orbshot-core/tests/e2e.rs, against the
// compiled program plus real ORE, VRF, DLP and Pyth programs) must be
// rebuilt byte-for-byte — data, account order, signer and writable flags —
// by the SDK v2 builders. Produced by `cargo test -p orbshot-core --test e2e`
// at target/orbshot-core/transcript-e2e.json.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { CoreIx, CorePdas, fromHex, hex, pythEd25519Ix, readLe, snapshotInstructions, TAG, type Selection } from "../src/v2/index.ts";

const path = new URL("../../../target/orbshot-core/transcript-e2e.json", import.meta.url);
const present = existsSync(path);
const T = present ? JSON.parse(readFileSync(path, "utf8")) : null;

type Rec = { tag: number; data: string; accounts: [string, boolean, boolean][] };
const NAMES = Object.fromEntries(Object.entries(TAG).map(([k, v]) => [v, k])) as Record<number, string>;
/** Not SDK surface: oracle-signed VRF callbacks (built by the VRF oracle, not by us). */
const NOT_SDK = new Set([TAG.consume_pair, TAG.consume_mapping]);

test("SDK v2 rebuilds every instruction of the real e2e round", { skip: !present && "run `cargo test -p orbshot-core --test e2e` first" }, () => {
  const ix = new CoreIx();
  const p = new CorePdas();
  const keeper = new PublicKey(T.keeper);
  const rulesHash = fromHex(T.rules_hash);
  const wallets: PublicKey[] = T.context.wallets.map((w: string) => new PublicKey(w));
  const session = new PublicKey(T.context.session);
  const official: bigint[] = T.context.official_rounds.map((x: number) => BigInt(x));
  const rounds = [1n, 2n];
  const pk = (s: string) => new PublicKey(s);

  const candidates = (rec: Rec): TransactionInstruction[] => {
    const d = fromHex(rec.data);
    const a0 = pk(rec.accounts[0]![0]);
    const out: TransactionInstruction[] = [];
    for (const id of rounds) {
      const each = (f: (w: PublicKey) => TransactionInstruction | TransactionInstruction[]) => {
        for (const w of wallets) {
          const r = f(w);
          out.push(...(Array.isArray(r) ? r : [r]));
        }
      };
      switch (rec.tag) {
        case TAG.initialize_config: out.push(ix.initializeConfig({
          authority: a0, admin: new PublicKey(d.slice(1, 33)), admissionSigner: new PublicKey(d.slice(33, 65)), cluster: d.slice(65, 97),
          oreProgramData: new PublicKey(d.slice(97, 129)), oreProgramSlot: readLe(d, 129, 8),
        })); break;
        case TAG.publish_rules: out.push(ix.publishRules(a0, d.slice(1))); break;
        case TAG.set_pause: out.push(ix.setPause(a0, d[1]!)); break;
        case TAG.set_ore_pin: out.push(ix.setOrePin(a0, readLe(d, 1, 8))); break;
        case TAG.set_allowed: out.push(ix.setAllowed(a0, new PublicKey(d.slice(1, 33)), d[33] === 1)); break;
        case TAG.set_admission_signer: out.push(ix.setAdmissionSigner(a0, new PublicKey(d.slice(1, 33)))); break;
        case TAG.propose_admin: out.push(ix.proposeAdmin(a0, d.slice(1).some((b) => b !== 0) ? new PublicKey(d.slice(1, 33)) : null)); break;
        case TAG.accept_admin: out.push(ix.acceptAdmin(a0)); break;
        case TAG.create_round: out.push(ix.createRound({ admissionSigner: a0, payer: pk(rec.accounts[1]![0]), roundId: id, rulesHash })); break;
        case TAG.join_round: each((w) => {
          const g = {
            programId: p.programId.toBytes(), cluster: new Uint8Array(32), arena: 0, roundId: id, officialRound: 0n, wallet: w.toBytes(),
            seat: d[1]!, extras: d[2]!, nonce: readLe(d, 3, 8), expiresAt: readLe(d, 11, 8, true), rulesHash, maxDebit: readLe(d, 19, 8),
            sessionSigner: d.slice(27, 59),
          };
          return ix.join(g, new Uint8Array(64), new Uint8Array(32), Number(readLe(d, 59, 2)))[1]!;
        }); break;
        case TAG.seal_lobby: out.push(ix.sealLobby(id, rulesHash)); break;
        case TAG.cancel_timeout: out.push(ix.cancelTimeout(id)); break;
        case TAG.request_pair: out.push(ix.requestPair(a0, id, rulesHash)); break;
        case TAG.init_shot: each((w) => ix.initShot(a0, id, w)); break;
        case TAG.schedule_round: out.push(ix.scheduleRound(id, rulesHash)); break;
        case TAG.delegate_shot: each((w) => ix.delegateShot(a0, id, w)); break;
        case TAG.mark_ready: {
          const n = d[1]!;
          const seats = Array.from(d.slice(2, 2 + n)).map((seat) => ({ seat, wallet: wallets[seat]! }));
          out.push(ix.markReady(id, seats));
          break;
        }
        case TAG.replace_selection: each((w) => {
          const sel: Selection = { market: [d[5]!, d[6]!], extras: [d[7]!, d[8]!, d[9]!] };
          return [w, session].map((signer) => ix.replaceSelection({ signer, roundId: id, owner: w, revision: Number(readLe(d, 1, 4)), selection: sel }));
        }); break;
        case TAG.seal_and_return_shot: each((w) => ix.sealAndReturnShot(a0, id, w)); break;
        case TAG.submit_snapshot: {
          const msgLen = Number(readLe(d, 4, 2));
          out.push(ix.submitSnapshot({ payer: a0, roundId: id, rulesHash, kind: d[1] as 0 | 1, edIndex: Number(readLe(d, 2, 2)), message: d.slice(6, 6 + msgLen), pythTreasury: pk(T.pyth_treasury) }));
          break;
        }
        case TAG.register_reveal: each((w) => ix.registerReveal(id, w)); break;
        case TAG.score_entry: each((w) => ix.scoreEntry(id, w)); break;
        case TAG.finalize_round: out.push(ix.finalizeRound(id)); break;
        case TAG.claim_for: each((w) => ix.claimFor(id, w)); break;
        case TAG.request_mapping: out.push(ix.requestMapping(a0, id)); break;
        case TAG.deploy_ore: each((w) => official.map((o) => ix.deployOre({ payer: a0, roundId: id, wallet: w, officialRound: o, rulesHash }))); break;
        case TAG.release_unused: each((w) => ix.releaseUnused({ roundId: id, wallet: w, rulesHash })); break;
        case TAG.checkpoint: each((w) => official.map((o) => ix.checkpoint({ payer: a0, roundId: id, wallet: w, officialRound: o }))); break;
        case TAG.settle_mining_sol: each((w) => ix.settleMiningSol(id, w)); break;
        case TAG.claim_ore: each((w) => ix.claimOre(a0, id, w)); break;
        case TAG.record_ore_outcome: for (const o of official) out.push(ix.recordOreOutcome(id, o)); break;
        case TAG.publish_result: out.push(ix.publishResult(id)); break;
        case TAG.close_shot: each((w) => ix.closeShot(id, w, pk(rec.accounts[2]![0]))); break;
        case TAG.close_entry: each((w) => ix.closeEntry(id, w)); break;
        case TAG.close_evidence: out.push(ix.closeEvidence(id, d[1] as 0 | 1, pk(rec.accounts[2]![0]))); break;
        case TAG.close_vault: out.push(ix.closeVault(id, pk(rec.accounts[2]![0]))); break;
        case TAG.close_round: out.push(ix.closeRound(id, pk(rec.accounts[1]![0]))); break;
        default: throw new Error(`no SDK builder mapping for tag ${rec.tag}`);
      }
    }
    return out;
  };

  const shape = (i: TransactionInstruction) => JSON.stringify([hex(i.data), i.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])]);
  const seen = new Map<string, number>();
  let checked = 0;
  for (const rec of T.instructions as Rec[]) {
    if (NOT_SDK.has(rec.tag as never)) continue;
    const want = JSON.stringify([rec.data, rec.accounts]);
    const hit = candidates(rec).some((c) => shape(c) === want);
    assert.ok(hit, `${NAMES[rec.tag]} (tag ${rec.tag}) not reproducible by the SDK:\n${JSON.stringify(rec, null, 1).slice(0, 1500)}`);
    seen.set(NAMES[rec.tag]!, (seen.get(NAMES[rec.tag]!) ?? 0) + 1);
    checked++;
  }
  assert.ok(checked >= 60, `checked ${checked}`);
  // The round must exercise every permissionless settlement path.
  for (const n of ["join_round", "delegate_shot", "replace_selection", "seal_and_return_shot", "submit_snapshot", "register_reveal", "score_entry", "finalize_round", "claim_for", "deploy_ore", "release_unused", "checkpoint", "settle_mining_sol", "claim_ore", "record_ore_outcome", "publish_result", "close_round"]) {
    assert.ok(seen.get(n), `${n} missing from transcript`);
  }
  void keeper;
});

test("Pyth Ed25519 precompile args equal pyth_lazer_solana_contract's for every e2e snapshot", { skip: !present && "run `cargo test -p orbshot-core --test e2e` first" }, () => {
  const snaps = (T.instructions as Rec[]).filter((r) => r.tag === TAG.submit_snapshot);
  const pre: string[] = T.pyth_ed25519;
  assert.ok(snaps.length >= 2);
  assert.equal(pre.length, snaps.length, "one precompile per accepted snapshot");
  snaps.forEach((rec, i) => {
    const d = fromHex(rec.data);
    const message = d.slice(6, 6 + Number(readLe(d, 4, 2)));
    const ours = pythEd25519Ix(message, 1);
    assert.equal(Buffer.from(ours.data).toString("hex"), pre[i]);
    const [ed, sub] = snapshotInstructions(new CoreIx(), {
      payer: new PublicKey(rec.accounts[0]![0]), roundId: 1n, rulesHash: fromHex(T.rules_hash), kind: d[1] as 0 | 1, message, pythTreasury: new PublicKey(T.pyth_treasury),
    });
    assert.equal(Buffer.from(ed!.data).toString("hex"), pre[i]);
    assert.equal(Buffer.from(sub!.data).toString("hex"), rec.data);
  });
});

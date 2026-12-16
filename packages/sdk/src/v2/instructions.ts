// orbshot-core instruction builders. Account orders mirror each handler's
// doc comment in programs/orbshot-core/src/ix/*.rs and the SBF test harness
// (programs/orbshot-core/tests/common/mod.rs); join and replace_selection
// encodings are pinned by fixtures/orbshot-core/parity.json.
// Builders never sign or send.

import { PublicKey, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { concat, i64, u16, u32, u64 } from "./bytes.ts";
import { encodeGrant, ed25519InlineData, type Grant } from "./grant.ts";
import { ata, CORE_PROGRAM_ID, CorePdas, dlp, EXT, ore, permissionPda } from "./ids.ts";
import { rulesHash } from "./rules.ts";
import type { Selection } from "./spec.ts";

export const TAG = {
  initialize_config: 0, publish_rules: 1, set_pause: 2, propose_admin: 3, accept_admin: 4, set_admission_signer: 5, set_ore_pin: 6, set_allowed: 7,
  create_round: 10, join_round: 11, seal_lobby: 12, cancel_timeout: 13, request_pair: 14, consume_pair: 15, schedule_round: 16,
  init_shot: 17, delegate_shot: 18, mark_ready: 19, init_permission: 20, replace_selection: 21, revoke_session: 22,
  seal_and_return_shot: 23, submit_snapshot: 24, register_reveal: 25, score_entry: 26, finalize_round: 27, request_mapping: 28,
  consume_mapping: 29, deploy_ore: 30, release_unused: 31, checkpoint: 32, settle_mining_sol: 33, claim_ore: 34,
  record_ore_outcome: 35, claim_for: 36, publish_result: 37, close_shot: 38, close_entry: 39, close_evidence: 40, close_vault: 41,
  close_round: 42,
} as const;
export type IxName = keyof typeof TAG;

const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });

export class CoreIx {
  readonly pdas: CorePdas;
  constructor(readonly programId: PublicKey = CORE_PROGRAM_ID) {
    this.pdas = new CorePdas(programId);
  }
  private ix(name: IxName, keys: AccountMeta[], args: Uint8Array = new Uint8Array()) {
    return new TransactionInstruction({ programId: this.programId, keys, data: Buffer.from(concat(Uint8Array.of(TAG[name]), args)) });
  }
  private round = (id: bigint) => this.pdas.round(id);

  // ------------------------------------------------------------ admin (governance)
  /** Only the program's upgrade authority may initialize (checked against ProgramData). */
  initializeConfig(p: { authority: PublicKey; admin: PublicKey; admissionSigner: PublicKey; cluster: Uint8Array; oreProgramData: PublicKey; oreProgramSlot: bigint }) {
    return this.ix(
      "initialize_config",
      [w(p.authority, true), w(this.pdas.config()), w(this.pdas.arena()), r(this.pdas.programData()), r(EXT.system)],
      concat(p.admin.toBytes(), p.admissionSigner.toBytes(), p.cluster, p.oreProgramData.toBytes(), u64(p.oreProgramSlot)),
    );
  }
  publishRules(admin: PublicKey, rules: Uint8Array) {
    return this.ix("publish_rules", [w(admin, true), w(this.pdas.config()), w(this.pdas.rules(rulesHash(rules))), r(EXT.system)], rules);
  }
  /** bit0 pauses admissions, bit1 pauses ORE deployments. */
  setPause(admin: PublicKey, flags: number) {
    return this.ix("set_pause", [r(admin, true), w(this.pdas.config())], Uint8Array.of(flags));
  }
  proposeAdmin(admin: PublicKey, next: PublicKey | null) {
    return this.ix("propose_admin", [r(admin, true), w(this.pdas.config())], next ? next.toBytes() : new Uint8Array(32));
  }
  acceptAdmin(pending: PublicKey) {
    return this.ix("accept_admin", [r(pending, true), w(this.pdas.config())]);
  }
  setAdmissionSigner(admin: PublicKey, signer: PublicKey) {
    return this.ix("set_admission_signer", [r(admin, true), w(this.pdas.config())], signer.toBytes());
  }
  /** 0 disables mining; otherwise the ORE ProgramData upgrade slot to pin. */
  setOrePin(admin: PublicKey, oreProgramSlot: bigint) {
    return this.ix("set_ore_pin", [r(admin, true), w(this.pdas.config())], u64(oreProgramSlot));
  }
  /** On-chain beta allowlist entry (created on first use; admin pays rent). */
  setAllowed(admin: PublicKey, wallet: PublicKey, allowed: boolean) {
    return this.ix("set_allowed", [w(admin, true), r(this.pdas.config()), w(this.pdas.allow(wallet)), r(EXT.system)], concat(wallet.toBytes(), Uint8Array.of(allowed ? 1 : 0)));
  }

  // ------------------------------------------------------------ lobby
  createRound(p: { admissionSigner: PublicKey; payer: PublicKey; roundId: bigint; rulesHash: Uint8Array }) {
    const round = this.round(p.roundId);
    return this.ix(
      "create_round",
      [r(p.admissionSigner, true), w(p.payer, true), w(this.pdas.config()), w(this.pdas.arena()), r(this.pdas.rules(p.rulesHash)), w(round), w(this.pdas.vault(round)), r(EXT.oreBoard), r(ore.programData()), r(EXT.system)],
      u64(p.roundId),
    );
  }

  /** [Ed25519 grant verification, join_round]; the precompile must stay at `edIndex`. */
  join(g: Grant, grantSignature: Uint8Array, admissionSigner: Uint8Array, edIndex = 0): TransactionInstruction[] {
    const wallet = new PublicKey(g.wallet);
    const round = this.round(g.roundId);
    const auth = this.pdas.oreAuth(wallet);
    const ed = new TransactionInstruction({ programId: EXT.ed25519, keys: [], data: Buffer.from(ed25519InlineData(admissionSigner, grantSignature, encodeGrant(g))) });
    const args = concat(Uint8Array.of(g.seat, g.extras), u64(g.nonce), i64(g.expiresAt), u64(g.maxDebit), g.sessionSigner, u16(edIndex));
    const join = this.ix(
      "join_round",
      [
        w(wallet, true), r(this.pdas.config()), w(round), w(this.pdas.vault(round)), w(this.pdas.entry(round, wallet)), r(this.pdas.rules(g.rulesHash)),
        r(EXT.ixSysvar), r(EXT.system), w(this.pdas.walletMiner(wallet)), w(auth), r(ore.miner(auth)), r(ore.programData()),
        r(this.pdas.allow(wallet)),
      ],
      args,
    );
    return edIndex === 0 ? [ed, join] : [join, ed];
  }
  sealLobby(roundId: bigint, rulesHash: Uint8Array) {
    return this.ix("seal_lobby", [r(this.pdas.config()), w(this.round(roundId)), r(this.pdas.rules(rulesHash))]);
  }
  cancelTimeout(roundId: bigint) {
    return this.ix("cancel_timeout", [w(this.round(roundId))]);
  }

  // ------------------------------------------------------------ pair and shots
  requestPair(payer: PublicKey, roundId: bigint, rulesHash: Uint8Array) {
    return this.ix("request_pair", [w(payer, true), w(this.round(roundId)), r(this.pdas.rules(rulesHash)), w(EXT.vrfQueue), r(this.pdas.programIdentity()), r(EXT.vrf), r(EXT.slotHashes), r(EXT.system)]);
  }
  initShot(payer: PublicKey, roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    return this.ix("init_shot", [w(payer, true), w(round), r(this.pdas.entry(round, wallet)), w(this.pdas.shot(round, wallet)), r(EXT.system)]);
  }
  scheduleRound(roundId: bigint, rulesHash: Uint8Array) {
    return this.ix("schedule_round", [w(this.round(roundId)), r(this.pdas.rules(rulesHash))]);
  }
  delegateShot(payer: PublicKey, roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    const shot = this.pdas.shot(round, wallet);
    return this.ix("delegate_shot", [
      w(payer, true), w(shot), r(this.programId), w(this.pdas.buffer(shot)), w(dlp.record(shot)), w(dlp.metadata(shot)), r(EXT.system), r(EXT.dlp),
      r(round), r(this.pdas.entry(round, wallet)),
    ]);
  }
  markReady(roundId: bigint, seats: { seat: number; wallet: PublicKey }[]) {
    const round = this.round(roundId);
    const keys: AccountMeta[] = [w(round)];
    for (const s of seats) {
      const shot = this.pdas.shot(round, s.wallet);
      keys.push(r(shot), r(dlp.record(shot)));
    }
    return this.ix("mark_ready", keys, Uint8Array.from([seats.length, ...seats.map((s) => s.seat)]));
  }
  /** PER only. */
  initPermission(payer: PublicKey, roundId: bigint, wallet: PublicKey) {
    const shot = this.pdas.shot(this.round(roundId), wallet);
    return this.ix("init_permission", [w(payer, true), w(shot), w(permissionPda(shot)), r(EXT.acl), w(EXT.magicVault), r(EXT.magic)]);
  }
  /** PER only: owner or entry-bound session key; full replacement at revision+1. */
  replaceSelection(p: { signer: PublicKey; roundId: bigint; owner: PublicKey; revision: number; selection: Selection }) {
    const shot = this.pdas.shot(this.round(p.roundId), p.owner);
    return this.ix("replace_selection", [r(p.signer, true), w(shot), r(permissionPda(shot))], concat(u32(p.revision), Uint8Array.from(p.selection.market), Uint8Array.from(p.selection.extras)));
  }
  /** Base (Entry) or PER (Shot): the owning wallet revokes its session key. */
  revokeSession(wallet: PublicKey, target: PublicKey) {
    return this.ix("revoke_session", [r(wallet, true), w(target)]);
  }
  /** PER only, at or after t_end. */
  sealAndReturnShot(payer: PublicKey, roundId: bigint, wallet: PublicKey) {
    return this.ix("seal_and_return_shot", [w(payer, true), w(this.pdas.shot(this.round(roundId), wallet)), w(EXT.magicContext), r(EXT.magic)]);
  }

  // ------------------------------------------------------------ oracle and settlement
  /** Pair with the Pyth Ed25519 instruction at `edIndex`; message sits at our ix offset 6. */
  submitSnapshot(p: { payer: PublicKey; roundId: bigint; rulesHash: Uint8Array; kind: 0 | 1; message: Uint8Array; edIndex: number; pythTreasury: PublicKey }) {
    const round = this.round(p.roundId);
    return this.ix(
      "submit_snapshot",
      [w(p.payer, true), w(round), r(this.pdas.rules(p.rulesHash)), w(this.pdas.evidence(round, p.kind)), r(EXT.pyth), r(EXT.pythStorage), w(p.pythTreasury), r(EXT.system), r(EXT.ixSysvar)],
      concat(Uint8Array.of(p.kind), u16(p.edIndex), u16(p.message.length), p.message),
    );
  }
  registerReveal(roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    return this.ix("register_reveal", [w(round), w(this.pdas.entry(round, wallet)), r(this.pdas.shot(round, wallet))]);
  }
  scoreEntry(roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    return this.ix("score_entry", [w(round), w(this.pdas.entry(round, wallet))]);
  }
  finalizeRound(roundId: bigint) {
    return this.ix("finalize_round", [w(this.round(roundId))]);
  }
  claimFor(roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    return this.ix("claim_for", [w(round), w(this.pdas.vault(round)), w(this.pdas.entry(round, wallet)), w(wallet)]);
  }

  // ------------------------------------------------------------ mining
  requestMapping(payer: PublicKey, roundId: bigint) {
    return this.ix("request_mapping", [w(payer, true), w(this.round(roundId)), w(EXT.vrfQueue), r(this.pdas.programIdentity()), r(EXT.vrf), r(EXT.slotHashes), r(EXT.system), r(this.pdas.config())]);
  }
  deployOre(p: { payer: PublicKey; roundId: bigint; wallet: PublicKey; officialRound: bigint; rulesHash: Uint8Array }) {
    const round = this.round(p.roundId);
    const auth = this.pdas.oreAuth(p.wallet);
    return this.ix("deploy_ore", [
      w(p.payer, true), r(this.pdas.config()), r(this.pdas.rules(p.rulesHash)), w(round), w(this.pdas.entry(round, p.wallet)), w(p.wallet),
      w(this.pdas.walletMiner(p.wallet)), w(auth), w(ore.automation(auth)), w(EXT.oreBoard), r(EXT.oreConfig), w(ore.miner(auth)),
      w(ore.round(p.officialRound)), w(EXT.oreTreasury), r(EXT.system), r(EXT.ore), w(EXT.oreVar), r(EXT.oreEntropy), r(ore.programData()),
    ]);
  }
  releaseUnused(p: { roundId: bigint; wallet: PublicKey; rulesHash: Uint8Array }) {
    const round = this.round(p.roundId);
    return this.ix("release_unused", [
      r(this.pdas.config()), r(this.pdas.rules(p.rulesHash)), w(round), w(this.pdas.entry(round, p.wallet)), w(p.wallet),
      w(this.pdas.walletMiner(p.wallet)), w(this.pdas.oreAuth(p.wallet)), r(EXT.oreBoard), r(ore.programData()), r(EXT.system),
    ]);
  }
  checkpoint(p: { payer: PublicKey; roundId: bigint; wallet: PublicKey; officialRound: bigint }) {
    const round = this.round(p.roundId);
    const auth = this.pdas.oreAuth(p.wallet);
    return this.ix("checkpoint", [
      w(p.payer, true), w(round), w(this.pdas.entry(round, p.wallet)), w(auth), r(ore.automation(auth)), r(EXT.oreBoard), w(ore.miner(auth)),
      w(ore.round(p.officialRound)), w(EXT.oreTreasury), r(EXT.system), r(EXT.ore),
    ]);
  }
  settleMiningSol(roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    const auth = this.pdas.oreAuth(wallet);
    return this.ix("settle_mining_sol", [w(round), w(this.pdas.entry(round, wallet)), w(wallet), w(this.pdas.walletMiner(wallet)), w(auth), w(EXT.oreBoard), w(ore.miner(auth)), r(EXT.system), r(EXT.ore)]);
  }
  claimOre(payer: PublicKey, roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    const auth = this.pdas.oreAuth(wallet);
    return this.ix("claim_ore", [
      w(payer, true), w(round), w(this.pdas.entry(round, wallet)), r(wallet), w(this.pdas.walletMiner(wallet)), w(auth), w(EXT.oreBoard),
      w(ore.miner(auth)), w(EXT.oreMint), w(ata(auth, EXT.oreMint)), w(EXT.oreTreasury), w(EXT.oreTreasuryAta), r(EXT.system), r(EXT.token),
      r(EXT.ata), r(EXT.ore), w(ata(wallet, EXT.oreMint)),
    ]);
  }
  recordOreOutcome(roundId: bigint, officialRound: bigint) {
    return this.ix("record_ore_outcome", [w(this.round(roundId)), r(EXT.oreBoard), r(ore.round(officialRound))]);
  }
  publishResult(roundId: bigint) {
    return this.ix("publish_result", [w(this.round(roundId)), w(this.pdas.arena())]);
  }

  // ------------------------------------------------------------ close
  closeShot(roundId: bigint, wallet: PublicKey, rentPayer: PublicKey) {
    const round = this.round(roundId);
    return this.ix("close_shot", [w(round), w(this.pdas.shot(round, wallet)), w(rentPayer)]);
  }
  closeEntry(roundId: bigint, wallet: PublicKey) {
    const round = this.round(roundId);
    return this.ix("close_entry", [w(round), w(this.pdas.entry(round, wallet)), w(wallet)]);
  }
  closeEvidence(roundId: bigint, kind: 0 | 1, rentPayer: PublicKey) {
    const round = this.round(roundId);
    return this.ix("close_evidence", [w(round), w(this.pdas.evidence(round, kind)), w(rentPayer)], Uint8Array.of(kind));
  }
  closeVault(roundId: bigint, rentPayer: PublicKey) {
    const round = this.round(roundId);
    return this.ix("close_vault", [w(round), w(this.pdas.vault(round)), w(rentPayer)]);
  }
  closeRound(roundId: bigint, rentPayer: PublicKey) {
    return this.ix("close_round", [w(this.round(roundId)), w(rentPayer)]);
  }
}

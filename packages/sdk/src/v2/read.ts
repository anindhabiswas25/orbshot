// RPC-only chain reads for orbshot-core: build a planner snapshot of one
// round and turn planner actions into instructions. Used by the worker's
// settlement keeper and the CLI recovery commands (PRD §8: recovery must
// work with the API, DB and ordinary worker stopped).

import { snapshotInstructions } from "./oracle.ts";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, type TransactionInstruction } from "@solana/web3.js";
import { readLe } from "./bytes.ts";
import { CORE_PROGRAM_ID, EXT, ore } from "./ids.ts";
import { CoreIx } from "./instructions.ts";
import { ACCOUNT_TAG, decodeArena, decodeBoard, decodeConfig, decodeEntry, decodeRound, decodeShot, LEN, OFFSETS, type EntryAccount, type RoundAccount } from "./layout.ts";
import type { Action, PlanPolicy, RoundSnapshot, ShotLocation } from "./planner.ts";
import { decodeRules, RULES_LEN, type RulesV2 } from "./rules.ts";
import { seatList } from "./spec.ts";

export interface AccountInfoLite {
  data: Uint8Array;
  owner: PublicKey;
  lamports: number;
}

/** The subset of `Connection` the reader needs (a fake in tests). */
export interface AccountSource {
  getMultipleAccountsInfo(keys: PublicKey[]): Promise<(AccountInfoLite | null)[]>;
}

const PAUSE_DEPLOYMENTS = 2;

export interface ChainClock {
  slot: bigint;
  unix: bigint;
}

export function decodeClock(d: Uint8Array): ChainClock {
  return { slot: readLe(d, 0, 8), unix: readLe(d, 32, 8, true) };
}

/** Rent sysvar: lamports_per_byte u64, exemption_threshold f64, burn_percent u8. */
export function decodeRent(d: Uint8Array) {
  const lamportsPerByte = readLe(d, 0, 8);
  const threshold = new DataView(d.buffer, d.byteOffset).getFloat64(8, true);
  /** Same arithmetic as `Rent::minimum_balance` (128-byte account overhead). */
  const minimumBalance = (len: number) => {
    const base = (128n + BigInt(len)) * lamportsPerByte;
    return threshold === 1 ? base : BigInt(Math.floor(Number(base) * threshold));
  };
  return { lamportsPerByte, threshold, minimumBalance };
}

export function decodeRulesAccount(d: Uint8Array): { hash: Uint8Array; rules: RulesV2 } {
  if (d.length !== LEN.Rules || d[0] !== 3) throw new Error("not an orbshot-core Rules account");
  return { hash: d.slice(8, 40), rules: decodeRules(d.slice(40, 40 + RULES_LEN)) };
}

export class CoreReader {
  readonly ix: CoreIx;
  constructor(
    readonly src: AccountSource,
    readonly programId: PublicKey = CORE_PROGRAM_ID,
  ) {
    this.ix = new CoreIx(programId);
  }
  private get p() {
    return this.ix.pdas;
  }

  async many(keys: PublicKey[]) {
    const out: (AccountInfoLite | null)[] = [];
    for (let i = 0; i < keys.length; i += 100) out.push(...(await this.src.getMultipleAccountsInfo(keys.slice(i, i + 100))));
    return out;
  }

  async global() {
    const [cfg, arena, clock, board] = await this.many([this.p.config(), this.p.arena(), SYSVAR_CLOCK_PUBKEY, EXT.oreBoard]);
    if (!cfg || !arena || !clock) throw new Error("orbshot-core config/arena or clock missing");
    return {
      config: decodeConfig(cfg.data),
      arena: decodeArena(arena.data),
      clock: decodeClock(clock.data),
      board: board ? decodeBoard(board.data) : null,
    };
  }

  /** The rules every new round is created with (Config.active_rules). */
  async activeRules(): Promise<RulesV2> {
    const g = await this.global();
    const [acc] = await this.many([this.p.rules(g.config.activeRules)]);
    if (!acc) throw new Error("active rules account missing");
    return decodeRulesAccount(acc.data).rules;
  }

  /**
   * Wallets (base58) holding an active on-chain beta allowlist entry. Only an
   * account owned by this program, of the exact Allow layout, with
   * `allowed == 1` and a matching wallet counts; anything else is not listed.
   */
  async allowlisted(wallets: string[]): Promise<Set<string>> {
    const keys = wallets.map((w) => new PublicKey(w));
    const accs = await this.many(keys.map((k) => this.p.allow(k)));
    const out = new Set<string>();
    accs.forEach((a, i) => {
      if (!a || !a.owner.equals(this.programId) || a.data.length !== LEN.Allow || a.data[0] !== ACCOUNT_TAG.Allow) return;
      if (a.data[OFFSETS.Allow.allowed] !== 1) return;
      if (!Buffer.from(a.data.slice(OFFSETS.Allow.wallet, OFFSETS.Allow.wallet + 32)).equals(Buffer.from(keys[i]!.toBytes()))) return;
      out.add(wallets[i]!);
    });
    return out;
  }

  /** Cluster rent from the sysvar (never hard-coded: it changes by feature gate). */
  async rent() {
    const [r] = await this.many([SYSVAR_RENT_PUBKEY]);
    if (!r) throw new Error("rent sysvar missing");
    return decodeRent(r.data);
  }

  /** Reads ORE ProgramData's upgrade slot; `ok` iff it equals the pinned slot. */
  async orePin(pinnedSlot: bigint) {
    const [pd] = await this.many([ore.programData()]);
    const slot = pd && pd.data.length >= 12 ? readLe(pd.data, 4, 8) : null;
    return { slot, ok: slot === pinnedSlot };
  }

  /** Full planner snapshot for one round; null if the round account is gone. */
  async snapshot(roundId: bigint): Promise<(RoundSnapshot & { roundKey: PublicKey }) | null> {
    const g = await this.global();
    const roundKey = this.p.round(roundId);
    const [ra] = await this.many([roundKey]);
    if (!ra) return null;
    const round = decodeRound(ra.data);
    const rulesKey = this.p.rules(round.rulesHash);
    const wallets = round.roster.filter((w): w is PublicKey => !!w);
    const keys = [
      rulesKey, this.p.vault(roundKey), this.p.evidence(roundKey, 0), this.p.evidence(roundKey, 1), ore.programData(),
      ...wallets.flatMap((w) => [this.p.entry(roundKey, w), this.p.shot(roundKey, w)]),
    ];
    const accs = await this.many(keys);
    const [rulesAcc, vault, evOpen, evClose, orePd] = accs;
    if (!rulesAcc) throw new Error("rules account missing");
    const { rules } = decodeRulesAccount(rulesAcc.data);
    const entries: EntryAccount[] = [];
    const shots: Record<string, ShotLocation> = {};
    const rentPayers: Record<string, PublicKey> = {};
    if (evOpen) rentPayers["evidence:0"] = new PublicKey(evOpen.data.slice(216, 248));
    if (evClose) rentPayers["evidence:1"] = new PublicKey(evClose.data.slice(216, 248));
    wallets.forEach((w, i) => {
      const e = accs[5 + 2 * i];
      const s = accs[6 + 2 * i];
      if (e) entries.push(decodeEntry(e.data));
      shots[w.toBase58()] = shotLocation(s ?? null, this.programId);
      if (s?.owner.equals(this.programId)) rentPayers[`shot:${w.toBase58()}`] = new PublicKey(s.data.slice(188, 220));
    });
    const oreSlot = orePd && orePd.data.length >= 12 ? readLe(orePd.data, 4, 8) : null;
    return {
      roundKey,
      round,
      rules,
      entries,
      shots,
      evidence: { open: !!evOpen, close: !!evClose },
      board: g.board ? { roundId: g.board.roundId, endSlot: g.board.endSlot } : null,
      now: { unix: g.clock.unix, slot: g.clock.slot },
      deploymentsPaused: (g.config.pause & PAUSE_DEPLOYMENTS) !== 0,
      orePinOk: oreSlot === g.config.oreProgramSlot,
      open: { vault: !!vault, evidenceOpen: !!evOpen, evidenceClose: !!evClose },
      rentPayers,
    };
  }

  /**
   * Raw account bytes of a finished round (round, rules, entries) plus its
   * record locations and evidence flags, taken before the rent sweep closes
   * the accounts. `restoreSnapshot` rebuilds the same read views from it, so
   * the API can serve a round after closure without trusting a summary.
   */
  async archive(roundId: bigint): Promise<RoundArchive | null> {
    const s = await this.snapshot(roundId);
    if (!s) return null;
    const wallets = s.round.roster.filter((w): w is PublicKey => !!w);
    const [ra, rules, ...es] = await this.many([s.roundKey, this.p.rules(s.round.rulesHash), ...wallets.map((w) => this.p.entry(s.roundKey, w))]);
    if (!ra || !rules) return null;
    const b64 = (d: Uint8Array) => Buffer.from(d).toString("base64");
    return {
      version: 1, round_id: roundId.toString(), round: b64(ra.data), rules: b64(rules.data),
      entries: es.filter((e): e is AccountInfoLite => !!e).map((e) => b64(e.data)),
      evidence: s.evidence, shots: s.shots, slot: s.now.slot.toString(), unix: s.now.unix.toString(),
    };
  }

  /** Round ids worth inspecting: the active one plus a window of recent ids. */
  async discover(window = 20n): Promise<{ id: bigint; key: PublicKey; status: string; completed: boolean }[]> {
    const g = await this.global();
    const top = g.config.nextRoundId;
    const ids: bigint[] = [];
    for (let id = top > window ? top - window : 1n; id < top; id++) ids.push(id);
    const keys = ids.map((id) => this.p.round(id));
    const accs = await this.many(keys);
    const out: { id: bigint; key: PublicKey; status: string; completed: boolean }[] = [];
    accs.forEach((a, i) => {
      if (!a) return;
      const r = decodeRound(a.data);
      out.push({ id: ids[i]!, key: keys[i]!, status: r.status, completed: r.has("COMPLETED") });
    });
    return out;
  }
}

export function shotLocation(a: AccountInfoLite | null, programId: PublicKey): ShotLocation {
  if (!a) return "absent";
  if (a.owner.equals(EXT.dlp)) return "delegated";
  if (!a.owner.equals(programId)) return "delegated"; // owned by PER/magic program while live
  try {
    return decodeShot(a.data).sealed ? "returned" : "base";
  } catch {
    return "base";
  }
}

export interface ActionContext {
  payer: PublicKey;
  /** Recipient of reclaimed program-paid rent (the round's rent payer). */
  rentPayer?: PublicKey;
}

/**
 * Base-layer instructions for one planner action. Returns null for actions
 * that need external input (oracle payloads, PER writes) or that only wait.
 */
export function actionInstructions(ix: CoreIx, s: RoundSnapshot, a: Action, ctx: ActionContext): TransactionInstruction[] | null {
  const r: RoundAccount = s.round;
  const id = r.roundId;
  const w = a.wallet;
  const rent = ctx.rentPayer ?? r.rentPayer;
  switch (a.kind) {
    case "seal_lobby": return [ix.sealLobby(id, r.rulesHash)];
    case "cancel_timeout": return [ix.cancelTimeout(id)];
    case "request_pair": return [ix.requestPair(ctx.payer, id, r.rulesHash)];
    case "init_shot": return [ix.initShot(ctx.payer, id, w!)];
    case "schedule_round": return [ix.scheduleRound(id, r.rulesHash)];
    // Delegate and verify the same seat in one transaction: the start lead is
    // 8 s and three sequential confirmations (schedule, delegate, mark_ready)
    // overran it on live devnet (2026-12-16). mark_ready still checks the real
    // delegation record, so a flag alone never marks a seat ready.
    case "delegate_shot": return a.seat !== undefined
      ? [ix.delegateShot(ctx.payer, id, w!), ix.markReady(id, [{ seat: a.seat, wallet: w! }])]
      : [ix.delegateShot(ctx.payer, id, w!)];
    case "mark_ready": {
      // One seat per instruction: the program accumulates the delegated mask
      // and sets READY when it equals the funded mask. A 20-seat batch would
      // exceed the 1,232-byte packet limit (1,544 B measured), and a batch
      // fails while any listed shot is still undelegated.
      const seats = a.seat !== undefined ? [a.seat] : seatList(r.masks.funded);
      return [ix.markReady(id, seats.map((seat) => ({ seat, wallet: r.roster[seat]! })))];
    }
    case "register_reveal": return [ix.registerReveal(id, w!)];
    case "score_entry": return [ix.scoreEntry(id, w!)];
    case "finalize_round": return [ix.finalizeRound(id)];
    case "claim_for": return [ix.claimFor(id, w!)];
    case "request_mapping": return [ix.requestMapping(ctx.payer, id)];
    case "deploy_ore": return [ix.deployOre({ payer: ctx.payer, roundId: id, wallet: w!, officialRound: r.officialRound, rulesHash: r.rulesHash })];
    case "release_unused": return [ix.releaseUnused({ roundId: id, wallet: w!, rulesHash: r.rulesHash })];
    case "checkpoint": return [ix.checkpoint({ payer: ctx.payer, roundId: id, wallet: w!, officialRound: r.officialRound })];
    case "settle_mining_sol": return [ix.settleMiningSol(id, w!)];
    case "claim_ore": return [ix.claimOre(ctx.payer, id, w!)];
    case "record_ore_outcome": return [ix.recordOreOutcome(id, r.officialRound)];
    case "publish_result": return [ix.publishResult(id)];
    case "close_shot": return [ix.closeShot(id, w!, s.rentPayers?.[`shot:${w!.toBase58()}`] ?? rent)];
    case "close_entry": return [ix.closeEntry(id, w!)];
    case "close_evidence": return [ix.closeEvidence(id, a.kind01 ?? 0, s.rentPayers?.[`evidence:${a.kind01 ?? 0}`] ?? rent)];
    case "close_vault": return [ix.closeVault(id, rent)];
    case "close_round": return [ix.closeRound(id, rent)];
    default: return null; // submit_snapshot, per:*, wait
  }
}

/** Stable key for transaction-engine idempotency (§6.1). */
export const actionKey = (cluster: string, programId: PublicKey, s: RoundSnapshot, a: Action) =>
  [cluster, programId.toBase58(), s.round.roundId.toString(), a.kind, a.seat ?? a.kind01 ?? "-", s.round.officialRound.toString()].join(":");

// ------------------------------------------------------------------ execution

export interface SubmitResult {
  signature: string | null;
  status: "confirmed" | "failed" | "pending" | "skipped";
  error?: string;
  /** "build": the instructions could not be produced (e.g. oracle payload refused); nothing was sent. */
  stage?: "build" | "submit";
}
/** Sends one action's instructions; must be idempotent per `key`. */
export type Submit = (ixs: TransactionInstruction[], key: string, action: Action) => Promise<SubmitResult>;

/**
 * Production routes for the two action families that need more than base-layer
 * RPC: boundary price proofs (Pyth Pro signed payloads) and PER transactions
 * (sent to the TEE endpoint). With both routes the planner's every action is
 * executable; without them those actions are reported as `external`.
 */
export interface ExternalRoutes {
  oracle?: {
    /** Solana-format signed update for exactly `timestampUs` and these Lazer feed ids, in this order. */
    signed(round: RoundAccount, kind: 0 | 1, timestampUs: bigint, feeds: number[]): Promise<Uint8Array>;
    /** Pyth treasury, read from the Pyth storage account (never hard-coded). */
    treasury(): Promise<PublicKey>;
  };
  /** Sends PER instructions (init_permission, seal_and_return_shot) to the TEE endpoint; idempotent per key. */
  per?: Submit;
  /** Whether each delegated record's PER permission exists (read on the TEE). Enables per:init_permission. */
  permissions?: (shots: PublicKey[]) => Promise<boolean[]>;
}

/** Boundary time (µs) and feed ids a price proof must carry. */
export function proofTarget(s: RoundSnapshot, kind: 0 | 1) {
  const r = s.round;
  const t = kind === 0 ? r.t0 : r.tEnd;
  // assetX/assetY are asset ids (launch profile: 1..6), not positions in
  // rules.assets. Indexing by id requested the neighbouring asset's feed and
  // every live boundary proof failed WrongFeed (devnet, 2026-12-16).
  const feeds = [r.assetX, r.assetY].map((id) => {
    const a = s.rules.assets.find((x) => x.assetId === id);
    if (!a) throw new Error(`asset ${id} not in rules`);
    return a.lazerFeedId;
  });
  return { timestampUs: BigInt(t) * 1_000_000n, feeds };
}

export interface StepReport {
  roundId: bigint;
  status: string;
  actions: Action[];
  results: { action: Action; key: string; result: SubmitResult }[];
  /** Actions needing input this executor cannot supply (oracle payloads, PER). */
  external: Action[];
  done: boolean;
  /** PER permission presence per delegated record, when it was checked this step. */
  permissions?: Record<string, boolean>;
}

/**
 * One pass: read the round, plan, run every executable action (bounded
 * concurrency). Callers loop until `done` or only waits/external remain.
 */
export async function executeStep(
  reader: CoreReader,
  roundId: bigint,
  submit: Submit,
  opts: { cluster: string; payer: PublicKey; concurrency?: number; only?: Action["kind"][]; routes?: ExternalRoutes; policy?: PlanPolicy },
): Promise<StepReport> {
  const s = await reader.snapshot(roundId);
  if (!s) return { roundId, status: "CLOSED", actions: [], results: [], external: [], done: true };
  const { planRound } = await import("./planner.ts");
  const perm = opts.routes?.permissions;
  if (perm && (s.round.status === "SCHEDULED" || s.round.status === "SETTLING") && s.now.unix < s.round.tLock) {
    const delegated = Object.entries(s.shots).filter(([, loc]) => loc === "delegated").map(([w]) => w);
    if (delegated.length) {
      const have = await perm(delegated.map((w) => reader.ix.pdas.shot(s.roundKey, new PublicKey(w))));
      s.permissions = Object.fromEntries(delegated.map((w, i) => [w, have[i] === true]));
    }
  }
  let actions = planRound(s, opts.policy);
  if (opts.only) actions = actions.filter((a) => opts.only!.includes(a.kind) || a.kind === "wait");
  const runnable: { action: Action; ixs: () => Promise<TransactionInstruction[]>; key: string; via: Submit }[] = [];
  const external: Action[] = [];
  const routes = opts.routes ?? {};
  for (const a of actions) {
    if (a.kind === "wait") continue;
    const key = actionKey(opts.cluster, reader.programId, s, a);
    const ixs = actionInstructions(reader.ix, s, a, { payer: opts.payer });
    if (ixs) runnable.push({ action: a, ixs: async () => ixs, key, via: submit });
    else if (a.kind === "submit_snapshot" && routes.oracle) {
      const oracle = routes.oracle;
      const kind = a.kind01 ?? 0;
      runnable.push({
        action: a,
        key,
        via: submit,
        ixs: async () => {
          const { timestampUs, feeds } = proofTarget(s, kind);
          const message = await oracle.signed(s.round, kind, timestampUs, feeds);
          return snapshotInstructions(reader.ix, { payer: opts.payer, roundId, rulesHash: s.round.rulesHash, kind, message, pythTreasury: await oracle.treasury() });
        },
      });
    } else if (a.kind === "per:init_permission" && routes.per) {
      runnable.push({ action: a, key, via: routes.per, ixs: async () => [reader.ix.initPermission(opts.payer, roundId, a.wallet!)] });
    } else if (a.kind === "per:seal_and_return_shot" && routes.per) {
      runnable.push({ action: a, key, via: routes.per, ixs: async () => [reader.ix.sealAndReturnShot(opts.payer, roundId, a.wallet!)] });
    } else external.push(a);
  }
  // Lowest priority value first; same-priority actions are independent.
  const top = runnable.length ? Math.min(...runnable.map((r) => r.action.priority)) : 0;
  const batch = runnable.filter((r) => r.action.priority === top);
  const results: StepReport["results"] = [];
  const conc = Math.max(1, opts.concurrency ?? 4);
  for (let i = 0; i < batch.length; i += conc) {
    const part = batch.slice(i, i + conc);
    const out = await Promise.all(
      part.map(async (r) => {
        let ixs: TransactionInstruction[];
        try {
          ixs = await r.ixs();
        } catch (e) {
          return { action: r.action, key: r.key, result: { signature: null, status: "failed" as const, error: (e as Error).message, stage: "build" as const } };
        }
        try {
          return { action: r.action, key: r.key, result: await r.via(ixs, r.key, r.action) };
        } catch (e) {
          return { action: r.action, key: r.key, result: { signature: null, status: "failed" as const, error: (e as Error).message, stage: "submit" as const } };
        }
      }),
    );
    results.push(...out);
  }
  // A delegated record is useless to its owner until its private PER
  // permission exists (replace_selection checks it), and the whole
  // delegate -> permission chain must fit before t0. Create the permission
  // right after the delegation confirms instead of waiting a full step.
  const per = routes.per;
  if (per && s.round.status === "SCHEDULED") {
    const delegated = results.filter((r) => r.action.kind === "delegate_shot" && r.result.status === "confirmed" && r.action.wallet);
    const follow = await Promise.all(delegated.map(async (d) => {
      const a: Action = { kind: "per:init_permission", wallet: d.action.wallet, seat: d.action.seat, priority: d.action.priority, reason: "private PER permission (after delegation)" };
      const key = actionKey(opts.cluster, reader.programId, s, a);
      try {
        return { action: a, key, result: await per([reader.ix.initPermission(opts.payer, roundId, a.wallet!)], key, a) };
      } catch (e) {
        return { action: a, key, result: { signature: null, status: "failed" as const, error: (e as Error).message, stage: "submit" as const } };
      }
    }));
    results.push(...follow);
  }
  const done = s.round.has("COMPLETED") && actions.length === 0;
  return { roundId, status: s.round.status, actions, results, external, done, permissions: s.permissions };
}

export interface RoundArchive {
  version: 1;
  round_id: string;
  /** base64 account data */
  round: string;
  rules: string;
  entries: string[];
  evidence: { open: boolean; close: boolean };
  shots: Record<string, ShotLocation>;
  slot: string;
  unix: string;
}

/** Rebuild a read-only snapshot from an archive (no board: nothing is planned from it). */
export function restoreSnapshot(a: RoundArchive, programId: PublicKey = CORE_PROGRAM_ID): RoundSnapshot & { roundKey: PublicKey; archived: true } {
  const u = (x: string) => new Uint8Array(Buffer.from(x, "base64"));
  const round = decodeRound(u(a.round));
  const { rules } = decodeRulesAccount(u(a.rules));
  const ix = new CoreIx(programId);
  return {
    roundKey: ix.pdas.round(round.roundId), round, rules, entries: a.entries.map((e) => decodeEntry(u(e))), shots: a.shots, evidence: a.evidence,
    board: null, now: { unix: BigInt(a.unix), slot: BigInt(a.slot) }, deploymentsPaused: false, orePinOk: true, archived: true,
  };
}

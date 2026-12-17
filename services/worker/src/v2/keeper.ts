// Settlement keeper and transaction engine for orbshot-core (ORB-ENG-004
// §6.1, §8). Plans from chain state only (SDK planRound), sends through the
// durable Sender keyed by action, and never resends while an attempt for
// the same key may still land. Projects §4.4 settlement components.

import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import {
  apiErrorForProgram, CoreReader, encodeGrant, executeStep, programErrorName, type Action, type ExternalRoutes, type Grant, type PlanPolicy, type StepReport, type Submit,
} from "@orbshot/sdk/v2";
import type { Db } from "../db.ts";
import { json } from "../db.ts";
import { errorCode, Sender } from "../tx.ts";
import { backoff } from "../jobs.ts";
import { emit } from "./outbox.ts";

export interface KeeperOpts {
  cluster: string;
  programId: PublicKey;
  payer: Keypair;
  /** How long one submit waits for confirmation before reporting pending. */
  confirmMs?: number;
  /** Planner policy from the resolved deployment profile (lab: market-only). */
  policy?: PlanPolicy;
}

const names = (code: number) => programErrorName(code) ?? undefined;

/** Fatal program errors: retrying cannot succeed until state changes. */
const TERMINAL = new Set(["AlreadySettled", "NoEntitlement", "WrongPhase", "InvalidAccount", "Unauthorized"]);

/** Preparation steps that must chain without delay: schedule_round fixes t0 = now + start_lead. */
const PREP_CHAIN = new Set<Action["kind"]>(["seal_lobby", "request_pair", "init_shot", "schedule_round", "delegate_shot", "mark_ready", "per:init_permission"]);

export class Keeper {
  /** Devnet lab (market-only binary): no official round is bound. */
  get marketOnlyLab(): boolean {
    return !!this.opts.policy?.marketOnlyLab;
  }
  readonly sender: Sender;
  /** PER (TEE) sender: same durable-attempt rules, layer "er". */
  readonly perSender: Sender | null;
  readonly submit: Submit;
  readonly perSubmit: Submit | undefined;
  constructor(
    readonly db: Db,
    readonly reader: CoreReader,
    net: ConstructorParameters<typeof Sender>[1],
    readonly opts: KeeperOpts,
    readonly routes: { oracle?: ExternalRoutes["oracle"]; perNet?: ConstructorParameters<typeof Sender>[1]; permissions?: ExternalRoutes["permissions"] } = {},
  ) {
    this.sender = new Sender(db, net, "base", names);
    this.perSender = routes.perNet ? new Sender(db, routes.perNet, "er", names) : null;
    this.submit = this.submitWith(this.sender);
    this.perSubmit = this.perSender ? this.submitWith(this.perSender) : undefined;
  }

  /** Idempotent per action key: reconcile any earlier attempt before rebuilding. */
  private submitWith = (sender: Sender): Submit => async (ixs: TransactionInstruction[], key: string, action: Action) => {
    const rid = key.split(":")[2]!;
    const seat = action.seat ?? action.kind01 ?? -1;
    const prev = (await this.db.query(`select signature from tx_attempts where action_key = $1 order by created_at desc limit 1`, [key])).rows[0];
    if (prev) {
      const st = await sender.status(prev.signature);
      if (st === "pending") {
        await sender.rebroadcast(prev.signature);
        return { signature: prev.signature, status: "pending" };
      }
      if (st === "confirmed") return { signature: prev.signature, status: "skipped" }; // chain view lags; re-read next tick
    }
    const due = (
      await this.db.query(
        `select attempts, next_retry_at from recovery_status where cluster=$1 and program_id=$2 and round_id=$3 and step=$4 and seat=$5`,
        [this.opts.cluster, this.opts.programId.toBase58(), rid, action.kind, seat],
      )
    ).rows[0];
    if (due && new Date(due.next_retry_at).getTime() > Date.now()) return { signature: null, status: "skipped" };
    try {
      const sig = await sender.send({ jobId: null, round: null, action: action.kind, ixs, payer: this.opts.payer, actionKey: key });
      const st = await this.confirmLanding(sender, sig, this.opts.confirmMs ?? 45_000);
      await this.record(rid, action, seat, st === "confirmed" ? null : `tx ${st}`, st === "confirmed" ? null : "unknown", due?.attempts ?? 0);
      return { signature: sig, status: st === "confirmed" ? "confirmed" : st === "pending" ? "pending" : "failed" };
    } catch (e) {
      const code = errorCode(e, names);
      await this.record(rid, action, seat, code, TERMINAL.has(code) ? "terminal" : "retryable", due?.attempts ?? 0);
      return { signature: null, status: "failed", error: code };
    }
  };

  /**
   * Waits for a signature, re-sending the identical signed bytes every 2 s
   * while it is pending and its blockhash valid. A single dropped broadcast
   * otherwise waits out the blockhash (devnet lab round 33: schedule_round
   * expired after 33 s and the round timed out in preparation).
   */
  private async confirmLanding(sender: Sender, sig: string, timeoutMs: number) {
    const start = Date.now();
    let last = start;
    for (;;) {
      const st = await sender.status(sig);
      if (st !== "pending" || Date.now() - start > timeoutMs) return st;
      if (Date.now() - last >= 2_000) {
        last = Date.now();
        await sender.rebroadcast(sig).catch(() => false);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  private async record(roundId: string, a: Action, seat: number, err: string | null, cls: string | null, attempts: number) {
    const next = err ? new Date(Date.now() + backoff(attempts + 1, 30_000)) : new Date();
    await this.db.query(
      `insert into recovery_status (cluster, program_id, round_id, step, seat, attempts, last_error, error_class, next_retry_at, outstanding)
       values ($1,$2,$3,$4,$5,1,$6,$7,$8,$9)
       on conflict (cluster, program_id, round_id, step, seat) do update set attempts = recovery_status.attempts + 1,
         last_error = $6, error_class = $7, next_retry_at = $8, outstanding = $9, updated_at = now()`,
      [this.opts.cluster, this.opts.programId.toBase58(), roundId, a.kind, seat, err, cls, next, !!err],
    );
    if (err && cls === "terminal" && attempts + 1 >= 3) {
      await this.db.query(
        `insert into alerts (kind, severity, round_pubkey, message, data) values ('recovery_required','critical',$1,$2,$3) on conflict do nothing`,
        [roundId, `${a.kind} seat ${seat}: ${err}`, json({ api: apiErrorForProgram(6000).code })],
      );
    }
  }

  /**
   * One planning pass, repeated at once (no scheduler round-trip) while the
   * round is in its time-critical stretch: PREPARING or SCHEDULED, and the
   * last pass confirmed a step of the preparation chain (PREP_CHAIN). schedule_round fixes t0 at
   * now + start_lead, and delegate + ready + permission must all land before
   * t0; a 1 s scheduler sleep plus a second snapshot per pass did not fit
   * (devnet lab, 2026-12-17). Reports are merged; at most `maxPasses`.
   */
  async step(roundId: bigint, maxPasses = 4): Promise<StepReport> {
    let merged: StepReport | null = null;
    for (let i = 0; i < maxPasses; i++) {
      const r = await this.stepOnce(roundId);
      merged = merged
        ? { ...r, results: [...merged.results, ...r.results], actions: r.actions, external: r.external, permissions: r.permissions ?? merged.permissions }
        : r;
      const critical = r.status === "PREPARING" || r.status === "SCHEDULED";
      const progressed = r.results.some((x) => x.result.status === "confirmed" && PREP_CHAIN.has(x.action.kind));
      if (!critical || !progressed || r.done) break;
    }
    return merged!;
  }

  private async stepOnce(roundId: bigint): Promise<StepReport> {
    const r = await executeStep(this.reader, roundId, this.submit, {
      // Every seat's delegation must go out in one batch: a second batch of a
      // five-seat round missed t0 by < 1 s at concurrency 4 (devnet lab, round 32).
      concurrency: 8,
      cluster: this.opts.cluster,
      payer: this.opts.payer.publicKey,
      routes: { oracle: this.routes.oracle, per: this.perSubmit, permissions: this.routes.permissions },
      policy: this.opts.policy,
    });
    // Build-stage failures (e.g. an oracle payload refused before sending) get the same backoff and alerting.
    for (const x of r.results) {
      if (x.result.stage !== "build") continue;
      const seat = x.action.seat ?? x.action.kind01 ?? -1;
      const prev = await this.db.query(
        `select attempts from recovery_status where cluster=$1 and program_id=$2 and round_id=$3 and step=$4 and seat=$5`,
        [this.opts.cluster, this.opts.programId.toBase58(), roundId.toString(), x.action.kind, seat],
      );
      await this.record(roundId.toString(), x.action, seat, (x.result.error ?? "build failed").slice(0, 200), "retryable", prev.rows[0]?.attempts ?? 0);
    }
    await this.project(roundId).catch(() => {});
    return r;
  }

  /** §4.4 component projection: one row per (round, wallet, component). */
  async project(roundId: bigint) {
    const s = await this.reader.snapshot(roundId);
    if (!s) return;
    const r = s.round;
    const base = [this.opts.cluster, this.opts.programId.toBase58(), roundId.toString()];
    const bit = (m: number, seat: number) => (m & (1 << seat)) !== 0;
    for (const e of s.entries) {
      const w = e.wallet.toBase58();
      const rows: [string, bigint | null, bigint, boolean, string | null][] = [
        ["market", null, e.marketPaid, bit(r.masks.market, e.seat), r.status === "CANCELLED" ? "refund" : null],
      ];
      if (e.extras > 0) {
        rows.push(["mining_release", null, e.released, bit(r.masks.release, e.seat), e.skipReason === "NONE" ? null : e.skipReason]);
        if (!bit(r.masks.noDeploy, e.seat)) {
          rows.push(["mining_sol", null, e.solPaid, bit(r.masks.sol, e.seat), null]);
          rows.push(["ore", null, e.orePaid, bit(r.masks.ore, e.seat), null]);
        }
      }
      for (const [component, due, paid, resolved, reason] of rows) {
        await this.db.query(
          `insert into settlement_components (cluster, program_id, round_id, wallet, component, amount_due, amount_paid, reason, evidence_slot, resolved, commitment)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'confirmed')
           on conflict (cluster, program_id, round_id, wallet, component) do update
             set amount_paid = excluded.amount_paid, reason = excluded.reason, evidence_slot = excluded.evidence_slot, resolved = excluded.resolved, updated_at = now()
           where not settlement_components.resolved`,
          [...base, w, component, due?.toString() ?? null, paid.toString(), reason, s.now.slot.toString(), resolved],
        );
      }
    }
    if (r.has("COMPLETED")) {
      const exists = await this.db.query(`select 1 from round_results where cluster=$1 and program_id=$2 and round_id=$3`, base);
      if (!exists.rowCount) {
        await this.db.query(
          `insert into round_results (cluster, program_id, round_id, kind, official_round, winning_square, winners, market_paid, mining_sol_paid, ore_paid, snapshot, signature, slot, commitment)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'',$12,'confirmed')`,
          [
            ...base, r.status === "CANCELLED" ? "cancelled" : "normal", r.officialRound.toString(), r.winningSquare, r.winnerCount,
            r.claimedTotal.toString(), r.miningSolPaid.toString(), r.orePaid.toString(),
            json({ x: r.x, y: r.y, best_score: r.bestScore, valid: r.validCount, masks: r.masks }), s.now.slot.toString(),
          ],
        );
        await emit(this.db, { topic: `round:${roundId}`, type: "arena.results", roundId, commitment: "confirmed", sourceSlot: s.now.slot, payload: { kind: r.status } });
      }
    }
  }
}

// ------------------------------------------------------------------ admission grants

/** Ed25519 signature over the 219-byte grant, by the admission signer. */
export function signGrant(admission: Keypair, g: Grant): { bytes: Uint8Array; signature: Uint8Array } {
  const bytes = encodeGrant(g);
  return { bytes, signature: nacl.sign.detached(bytes, admission.secretKey) };
}

// Settlement keeper and transaction engine for orbshot-core (ORB-ENG-004
// §6.1, §8). Plans from chain state only (SDK planRound), sends through the
// durable Sender keyed by action, and never resends while an attempt for
// the same key may still land. Projects §4.4 settlement components.

import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import {
  apiErrorForProgram, CoreReader, encodeGrant, executeStep, programErrorName, type Action, type ExternalRoutes, type Grant, type PlanPolicy, type RoundSnapshot, type StepReport, type Submit,
} from "@orbshot/sdk/v2";
import type { Db } from "../db.ts";
import { inTx, json } from "../db.ts";
import { errorCode, Sender } from "../tx.ts";
import { backoff } from "../jobs.ts";
import { emit } from "./outbox.ts";
import { projectionFailures } from "./metrics.ts";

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
    // A failed projection is never silent: the chain stays authoritative and
    // the next pass rebuilds the rows, but the failure is logged, counted
    // and, while the database accepts writes, alerted.
    await this.project(roundId).catch(async (e) => {
      const message = (e as Error).message.slice(0, 200);
      projectionFailures.inc();
      console.error(JSON.stringify({ error: "projection_failed", round: roundId.toString(), message }));
      await this.db
        .query(`insert into alerts (kind, severity, round_pubkey, message) values ('projection_failed','warning',$1,$2) on conflict do nothing`, [roundId.toString(), message])
        .catch(() => undefined);
    });
    return r;
  }

  /**
   * §4.4 component projection: one row per (round, wallet, component), at
   * `confirmed`. A resolved row records the action key and signature that
   * paid it (null when another keeper or the CLI paid), the slot it was
   * observed at and, for ORE, the raw token units. `finalizeReceipts`
   * promotes it once a finalized snapshot shows the same effect.
   */
  async project(roundId: bigint) {
    const s = await this.reader.snapshot(roundId);
    if (!s) return;
    const r = s.round;
    const base = [this.opts.cluster, this.opts.programId.toBase58(), roundId.toString()];
    for (const c of componentRows(s)) {
      const paidBy = c.resolved ? await this.paidBy(roundId, c.action, c.seat) : null;
      await this.db.query(
        `insert into settlement_components (cluster, program_id, round_id, wallet, component, amount_due, amount_paid, raw_units, reason, evidence_slot, resolved, commitment, signature, action_key, confirmed_slot)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'confirmed',$12,$13,$14)
         on conflict (cluster, program_id, round_id, wallet, component) do update
           set amount_paid = excluded.amount_paid, raw_units = excluded.raw_units, reason = excluded.reason, evidence_slot = excluded.evidence_slot,
               resolved = excluded.resolved, signature = excluded.signature, action_key = excluded.action_key, confirmed_slot = excluded.confirmed_slot, updated_at = now()
           where not settlement_components.resolved`,
        [
          ...base, c.wallet, c.component, null, c.paid.toString(), c.component === "ore" ? c.paid.toString() : null, c.reason, s.now.slot.toString(), c.resolved,
          paidBy?.signature ?? null, paidBy?.action_key ?? null, c.resolved ? s.now.slot.toString() : null,
        ],
      );
    }
    if (r.has("COMPLETED")) {
      const exists = await this.db.query(`select 1 from round_results where cluster=$1 and program_id=$2 and round_id=$3`, base);
      if (!exists.rowCount) {
        const pub = await this.paidBy(roundId, "publish_result", -1);
        await this.db.query(
          `insert into round_results (cluster, program_id, round_id, kind, official_round, winning_square, winners, market_paid, mining_sol_paid, ore_paid, snapshot, signature, slot, commitment)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'confirmed')`,
          [
            ...base, r.status === "CANCELLED" ? "cancelled" : "normal", r.officialRound.toString(), r.winningSquare, r.winnerCount,
            r.claimedTotal.toString(), r.miningSolPaid.toString(), r.orePaid.toString(),
            json({ x: r.x, y: r.y, best_score: r.bestScore, valid: r.validCount, masks: r.masks }), pub?.signature ?? "", s.now.slot.toString(),
          ],
        );
        await emit(this.db, { topic: `round:${roundId}`, type: "arena.results", roundId, commitment: "confirmed", sourceSlot: s.now.slot, payload: { kind: r.status } });
      }
    }
  }

  /** Latest confirmed attempt for an action of this round and seat (any official round suffix). */
  private async paidBy(roundId: bigint, action: string, seat: number): Promise<{ signature: string; action_key: string; slot: string | null } | null> {
    const prefix = `${this.opts.cluster}:${this.opts.programId.toBase58()}:${roundId}:${action}:${seat < 0 ? "-" : seat}`;
    const r = await this.db.query(
      `select signature, action_key, slot from tx_attempts where action_key = $1 or action_key like $2 escape '\\'
        order by (status = 'confirmed') desc, created_at desc limit 1`,
      [prefix, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`],
    );
    const row = r.rows[0];
    return row ? { signature: row.signature, action_key: row.action_key, slot: row.slot } : null;
  }

  /**
   * Promote confirmed receipts once a finalized snapshot shows the same
   * effect. A row that finalized state contradicts, after the confirmed slot
   * itself is final, is a fork rollback: it is reopened (audited) and an
   * alert is raised. Nothing is credited twice: the on-chain masks decide.
   * A round account already closed at finalized implies COMPLETED, so every
   * component was settled before closure.
   */
  async finalizeReceipts(finalized: CoreReader, roundId: bigint, forkMarginSlots = 32n): Promise<{ promoted: number; rolledBack: number; closed: boolean }> {
    const base = [this.opts.cluster, this.opts.programId.toBase58(), roundId.toString()];
    const pending = (await this.db.query(`select * from settlement_components where cluster=$1 and program_id=$2 and round_id=$3 and coalesce(commitment,'confirmed') = 'confirmed'`, base)).rows;
    const s = await finalized.snapshot(roundId);
    if (!s) {
      const done = await this.db.query(`select 1 from round_results where cluster=$1 and program_id=$2 and round_id=$3`, base);
      if (!done.rowCount) return { promoted: 0, rolledBack: 0, closed: true };
      const p = await this.db.query(
        `update settlement_components set commitment='finalized', finalized_at=now(), reason = coalesce(reason, 'round closed after completion')
          where cluster=$1 and program_id=$2 and round_id=$3 and resolved and coalesce(commitment,'confirmed') = 'confirmed'`,
        base,
      );
      await this.db.query(`update round_results set commitment='finalized', finalized_at=coalesce(finalized_at, now()) where cluster=$1 and program_id=$2 and round_id=$3`, base);
      return { promoted: p.rowCount ?? 0, rolledBack: 0, closed: true };
    }
    const fin = new Map(componentRows(s).map((c) => [`${c.wallet}:${c.component}`, c]));
    let promoted = 0;
    let rolledBack = 0;
    for (const row of pending) {
      const f = fin.get(`${row.wallet}:${row.component}`);
      if (!f) continue;
      if (row.resolved && f.resolved && f.paid.toString() === String(row.amount_paid)) {
        await this.db.query(
          `update settlement_components set commitment='finalized', finalized_slot=$6, finalized_at=now(), updated_at=now()
            where cluster=$1 and program_id=$2 and round_id=$3 and wallet=$4 and component=$5`,
          [...base, row.wallet, row.component, s.now.slot.toString()],
        );
        promoted++;
      } else if (row.resolved && !f.resolved && row.confirmed_slot !== null && s.now.slot > BigInt(row.confirmed_slot) + forkMarginSlots) {
        await inTx(this.db, async (c) => {
          await c.query(`select set_config('orbshot.fork_rollback', 'on', true)`);
          await c.query(
            `update settlement_components set resolved=false, amount_paid=$6, signature=null, confirmed_slot=null, reason='rolled back: not in finalized state', updated_at=now()
              where cluster=$1 and program_id=$2 and round_id=$3 and wallet=$4 and component=$5`,
            [...base, row.wallet, row.component, f.paid.toString()],
          );
        });
        await this.db.query(
          `insert into alerts (kind, severity, round_pubkey, message, data) values ('settlement_rollback','critical',$1,$2,$3) on conflict do nothing`,
          [roundId.toString(), `${row.component} for ${row.wallet} was confirmed at slot ${row.confirmed_slot} but is absent at finalized slot ${s.now.slot}`, json({ component: row.component })],
        );
        rolledBack++;
      }
    }
    if (s.round.has("COMPLETED")) {
      await this.db.query(`update round_results set commitment='finalized', finalized_at=coalesce(finalized_at, now()), slot=$4 where cluster=$1 and program_id=$2 and round_id=$3 and commitment='confirmed'`, [...base, s.now.slot.toString()]);
    }
    return { promoted, rolledBack, closed: false };
  }
}

type Component = { wallet: string; seat: number; component: "market" | "mining_release" | "mining_sol" | "ore"; action: string; paid: bigint; resolved: boolean; reason: string | null };

/** Components owed per seat, as the chain shows them in one snapshot. */
export function componentRows(s: RoundSnapshot): Component[] {
  const r = s.round;
  const bit = (m: number, seat: number) => (m & (1 << seat)) !== 0;
  const out: Component[] = [];
  for (const e of s.entries) {
    const w = e.wallet.toBase58();
    out.push({ wallet: w, seat: e.seat, component: "market", action: "claim_for", paid: e.marketPaid, resolved: bit(r.masks.market, e.seat), reason: r.status === "CANCELLED" ? "refund" : null });
    if (e.extras > 0) {
      out.push({ wallet: w, seat: e.seat, component: "mining_release", action: "release_unused", paid: e.released, resolved: bit(r.masks.release, e.seat), reason: e.skipReason === "NONE" ? null : e.skipReason });
      if (!bit(r.masks.noDeploy, e.seat)) {
        out.push({ wallet: w, seat: e.seat, component: "mining_sol", action: "settle_mining_sol", paid: e.solPaid, resolved: bit(r.masks.sol, e.seat), reason: null });
        out.push({ wallet: w, seat: e.seat, component: "ore", action: "claim_ore", paid: e.orePaid, resolved: bit(r.masks.ore, e.seat), reason: null });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ admission grants

/** Ed25519 signature over the 219-byte grant, by the admission signer. */
export function signGrant(admission: Keypair, g: Grant): { bytes: Uint8Array; signature: Uint8Array } {
  const bytes = encodeGrant(g);
  return { bytes, signature: nacl.sign.detached(bytes, admission.secretKey) };
}

// RPC-only recovery for orbshot-core (ORB-ENG-004 §8). Works with the API,
// database and worker all stopped: every action is planned from chain
// state, every recipient is the one recorded on chain, and the program
// rejects anything that is not due. Records still delegated to PER need
// the documented direct PER access (`per:*` actions are reported, not sent).

import { Connection, Transaction, type Keypair, type PublicKey } from "@solana/web3.js";
import { parseEvents } from "@orbshot/sdk/v2";
import {
  clearedSeats, CoreReader, executeStep, finalizedEntitlement, foldSelection, mapFromSeed, NO_CELL, outstandingSeats, planRound, seatList,
  type Action, type ExternalRoutes, type RoundSnapshot, type StepReport, type Submit,
} from "@orbshot/sdk/v2";

export const RECOVERY_COMMANDS: Record<string, Action["kind"][] | "all"> = {
  "finish-round": "all",
  "cancel-timeout": ["cancel_timeout"],
  "register-reveal": ["register_reveal"],
  score: ["score_entry"],
  finalize: ["finalize_round"],
  claim: ["claim_for"],
  release: ["release_unused"],
  checkpoint: ["checkpoint"],
  "settle-sol": ["settle_mining_sol"],
  "claim-ore": ["claim_ore"],
  "close-eligible": ["close_shot", "close_entry", "close_evidence", "close_vault", "close_round"],
};

/** Direct base-layer submitter: sign with the payer, confirm, report. */
export function directSubmit(conn: Connection, payer: Keypair): Submit {
  return async (ixs) => {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    try {
      const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      return { signature: sig, status: res.value.err ? "failed" : "confirmed", error: res.value.err ? JSON.stringify(res.value.err) : undefined };
    } catch (e) {
      return { signature: null, status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  };
}

export interface RunOpts {
  cluster: string;
  payer: PublicKey;
  wallet?: PublicKey;
  maxSteps?: number;
  /** Price proofs from an archive copy and/or PER sends via the TEE (see archive.ts). */
  routes?: ExternalRoutes;
}

/**
 * Run one recovery command to a fixed point: repeat plan → submit while
 * progress is made. Returns every step report.
 */
export async function runRecovery(reader: CoreReader, roundId: bigint, cmd: string, submit: Submit, o: RunOpts): Promise<StepReport[]> {
  const only = RECOVERY_COMMANDS[cmd];
  if (!only) throw new Error(`unknown recovery command ${cmd}`);
  const filtered: Submit = o.wallet
    ? (ixs, key, a) => (a.wallet && !a.wallet.equals(o.wallet!) ? Promise.resolve({ signature: null, status: "skipped" }) : submit(ixs, key, a))
    : submit;
  const reports: StepReport[] = [];
  for (let i = 0; i < (o.maxSteps ?? 50); i++) {
    const per = o.routes?.per;
    const routes: ExternalRoutes | undefined = o.routes && { oracle: o.routes.oracle, per: per && (o.wallet ? (ixs, key, a) => (a.wallet && !a.wallet.equals(o.wallet!) ? Promise.resolve({ signature: null, status: "skipped" as const }) : per(ixs, key, a)) : per) };
    const r = await executeStep(reader, roundId, filtered, { cluster: o.cluster, payer: o.payer, only: only === "all" ? undefined : only, routes });
    reports.push(r);
    const progressed = r.results.some((x) => x.result.status === "confirmed");
    if (r.done || !progressed) break;
  }
  return reports;
}

export interface Inspection {
  round_id: string;
  status: string;
  official_round_id: string;
  funded: number[];
  cleared: number[];
  outstanding: number[];
  next: { kind: string; seat?: number; reason: string }[];
  totals: Record<string, string>;
}

export function inspect(s: RoundSnapshot): Inspection {
  const r = s.round;
  return {
    round_id: r.roundId.toString(), status: r.has("COMPLETED") ? `${r.status} (COMPLETED)` : r.status, official_round_id: r.officialRound.toString(),
    funded: seatList(r.masks.funded), cleared: seatList(clearedSeats(r.masks)), outstanding: seatList(outstandingSeats(r.masks)),
    next: planRound(s).map((a) => ({ kind: a.kind, seat: a.seat, reason: a.reason })),
    totals: {
      deposits: r.grossDeposits.toString(), market_paid: r.claimedTotal.toString(), mining_reserved: r.miningReserved.toString(),
      mining_deployed: r.miningDeployed.toString(), mining_released: r.miningReleased.toString(), mining_sol_paid: r.miningSolPaid.toString(), ore_paid: r.orePaid.toString(),
    },
  };
}

export interface ProofCheck {
  name: string;
  ok: boolean | null;
  detail: string;
}

/**
 * Independent recomputation from chain state: selection commitment, map,
 * winner set, market entitlements and the completion barrier.
 */
export function verifyProof(s: RoundSnapshot, revealOrder?: number[]): { ok: boolean; checks: ProofCheck[] } {
  const r = s.round;
  const checks: ProofCheck[] = [];
  const bySeat = new Map(s.entries.map((e) => [e.seat, e]));
  const funded = seatList(r.masks.funded);
  const allEntries = funded.every((seat) => bySeat.has(seat));

  if (r.status === "FINALIZED" && allEntries) {
    // The commitment is chained in registration order (reveal.registered events).
    const order = revealOrder ?? seatList(r.masks.registered);
    let fold: Uint8Array = new Uint8Array(32);
    for (const seat of order) {
      const e = bySeat.get(seat)!;
      fold = foldSelection(fold, seat, e.market, e.extraCells);
    }
    const match = Buffer.from(fold).equals(Buffer.from(r.selectionCommit));
    const sameSet = [...order].sort((a, b) => a - b).join() === seatList(r.masks.registered).join();
    checks.push({
      name: "selection_commit",
      ok: match ? true : revealOrder && sameSet ? false : null,
      detail: match ? "chained fold of revealed picks matches" : revealOrder ? "MISMATCH in event registration order" : "registration order unknown (no event history); not verified",
    });

    const valid = s.entries.filter((e) => e.market.some((c) => c !== NO_CELL));
    const best = valid.length ? valid.reduce((m, e) => (e.score < m ? e.score : m), valid[0]!.score) : null;
    const winners = valid.filter((e) => e.score === best).reduce((m, e) => m | (1 << e.seat), 0);
    checks.push({ name: "winners", ok: winners === r.masks.winner, detail: `recomputed ${seatList(winners)} vs chain ${seatList(r.masks.winner)}` });

    let sum = 0n;
    let okPaid = true;
    for (const seat of funded) {
      const e = bySeat.get(seat)!;
      const due = finalizedEntitlement(seat, r.masks.funded, s.rules.entryLamports, r.masks.valid, r.masks.winner);
      sum += due;
      if ((r.masks.market & (1 << seat)) !== 0 && e.marketPaid !== due) okPaid = false;
    }
    checks.push({ name: "entitlements", ok: okPaid && sum === BigInt(funded.length) * s.rules.entryLamports, detail: `sum ${sum} over ${funded.length} seats` });
  } else {
    checks.push({ name: "market", ok: null, detail: allEntries ? `not applicable (${r.status})` : "entries closed; market recomputation needs the archive" });
  }

  if (r.has("MAPPED")) {
    const m = mapFromSeed(r.mapSeed);
    const ok = !!m && m.every((c, i) => c === r.map[i]);
    checks.push({ name: "ore_map", ok, detail: ok ? "map recomputed from the recorded seed" : "MISMATCH" });
  } else {
    checks.push({ name: "ore_map", ok: null, detail: "not mapped" });
  }

  const outstanding = outstandingSeats(r.masks);
  checks.push({
    name: "completion_barrier", ok: r.has("COMPLETED") ? outstanding === 0 : null,
    detail: r.has("COMPLETED") ? (outstanding === 0 ? "every funded seat cleared" : `COMPLETED with outstanding ${seatList(outstanding)}`) : `outstanding ${seatList(outstanding)}`,
  });
  return { ok: checks.every((c) => c.ok !== false), checks };
}

/** Reveal registration order from the round's transaction history (oldest first). */
export async function revealOrderFromHistory(conn: Connection, round: PublicKey, programId: PublicKey): Promise<number[] | undefined> {
  const sigs = await conn.getSignaturesForAddress(round, { limit: 1000 }, "confirmed");
  if (sigs.length === 1000) return undefined; // history window too short to be sure
  const order: number[] = [];
  for (const s of sigs.reverse()) {
    if (s.err) continue;
    const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    for (const ev of parseEvents(tx?.meta?.logMessages ?? [], programId.toBase58())) {
      if (ev.name === "reveal.registered") order.push(Number(ev.fields.seat));
    }
  }
  return order;
}

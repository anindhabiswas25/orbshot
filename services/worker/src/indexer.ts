// Indexer (PRD §11.3, T21).
//  - Events: backfill program signatures from a cursor, parse Anchor events,
//    store idempotently by (cluster, signature, event_index) at `confirmed`.
//  - Finality: promote provisional rows once finalized; delete rows whose
//    transaction vanished (dropped/forked), then re-project those rounds.
//  - Projection: rounds/entries/snapshots come from ACCOUNT reads (logs can
//    be truncated), applied only if the read is not older than what we have.
import { type ConfirmedSignatureInfo, PublicKey } from "@solana/web3.js";
import { cancelledEntitlement, finalizedEntitlement } from "@orbshot/sdk";
import { existsSync } from "node:fs";
import type { Chain } from "./chain.ts";
import { inTx, json, type Db } from "./db.ts";

/** Plain JSON for decoded Anchor values (BN -> string, PublicKey -> base58). */
export function plain(v: any): any {
  if (v === null || v === undefined) return v;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof PublicKey) return v.toBase58();
  if (typeof v === "object" && typeof v.toArrayLike === "function" && typeof v.toString === "function") return v.toString(10);
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

const hex = (a: number[] | Uint8Array) => Buffer.from(a).toString("hex");

export interface StatusSource {
  getSignatureStatuses: Chain["conn"]["getSignatureStatuses"];
  getSlot: Chain["conn"]["getSlot"];
}

export class Indexer {
  readonly source: string;
  readonly touched = new Set<string>();

  constructor(
    private db: Db,
    private chain: Chain,
    private statuses: StatusSource = chain.conn,
  ) {
    this.source = `program:${chain.cfg.programId.toBase58()}`;
  }

  /** Fetch every signature newer than the cursor, ingest oldest first. */
  async backfill(maxPages = 20): Promise<number> {
    const cur = (await this.db.query("select last_signature from index_cursors where source = $1", [this.source])).rows[0];
    const until: string | undefined = cur?.last_signature ?? undefined;
    const sigs: ConfirmedSignatureInfo[] = [];
    let before: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const batch = await this.chain.conn.getSignaturesForAddress(this.chain.cfg.programId, { until, before, limit: 1000 }, "confirmed");
      sigs.push(...batch);
      if (batch.length < 1000) break;
      before = batch[batch.length - 1]!.signature;
    }
    if (!sigs.length) {
      // Heartbeat: a completed pass with nothing new still counts as caught up.
      await this.db.query("update index_cursors set updated_at = now() where source = $1", [this.source]);
      return 0;
    }
    sigs.reverse(); // oldest first
    let n = 0;
    for (let i = 0; i < sigs.length; i += 25) {
      const chunk = sigs.slice(i, i + 25);
      const txs = await this.chain.txLogs(chunk.map((s) => s.signature));
      for (const [j, tx] of txs.entries()) {
        const info = chunk[j]!;
        if (!tx || tx.err) continue;
        n += await this.ingest(info.signature, tx.slot, tx.blockTime, tx.logs);
      }
      // Cursor advances only after the chunk is stored.
      const last = chunk[chunk.length - 1]!;
      await this.db.query(
        `insert into index_cursors (source, last_signature, last_slot) values ($1,$2,$3)
         on conflict (source) do update set last_signature = $2, last_slot = $3, updated_at = now()`,
        [this.source, last.signature, last.slot],
      );
    }
    return n;
  }

  /** Store a transaction's events idempotently; returns rows inserted. */
  async ingest(signature: string, slot: number, blockTime: number | null, logs: string[]): Promise<number> {
    let inserted = 0;
    let idx = 0;
    for (const ev of this.chain.events.parseLogs(logs)) {
      const data = plain(ev.data);
      const r = await this.db.query(
        `insert into chain_events (cluster, signature, event_index, slot, block_time, type, data, commitment)
         values ($1,$2,$3,$4,$5,$6,$7,'confirmed') on conflict do nothing`,
        [this.chain.cfg.cluster, signature, idx++, slot, blockTime, ev.name, json(data)],
      );
      inserted += r.rowCount ?? 0;
      if (data?.roundId !== undefined) this.touched.add(this.chain.roundPda(BigInt(data.roundId)).toBase58());
    }
    return inserted;
  }

  /** Promote finalized rows; roll back provisional rows that vanished. */
  async finality(): Promise<{ finalized: number; rolledBack: number }> {
    const finalizedSlot = await this.statuses.getSlot("finalized");
    const rows = (
      await this.db.query(
        "select distinct signature from chain_events where commitment = 'confirmed' and cluster = $1 and slot <= $2",
        [this.chain.cfg.cluster, finalizedSlot],
      )
    ).rows.map((r) => r.signature as string);
    let finalized = 0;
    let rolledBack = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const st = (await this.statuses.getSignatureStatuses(chunk, { searchTransactionHistory: true })).value;
      for (const [j, s] of st.entries()) {
        const sig = chunk[j]!;
        if (s?.confirmationStatus === "finalized" && !s.err) {
          const r = await this.db.query("update chain_events set commitment = 'finalized' where signature = $1", [sig]);
          finalized += r.rowCount ?? 0;
        } else if (!s || s.err) {
          // Past the finalized slot yet unknown (or failed): it never became
          // canonical. Drop it and re-derive the affected rounds from accounts.
          const gone = await this.db.query("delete from chain_events where signature = $1 returning data", [sig]);
          rolledBack += gone.rowCount ?? 0;
          for (const g of gone.rows) if (g.data?.roundId !== undefined) this.touched.add(this.chain.roundPda(BigInt(g.data.roundId)).toBase58());
        }
      }
    }
    await this.db.query("update index_cursors set last_finalized_slot = $2, updated_at = now() where source = $1", [
      this.source,
      finalizedSlot,
    ]);
    return { finalized, rolledBack };
  }

  /** Project one round from accounts at `confirmed` (+ the finalized phase). */
  async project(roundKey: PublicKey): Promise<boolean> {
    const read = await this.chain.readRound(roundKey, "confirmed");
    if (!read) return false;
    const r = read.round;
    const key = roundKey.toBase58();
    const phase = Object.keys(r.status)[0]!;
    const big = (v: any) => (v === null || v === undefined ? null : v.toString());
    const scheduled = !["open", "preparing"].includes(phase) || Number(r.t0) > 0;
    const entry = BigInt(r.entryLamports.toString());
    const fin = await this.chain.readRound(roundKey, "finalized").catch(() => null);
    await inTx(this.db, async (c) => {
      const upd = await c.query(
        `insert into rounds (round_pubkey, round_id, phase, cancel_reason, rules_version, rules_hash, entry_lamports,
           min_players, max_players, entry_count, asset_x, asset_y, lobby_deadline, prep_deadline, t0, t_lock, t_end,
           settle_deadline, ready, x, y, best_score, valid_bitmap, winner_bitmap, vault, vault_closed, gross, claimed,
           refund_liability, prize_liability, last_slot, commitment, finalized_phase, finalized_slot, randomness,
           created_at_s, sealed_at_s)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,'confirmed',$32,$33,$34,$35,$36)
         on conflict (round_pubkey) do update set
           phase=$3, cancel_reason=$4, entry_count=$10, asset_x=$11, asset_y=$12, prep_deadline=$14, t0=$15, t_lock=$16,
           t_end=$17, settle_deadline=$18, ready=$19, x=$20, y=$21, best_score=$22, valid_bitmap=$23, winner_bitmap=$24,
           vault_closed=$26, gross=$27, claimed=$28, refund_liability=$29, prize_liability=$30, last_slot=$31,
           finalized_phase=$32, finalized_slot=$33, randomness=$34, sealed_at_s=$36, updated_at=now()
         where rounds.last_slot <= $31
         returning round_pubkey`,
        [
          key, big(r.roundId), phase, r.cancelReason || null, r.rulesVersion, hex(r.rulesHash), big(r.entryLamports),
          r.minPlayers, r.maxPlayers, r.entryCount, r.pairSelected ? r.assetX : null, r.pairSelected ? r.assetY : null,
          big(r.lobbyDeadline), Number(r.prepDeadline) ? big(r.prepDeadline) : null, scheduled ? big(r.t0) : null,
          scheduled ? big(r.tLock) : null, scheduled ? big(r.tEnd) : null, scheduled ? big(r.settleDeadline) : null,
          r.ready, big(r.openTimestampUs) !== "0" && big(r.closeTimestampUs) !== "0" ? big(r.x) : null,
          big(r.openTimestampUs) !== "0" && big(r.closeTimestampUs) !== "0" ? big(r.y) : null,
          r.hasBestScore ? big(r.bestScore) : null, r.validBitmap, r.winnerBitmap, this.chain.vaultPda(roundKey).toBase58(),
          !read.vault, big(r.grossDeposits), big(r.claimedTotal), big(r.refundLiability), big(r.prizeLiability), read.slot,
          fin ? Object.keys(fin.round.status)[0] : null, fin ? fin.slot : null,
          r.pairSelected ? hex(r.randomness) : null, big(r.createdAt), Number(r.sealedAt) ? big(r.sealedAt) : null,
        ],
      );
      if (!upd.rowCount) return; // a newer projection already applied
      for (const [seat, e] of read.entries.entries()) {
        if (!e) continue;
        let ent: bigint | null = null;
        if (phase === "cancelled") ent = cancelledEntitlement(entry);
        if (phase === "finalized") ent = finalizedEntitlement(seat, r.entryCount, entry, r.validBitmap, r.winnerBitmap);
        await c.query(
          `insert into entries (round_pubkey, wallet, seat, deposit, revealed_cells, score, entitlement, claimed,
             claimed_lamports, last_slot, commitment)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'confirmed')
           on conflict (round_pubkey, wallet) do update set revealed_cells=$5, score=$6, entitlement=$7, claimed=$8,
             claimed_lamports=$9, last_slot=$10
           where entries.last_slot <= $10`,
          [
            key, (e.wallet as PublicKey).toBase58(), e.seat, big(e.depositLamports),
            // Public only once revealed on base (never PER state).
            e.revealed ? Array.from(e.cells as number[]).slice(0, e.shotCount) : null,
            e.scored ? big(e.score) : null, ent === null ? null : ent.toString(), e.claimed, big(e.claimedLamports), read.slot,
          ],
        );
      }
    });
    await this.projectEvidence(roundKey);
    return true;
  }

  private async projectEvidence(roundKey: PublicKey) {
    for (const kind of ["open", "close"] as const) {
      const a = await this.chain.conn.getAccountInfo(this.chain.evidencePda(roundKey, kind), "confirmed");
      if (!a) continue;
      const ev = this.chain.decode("evidence", a.data);
      const hash = hex(ev.payloadHash);
      const file = new URL(`${roundKey.toBase58()}/${kind}-${hash}.bin`, this.chain.cfg.proofDir);
      const s = (x: any[]) => x.map((v) => v.toString());
      await this.db.query(
        `insert into snapshots (round_pubkey, kind, timestamp_us, payload_hash, artifact_uri, feed_ids, prices, exponents,
           confidences, updated_us, signer)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (round_pubkey, kind) do update set artifact_uri = coalesce(snapshots.artifact_uri, excluded.artifact_uri)`,
        [
          roundKey.toBase58(), kind, ev.timestampUs.toString(), hash, existsSync(file) ? file.pathname : null,
          ev.feedIds, s(ev.prices), ev.exponents, s(ev.confidences), s(ev.feedUpdateUs), new PublicKey(ev.signer).toBase58(),
        ],
      );
    }
  }

  /** Projects and clears every touched round. */
  async projectTouched(extra: Iterable<string> = []) {
    const keys = new Set([...this.touched, ...extra]);
    this.touched.clear();
    for (const k of keys) await this.project(new PublicKey(k));
    return keys.size;
  }
}

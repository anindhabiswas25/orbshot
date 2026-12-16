// Transactional outbox (ORB-ENG-004 §7.2): durable events written in the
// same transaction as the state change, with a monotonically increasing
// sequence per topic. Private topics carry `private_to` and are delivered
// only to that authenticated wallet.
import { randomUUID } from "node:crypto";
import type { Db, Tx } from "../db.ts";
import { json } from "../db.ts";

export interface OutboxEvent {
  topic: string;
  type: string;
  roundId?: bigint | string | null;
  stage?: string;
  commitment?: "provisional" | "confirmed" | "finalized";
  sourceSlot?: bigint | number | null;
  signature?: string | null;
  privateTo?: string | null;
  payload: Record<string, unknown>;
}

export async function emit(c: Tx | Db, e: OutboxEvent): Promise<{ id: string; seq: string; eventId: string }> {
  const seq = (
    await c.query(
      `insert into outbox_topics (topic, seq) values ($1, 1)
       on conflict (topic) do update set seq = outbox_topics.seq + 1 returning seq`,
      [e.topic],
    )
  ).rows[0].seq as string;
  const eventId = randomUUID();
  const r = await c.query(
    `insert into outbox (topic, seq, event_id, round_id, stage, commitment, source_slot, signature, private_to, payload)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      e.topic, seq, eventId, e.roundId?.toString() ?? null, e.stage ?? null, e.commitment ?? "confirmed",
      e.sourceSlot?.toString() ?? null, e.signature ?? null, e.privateTo ?? null, json({ type: e.type, ...e.payload }),
    ],
  );
  return { id: r.rows[0].id, seq, eventId };
}

export interface DurableEvent {
  schema_version: 2;
  event_id: string;
  topic: string;
  type: string;
  sequence: string;
  round_id: string | null;
  server_time_ms: number;
  stage: string | null;
  commitment: string;
  source_slot: string | null;
  signature: string | null;
  payload: Record<string, unknown>;
}

export function toDurable(row: any): DurableEvent {
  const { type, ...payload } = row.payload;
  return {
    schema_version: 2,
    event_id: row.event_id,
    topic: row.topic,
    type,
    sequence: String(row.seq),
    round_id: row.round_id,
    server_time_ms: new Date(row.created_at).getTime(),
    stage: row.stage,
    commitment: row.commitment,
    source_slot: row.source_slot,
    signature: row.signature,
    payload,
  };
}

/** Replay a topic after `afterSeq` (resume); `wallet` gates private rows. */
export async function since(db: Db, topic: string, afterSeq: bigint, wallet: string | null, limit = 500): Promise<DurableEvent[]> {
  const r = await db.query(
    `select * from outbox where topic = $1 and seq > $2 and (private_to is null or private_to = $3) order by seq limit $4`,
    [topic, afterSeq.toString(), wallet, limit],
  );
  return r.rows.map(toDurable);
}

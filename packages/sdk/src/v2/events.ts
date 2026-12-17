// Decode orbshot-core durable events: `sol_log_data(["orb2", code, ...])`
// appears in transaction logs as "Program data: <base64> <base64> ...".

import { PublicKey } from "@solana/web3.js";
import { readLe } from "./bytes.ts";
import { programErrorName } from "./errors.ts";

export const EVENT = {
  1: "round.created", 2: "entry.confirmed", 3: "lobby.sealed", 4: "round.cancelled", 5: "pair.selected", 6: "round.scheduled",
  7: "round.ready", 8: "snapshot.accepted", 9: "snapshot.conflict", 10: "orb.settled", 11: "reveal.registered", 12: "entry.scored",
  13: "market.finalized", 14: "market.paid", 15: "mapping.published", 16: "mining.deployed", 17: "mining.skipped",
  18: "reserve.released", 19: "ore.reset", 20: "mining.checkpointed", 21: "mining.sol_paid", 22: "ore.paid", 23: "arena.results",
  24: "account.closed", 25: "session.revoked", 26: "ore.outcome_missing",
} as const;
export type EventName = (typeof EVENT)[keyof typeof EVENT];

export interface CoreEvent {
  name: EventName;
  code: number;
  roundId: bigint | null;
  fields: Record<string, string | number | number[]>;
  raw: Uint8Array[];
}

const u = (b: Uint8Array | undefined, size: number) => (b && b.length >= size ? readLe(b, 0, size) : 0n);
const i = (b: Uint8Array | undefined) => (b && b.length >= 8 ? readLe(b, 0, 8, true) : 0n);
const hex = (b: Uint8Array | undefined) => (b ? Buffer.from(b).toString("hex") : "");

function fieldsOf(code: number, p: Uint8Array[]): Record<string, string | number | number[]> {
  const seat = () => p[1]?.[0] ?? 0;
  switch (code) {
    case 1: return { official_round: u(p[1], 8).toString(), rules_hash: hex(p[2]), offer_deadline: i(p[3]).toString() };
    case 2: return { seat: p[1]?.[0] ?? 0, extras: p[1]?.[1] ?? 0, wallet: p[2] ? new PublicKey(p[2]).toBase58() : "", debited: u(p[3], 8).toString() };
    case 3: return { entries: p[1]?.[0] ?? 0 };
    case 4: return { reason: programErrorName(6000 + (p[1]?.[0] ?? 0)) ?? "Unknown" };
    case 5: return { asset_x: Number(u(p[1], 2)), asset_y: Number(u(p[2], 2)), randomness: hex(p[3]) };
    case 6: return { t0: i(p[1]).toString(), t_lock: i(p[2]).toString(), t_end: i(p[3]).toString(), settle_deadline: i(p[4]).toString() };
    case 8: return { kind: p[1]?.[0] === 0 ? "open" : "close", payload_hash: hex(p[2]), timestamp_us: u(p[3], 8).toString() };
    case 10: return { x: i(p[1]).toString(), y: i(p[2]).toString() };
    case 11: return { seat: seat(), selection_commit: hex(p[4]) }; // cells are public only after reveal
    case 12: return { seat: seat(), score: u(p[2], 8).toString() };
    case 13: return { valid: Number(u(p[1], 4)), winners: Number(u(p[2], 4)), best_score: u(p[3], 8).toString() };
    case 14: return { seat: seat(), amount: u(p[2], 8).toString() };
    case 15: return { official_round: u(p[1], 8).toString(), seed: hex(p[2]), map: Array.from(p[3] ?? []) };
    case 16: return { seat: seat(), requested_mask: Number(u(p[2], 4)), executed_mask: Number(u(p[3], 4)), deployed: u(p[4], 8).toString(), setup: u(p[5], 8).toString() };
    case 17: return { seat: seat(), reason: p[1]?.[1] ?? 0, returned: u(p[2], 8).toString() };
    case 18: return { seat: seat(), amount: u(p[2], 8).toString() };
    case 19: return { official_round: u(p[1], 8).toString(), winning_square: p[2]?.[0] ?? 255, entropy: hex(p[3]) };
    case 20: return { seat: seat(), slot: u(p[2], 8).toString() };
    case 21: case 22: return { seat: seat(), amount: u(p[2], 8).toString() };
    case 26: return { official_round: u(p[1], 8).toString() };
    case 23: return { kind: p[1]?.[0] === 1 ? "normal" : "cancelled", winning_square: p[1]?.[1] ?? 255, winners: Number(u(p[2], 4)), market_paid: u(p[3], 8).toString(), mining_sol_paid: u(p[4], 8).toString(), ore_paid: u(p[5], 8).toString() };
    default: return {};
  }
}

/** Parse one "Program data:" log line; null if it is not an orbshot-core v2 event. */
export function parseEventLine(line: string): CoreEvent | null {
  const m = /^Program data: (.+)$/.exec(line);
  if (!m) return null;
  const parts = m[1]!.trim().split(/\s+/).map((s) => new Uint8Array(Buffer.from(s, "base64")));
  if (parts.length < 2 || Buffer.from(parts[0]!).toString() !== "orb2") return null;
  const code = parts[1]![0]!;
  const name = (EVENT as Record<number, EventName>)[code];
  if (!name) return null;
  const payload = parts.slice(2);
  const roundId = code === 24 || code === 25 ? null : u(payload[0], 8);
  return { name, code, roundId, fields: fieldsOf(code, payload), raw: payload };
}

/** Events emitted by the given program only (logs of other programs are ignored). */
export function parseEvents(logs: readonly string[], programId: string): CoreEvent[] {
  const out: CoreEvent[] = [];
  const stack: string[] = [];
  for (const line of logs) {
    const inv = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (inv) {
      stack.push(inv[1]!);
      continue;
    }
    if (/^Program (\w+) (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (stack[stack.length - 1] === programId) {
      const ev = parseEventLine(line);
      if (ev) out.push(ev);
    }
  }
  return out;
}

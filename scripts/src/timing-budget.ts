// ORB-QA-003 §2 Timing: measured sequential critical path of one game and
// whether it fits a real ORE board.
//
//   tsx --env-file=../.env src/timing-budget.ts --out <dir> [--lab-db <url>] [--mainnet-rpc <url>]
//
// Inputs (all read-only):
//   * Devnet lab keeper attempts (orbshot_lab.tx_attempts): send and confirm
//     time of every keeper action for every lab round. Stage boundaries are
//     taken from the keeper's own actions; each includes the keeper's
//     polling delay, so the stages are conservative.
//   * Mainnet slot timing (getRecentPerformanceSamples) and the live ORE
//     board (round id, start and end slot), from a public mainnet RPC.
// Stages with no live measurement (the mapping VRF and the ORE deploy
// batch, since devnet has no official ORE) use named proxies, stated in the
// output. Nothing is signed or sent.

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { Connection, PublicKey } from "@solana/web3.js";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const out = arg("--out") ?? (() => { throw new Error("--out <dir> required"); })();
const labDb = arg("--lab-db", process.env.DATABASE_URL ? `${process.env.DATABASE_URL.replace(/\/[^/]*$/, "")}/orbshot_lab` : undefined)!;
const mainnetRpc = arg("--mainnet-rpc", "https://api.mainnet-beta.solana.com")!;
const BOARD = new PublicKey("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
const ORE_ROUND_SLOTS = 300; // feasibility report: official round = 300 slots + 60-slot intermission
const INTERMISSION_SLOTS = 60;

type Dist = { n: number; min: number; p50: number; p95: number; p99: number; max: number };
const dist = (xs: number[]): Dist | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return { n: s.length, min: r(s[0]!), p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s.at(-1)!) };
};

const db = new pg.Client({ connectionString: labDb });
await db.connect();
const rows = (
  await db.query(`select action_key, action, layer, status, extract(epoch from created_at)::float8 sent, extract(epoch from updated_at)::float8 done
                    from tx_attempts where action_key is not null order by created_at`)
).rows as { action_key: string; action: string; layer: string; status: string; sent: number; done: number }[];
await db.end();

// action_key = cluster:program:round:action:seat:official
type A = { action: string; seat: string; status: string; sent: number; done: number; layer: string };
const byRound = new Map<string, A[]>();
for (const r of rows) {
  const p = r.action_key.split(":");
  const action = p[3] === "per" ? `per:${p[4]}` : p[3]!;
  const seat = p[3] === "per" ? p[5]! : p[4]!;
  const round = p[2]!;
  byRound.set(round, [...(byRound.get(round) ?? []), { action, seat, status: r.status, sent: r.sent, done: r.done, layer: r.layer }]);
}

const stages: Record<string, number[]> = {
  offer_window_to_seal_sent: [], seal_confirm: [], seal_to_t0: [], pair_vrf: [], t18_to_finalized: [], finalized_to_published: [],
  create_to_published: [], between_games: [], parallel_batch: [], base_confirm: [], per_confirm: [],
};
const completed: { round: number; created: number; published: number }[] = [];
let skipped = 0;
for (const [round, as] of byRound) {
  const first = (a: string, seat?: string) => as.filter((x) => x.action === a && (seat === undefined || x.seat === seat) && x.status === "confirmed").sort((x, y) => x.sent - y.sent)[0];
  for (const x of as) if (x.status === "confirmed") (x.layer === "er" ? stages.per_confirm : stages.base_confirm)!.push(x.done - x.sent);
  const create = first("create_round");
  const seal = first("seal_lobby");
  const reqPair = first("request_pair");
  const sched = first("schedule_round");
  const open = first("submit_snapshot", "0");
  const close = first("submit_snapshot", "1");
  const fin = first("finalize_round");
  const pub = first("publish_result");
  if (create && seal) {
    stages.offer_window_to_seal_sent!.push(seal.sent - create.done);
    stages.seal_confirm!.push(seal.done - seal.sent);
  }
  if (seal && open) stages.seal_to_t0!.push(open.sent - seal.done);
  if (reqPair && sched) stages.pair_vrf!.push(sched.sent - reqPair.done);
  if (close && fin) stages.t18_to_finalized!.push(fin.done - close.sent);
  if (fin && pub) stages.finalized_to_published!.push(pub.done - fin.done);
  if (create && pub) {
    stages.create_to_published!.push(pub.done - create.sent);
    completed.push({ round: Number(round), created: create.sent, published: pub.done });
  }
  if (create && !pub && !as.some((x) => x.action === "cancel_timeout")) skipped++;
  // A parallel batch: one transaction per seat sent together (delegate_shot): first send → last confirm.
  const dels = as.filter((x) => x.action === "delegate_shot" && x.status === "confirmed");
  if (dels.length >= 2) stages.parallel_batch!.push(Math.max(...dels.map((x) => x.done)) - Math.min(...dels.map((x) => x.sent)));
}
completed.sort((a, b) => a.round - b.round);
for (let i = 1; i < completed.length; i++) {
  const gap = completed[i]!.created - completed[i - 1]!.published;
  if (gap >= 0 && gap < 600) stages.between_games!.push(gap); // same session only
}
const D = Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, dist(v)]));

// --------------------------------------------------------------- mainnet (read-only)
const conn = new Connection(mainnetRpc, "confirmed");
const perf = await conn.getRecentPerformanceSamples(60);
const slotS = perf.filter((p) => p.numSlots > 0).map((p) => p.samplePeriodSecs / p.numSlots);
const slotDist = dist(slotS)!;
const boardAcc = await conn.getAccountInfo(BOARD);
const slotNow = await conn.getSlot("confirmed");
const b = boardAcc ? Buffer.from(boardAcc.data) : null;
const board = b ? { round_id: b.readBigUInt64LE(8).toString(), start_slot: b.readBigUInt64LE(16).toString(), end_slot: b.readBigUInt64LE(24).toString(), observed_slot: slotNow.toString() } : null;
const observedLen = board && board.end_slot !== "18446744073709551615" ? Number(BigInt(board.end_slot) - BigInt(board.start_slot)) : null;

// --------------------------------------------------------------- budget
const p99 = (k: string) => D[k]?.p99 ?? NaN;
const fastSlotS = slotDist.min; // conservative: the fastest observed sample makes a slot budget shortest
const budget = {
  sealS: p99("seal_confirm"),
  preparationS: p99("seal_to_t0"),
  marketFinalizeS: p99("t18_to_finalized"),
  // Proxy: the mapping VRF uses the same MagicBlock VRF oracle and queue as the pair VRF, plus one request confirmation.
  mappingReadyS: p99("pair_vrf") + p99("base_confirm"),
  // Proxy: deploy_ore is one transaction per mining wallet sent together, like delegate_shot (measured parallel batch, 2-5 seats).
  deployBatchS: p99("parallel_batch"),
  contentionPerWalletS: 0, // the measured batch already spans 2-5 parallel seats
  retryAllowanceS: p99("base_confirm"),
  fastSlotS,
  guardSlots: 8,
};
const breakdown: [string, number][] = [
  ["offer_window", 15], ["seal_lobby", budget.sealS], ["preparation_to_t0", budget.preparationS], ["market", 18],
  ["t18_to_finalized", budget.marketFinalizeS], ["mapping_vrf (proxy: pair VRF + confirm)", budget.mappingReadyS],
  ["deploy_batch (proxy: parallel delegate batch)", budget.deployBatchS], ["retry (one base confirmation p99)", budget.retryAllowanceS],
];
const totalS = breakdown.reduce((x, [, v]) => x + v, 0);
const requiredSlots = Math.ceil(totalS / fastSlotS) + budget.guardSlots;
const boardSlots = observedLen ?? ORE_ROUND_SLOTS;
const fits = requiredSlots <= boardSlots;
const admissibleSlots = Math.max(0, boardSlots - requiredSlots);
const report = {
  schema: "orbshot.timing-budget.v1",
  generated_at: new Date().toISOString(),
  sources: {
    lab_rounds: byRound.size, completed_rounds: completed.length, lab_attempts: rows.length,
    stage_basis: "devnet lab keeper attempts (send/confirm wall clock, keeper poll delay included)",
    mainnet: { rpc: new URL(mainnetRpc).host, samples: perf.length, read_only: true },
  },
  stages_seconds: D,
  mainnet_slot_seconds: slotDist,
  ore_board: { observed: board, observed_round_slots: observedLen, reference_round_slots: ORE_ROUND_SLOTS, intermission_slots: INTERMISSION_SLOTS },
  budget: { inputs_p99: budget, breakdown_seconds: breakdown, total_seconds: Math.round(totalS * 1000) / 1000, fast_slot_s: fastSlotS, required_slots: requiredSlots },
  fit: {
    board_slots: boardSlots, fits, admissible_slots_per_board: admissibleSlots,
    admissible_fraction_of_cycle: Math.round((admissibleSlots / (boardSlots + INTERMISSION_SLOTS)) * 1000) / 1000,
    note: "A game is admitted only while end_slot - slot >= required_slots; outside that part of each board the arena waits free for the next board.",
  },
  skipped_windows: { created_without_result_or_cancel: skipped },
  proxies: [
    "mapping_vrf: no live mapping VRF exists on devnet (no ORE); the pair VRF uses the same oracle and queue",
    "deploy_batch: no official ORE on devnet; measured parallel delegate_shot batch (one tx per seat, 2-5 seats) stands in",
  ],
};
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "timing-budget.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ total_seconds: report.budget.total_seconds, required_slots: requiredSlots, board_slots: boardSlots, fits, admissible_slots_per_board: admissibleSlots, fast_slot_s: fastSlotS }, null, 1));

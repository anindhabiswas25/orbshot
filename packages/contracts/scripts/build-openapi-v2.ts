// ORB-ENG-004 §7: generates the /v2 contract from one source:
//   schemas/v2.schema.json     response, request and event schemas
//   schemas/ws-v2.schema.json  /v2/stream client and server messages
//   openapi-v2.json            OpenAPI 3.1 for every /v2 route
// The checked-in files must equal the output (`--check`, test/contracts.test.ts),
// and services/api/test/v2.test.ts validates live /v2 responses against them.
import { readFileSync, writeFileSync } from "node:fs";

type S = Record<string, unknown>;
const ref = (name: string): S => ({ $ref: `#/$defs/${name}` });
const nul = (s: S): S => ({ anyOf: [s, { type: "null" }] });
const obj = (props: Record<string, S>, opt: string[] = [], extra = false): S => ({
  type: "object",
  required: Object.keys(props).filter((k) => !opt.includes(k)),
  additionalProperties: extra,
  properties: props,
});
const arr = (items: S, maxItems?: number): S => ({ type: "array", items, ...(maxItems ? { maxItems } : {}) });
const str: S = { type: "string" };
const bool: S = { type: "boolean" };
const int = (minimum = 0, maximum?: number): S => ({ type: "integer", minimum, ...(maximum !== undefined ? { maximum } : {}) });
const en = (...v: string[]): S => ({ type: "string", enum: v });

const ROUND_STATUS = ["OPEN", "PREPARING", "SCHEDULED", "SETTLING", "FINALIZED", "CANCELLED"];
const SKIP = ["NONE", "MARKET_CANCELLED", "NO_VALID_SHOT", "NO_MAPPED_PICK", "WINDOW_CLOSED", "BOARD_MOVED", "DEPLOYMENTS_PAUSED", "PROVIDER_CHANGED", "UNKNOWN"];
const MINING = ["DISABLED", "RESERVED", "DEPLOYED", "SKIPPED", "CHECKPOINTED", "SETTLED", "UNKNOWN"];
const PHASE = ["waiting", "signing", "preparing", "live", "settling", "awaiting_ore", "recovery", "results", "paused"];
const API_ERROR = [
  "INVALID_REQUEST", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "RATE_LIMITED", "UNAVAILABLE", "PAUSED", "IDEMPOTENCY_MISMATCH",
  "SETUP_CAP_EXCEEDED", "QUOTE_CHANGED", "OFFER_EXPIRED", "SEAT_TAKEN", "ORE_WINDOW_UNSAFE", "ORE_POSITION_OPEN", "SETTLEMENT_PENDING", "TX_UNKNOWN",
];

const defs: Record<string, S> = {
  // ------------------------------------------------------------ primitives
  U64: { type: "string", pattern: "^(0|[1-9][0-9]{0,19})$", description: "u64 as a decimal string (money is never a JSON number)" },
  I64: { type: "string", pattern: "^(0|-?[1-9][0-9]{0,18})$" },
  Pubkey: { type: "string", pattern: "^[1-9A-HJ-NP-Za-km-z]{32,44}$" },
  Signature: { type: "string", pattern: "^[1-9A-HJ-NP-Za-km-z]{64,90}$" },
  Hex32: { type: "string", pattern: "^[0-9a-f]{64}$" },
  Seat: int(0, 19),
  RoundStatus: en(...ROUND_STATUS),
  Commitment: en("provisional", "confirmed", "finalized"),
  Meta: obj(
    // source: "archive" when a finished round is served from its archived accounts after the rent sweep closed them.
    { request_id: str, server_time_ms: int(), commitment: ref("Commitment"), source_slot: ref("U64"), source: en("chain", "archive"), page: obj({ next_cursor: nul(str) }) },
    ["commitment", "source_slot", "source", "page"],
  ),
  Error: obj({
    error: obj(
      { code: str, message: str, retryable: bool, request_id: str, recovery: str },
      ["request_id", "recovery"],
    ),
  }),
  ApiErrorCode: en(...API_ERROR),
  TransactionTemplate: obj(
    { transaction: { type: "string", contentEncoding: "base64" }, required_signers: arr(ref("Pubkey"), 4), blockhash: str, last_valid_block_height: int() },
    [],
    true,
  ),

  // ------------------------------------------------------------ config / arena
  Config: obj({
    network: str, genesis_hash: str, program_id: ref("Pubkey"), arena: int(0, 255), admission_signer: ref("Pubkey"), rules_hash: ref("Hex32"),
    rules: nul({ type: "object" }),
    pause: obj({ admissions: bool, deployments: bool }),
    ore: obj({ program: ref("Pubkey"), programdata_slot: ref("U64"), board: ref("Pubkey") }),
    timing: obj({ admission_s: { const: 15 }, picks_s: { const: 12 }, locked_s: { const: 6 } }),
    settlement_policy: { const: "v1" }, mining_policy: { const: "shared-budget-v1" },
  }),
  ActiveRound: obj({
    round_id: ref("U64"), status: ref("RoundStatus"), official_round_id: ref("U64"), seats: int(0, 20), funded: int(0, 20), cleared: int(0, 20),
    t0: ref("I64"), t_lock: ref("I64"), t_end: ref("I64"), settle_deadline: ref("I64"), offer_deadline: ref("I64"), prep_deadline: ref("I64"),
  }),
  Arena: obj({
    phase: en(...PHASE), blocking_reason: nul(str), server_time_unix: ref("I64"), slot: ref("U64"), active_round: nul(ref("ActiveRound")),
    settlement: nul(obj({ open: int(0, 20), outstanding_seats: arr(ref("Seat"), 20) })), last_result_round_id: nul(ref("U64")),
    queue: obj({ waiting: int(), offered: int() }, [], true), mining_available: bool,
    ore: obj({ bound_round_id: ref("U64"), board_round_id: nul(ref("U64")), remaining_slots: nul(ref("U64")), end_slot: nul(ref("U64")) }),
    replay_allowed: bool, next_offer_at: { type: "null" }, estimate_confidence: en("none", "low", "medium", "high"),
  }),

  // ------------------------------------------------------------ queue
  Ticket: obj({
    ticket_id: str, wallet: ref("Pubkey"), state: en("waiting", "offered", "admitted", "left", "expired"), rank: nul(int(1)), ahead: nul(int()),
    presence_until: { type: "string", format: "date-time" }, extras_preference: int(0, 3), replay: bool,
    offer: nul(obj({ offer_id: str, round_id: ref("U64"), seat: ref("Seat"), expires_at: { type: "string", format: "date-time" }, state: en("offered", "quoted", "signed") })),
  }),
  QueueJoinRequest: obj({ extras: int(0, 3) }, ["extras"]),
  QueueLeave: obj({ left: bool }),

  // ------------------------------------------------------------ quote / join
  QuoteRequest: obj({ offer_id: str, extras: int(0, 3), rules_hash: ref("Hex32"), session_signer: nul(ref("Pubkey")) }, ["session_signer"]),
  Quote: obj({
    schema: { const: "orbshot.quote.v2" }, cluster: str, program_id: ref("Pubkey"), round_id: ref("U64"), official_round_id: ref("U64"), wallet: ref("Pubkey"),
    seat: ref("Seat"), offer_id: str, grant_nonce: ref("U64"), session_signer: nul(ref("Pubkey")), session_scope: { const: "replace_selection:round" },
    rules_hash: ref("Hex32"), market_entry_lamports: ref("U64"), extra_picks: int(0, 3), max_mining_cells: int(0, 5), mining_cap_lamports: ref("U64"),
    unit_lamports: ref("U64"), dust_lamports: ref("U64"), setup_cap_lamports: ref("U64"), setup_refundable_lamports: ref("U64"), orbshot_fee_lamports: { const: "0" },
    subtotal_lamports: ref("U64"), wallet_rent_cap_lamports: ref("U64"), wallet_network_fee_cap_lamports: ref("U64"), grant_max_debit_lamports: ref("U64"),
    max_wallet_debit_lamports: ref("U64"), expires_at_unix_s: ref("U64"), deploy_before_slot: ref("U64"), mining_policy: { const: "shared-budget-v1" },
    settlement_policy: { const: "v1" }, timing: obj({ admission_s: { const: 15 }, picks_s: { const: 12 }, locked_s: { const: 6 } }), fee_payer: ref("Pubkey"),
    rent_beneficiary: ref("Pubkey"), refund_policy: { const: "full-refund-on-cancel; unused-mining-released; no-rollover" }, quote_hash: ref("Hex32"),
  }),
  QuoteResponse: obj({ quote: ref("Quote"), disclosures: arr(str, 10), source_slot: ref("U64") }),
  JoinRequest: obj({ quote_hash: ref("Hex32"), offer_id: str, rules_hash: ref("Hex32") }, ["offer_id", "rules_hash"]),
  JoinTransaction: {
    allOf: [
      ref("TransactionTemplate"),
      {
        type: "object",
        required: ["quote_hash", "decoded"],
        properties: {
          quote_hash: ref("Hex32"),
          decoded: obj({
            program: ref("Pubkey"), instruction: { const: "join_round" }, seat: ref("Seat"), extras: int(0, 3), grant_max_debit_lamports: ref("U64"),
            max_wallet_debit_lamports: ref("U64"), accounts: arr(obj({ pubkey: ref("Pubkey"), signer: bool, writable: bool }), 16),
          }),
        },
      },
    ],
  },
  TxStatus: obj({ signature: ref("Signature"), status: en("processed", "confirmed", "finalized", "failed", "unknown"), slot: nul(int()), err: {}, recovery: nul(str) }),

  // ------------------------------------------------------------ rounds
  RoundListItem: obj({ round_id: ref("U64"), status: ref("RoundStatus"), completed: bool }),
  Round: obj({
    round_id: ref("U64"), status: ref("RoundStatus"), completed: bool, official_round_id: ref("U64"), rules_hash: ref("Hex32"),
    asset_x: nul(int(0, 7)), asset_y: nul(int(0, 7)), entry_count: int(0, 20), deposited_lamports: ref("U64"), valid_count: nul(int(0, 20)),
    prize_pool_lamports: nul(ref("U64")), winners: nul(int(0, 20)), offer_deadline: ref("I64"), prep_deadline: ref("I64"), t0: ref("I64"),
    t_lock: ref("I64"), t_end: ref("I64"), settle_deadline: ref("I64"), cancel_reason: nul(int(0, 255)),
    roster: arr(obj({ seat: ref("Seat"), wallet: ref("Pubkey") }), 20),
  }),
  PublicEntry: obj({
    seat: ref("Seat"), wallet: ref("Pubkey"), deposit_lamports: ref("U64"), extras: int(0, 3),
    market: nul(arr(int(0, 80), 2)), score: nul(ref("U64")),
  }),
  Market: obj({
    asset_x: int(0, 7), asset_y: int(0, 7), open_prices: nul(arr(ref("I64"), 2)), close_prices: nul(arr(ref("I64"), 2)),
    x: nul(ref("I64")), y: nul(ref("I64")), status: en("BASELINE_PENDING", "LIVE", "VERIFIED_CLOSE"),
    latest_tick: nul(ref("MarketTick")),
  }),
  // ---------------------------------------------------------- live market (ORB-LAB-001 §B), frozen tick v1
  I128: { type: "string", pattern: "^(0|-?[1-9][0-9]{0,38})$", description: "signed integer as a decimal string (micro-cells, ppb)" },
  MarketAxis: obj({
    asset_id: int(1, 65535), ticker: str, feed_id: int(0), exponent: { type: "integer", minimum: -18, maximum: 18 },
    open_price: nul(ref("I64")), price: nul(ref("I64")), confidence: nul(ref("I64")), step_ppb: ref("U64"),
    return_ppb: nul(ref("I128")), coordinate: nul(ref("I128")),
    source_timestamp_us: nul(ref("I64")), publish_time_us: nul(ref("I64")), slot: nul(ref("I64")), received_ms: nul(ref("I64")),
    age_ms: nul({ type: "number" }),
  }),
  MarketTick: {
    ...obj({
      type: { const: "market.tick" }, schema: { const: "orbshot.market.v2" }, schema_version: { const: 1 },
      topic: { type: "string", pattern: "^market:(0|[1-9][0-9]{0,19})$" },
      cluster: ref("Pubkey"), program_id: ref("Pubkey"), round_id: ref("U64"), round_pubkey: ref("Pubkey"), rules_hash: ref("Hex32"),
      epoch: { type: "string", pattern: "^[A-Za-z0-9-]{4,64}$" }, sequence: ref("U64"),
      timing: obj({ unit: { const: "unix_s" }, t0: ref("I64"), t_lock: ref("I64"), t_end: ref("I64"), server_time_ms: int() }),
      x: ref("MarketAxis"), y: ref("MarketAxis"),
      phase: en("PRE_START", "PICKING", "LOCKED", "VERIFYING", "CLOSED", "CANCELLED"),
      source: nul(en("pyth_pro", "magicblock_er", "signed_close")),
      quality: en("BASELINE_PENDING", "LIVE", "INDICATIVE", "STALE", "UNAVAILABLE", "VERIFYING_RESULT", "VERIFIED_CLOSE"),
      quality_reasons: arr(str, 16),
      freshness: obj({ max_age_ms: nul({ type: "number" }), pair_skew_ms: nul({ type: "number" }), stale: bool }),
      baseline: obj({ status: en("pending", "provisional", "chain_confirmed", "mismatch"), payload_sha256: nul(ref("Hex32")), evidence_pubkey: nul(ref("Pubkey")), confirmed_slot: nul(ref("U64")) }),
      close: nul(obj({ status: { const: "chain_confirmed" }, payload_sha256: ref("Hex32"), evidence_pubkey: ref("Pubkey"), confirmed_slot: ref("U64") })),
    }),
    description:
      "Public live market tick, non-durable (GET /v2/stream topic market:<round_id>; snapshot in GET /v2/rounds/{id}/market latest_tick). sequence is strictly increasing per (epoch, round); a new epoch resets client state. coordinate = trunc((price-open)*10^9*10^6/(open*step_ppb)) micro-cells, X right, Y up, centre cell 40; null until a verified baseline (provisional = signature-verified t0 payload before chain acceptance; chain_confirmed = equal payload hash on chain). Display only: the payout uses the on-chain snapshots. No private data.",
  },
  Readiness: obj({
    ready: bool, reasons: arr(str, 64), genesis_hash: str, program_id: ref("Pubkey"), profile: en("production", "lab"), deployment: nul(str), elf_sha256: nul(ref("Hex32")),
    schema: str, chain: bool, gateway: nul({ type: "object" }), market_stream: { type: "object" },
  }),
  Result: obj({
    kind: en("FINALIZED", "CANCELLED"), best_score: nul(ref("U64")), x: ref("I64"), y: ref("I64"), valid: int(0, 20),
    winners: arr(ref("Seat"), 20), market_paid_lamports: ref("U64"), mining_deployed_lamports: ref("U64"), mining_released_lamports: ref("U64"),
    mining_sol_paid_lamports: ref("U64"), ore_paid: ref("U64"), winning_square: nul(int(0, 24)), completed: bool, outstanding_seats: arr(ref("Seat"), 20),
  }),
  ProofRef: obj({ kind: en("snapshot_open", "snapshot_close", "pair_vrf", "map_vrf", "ore_outcome", "result"), sha256: ref("Hex32"), uri: nul(str), signature: nul(str), slot: nul(ref("U64")), replicated: bool }),
  Proof: obj({
    program_id: ref("Pubkey"), round: ref("Pubkey"), rules_hash: ref("Hex32"), pair: obj({ asset_x: int(0, 7), asset_y: int(0, 7) }),
    selection_commit: nul(ref("Hex32")), map: nul(obj({ seed: ref("Hex32"), cells: arr(int(0, 255), 81) })),
    ore: obj({ official_round_id: ref("U64"), entropy: nul(ref("Hex32")), winning_square: nul(int(0, 24)) }),
    evidence: obj({ open: nul(ref("Pubkey")), close: nul(ref("Pubkey")) }), archive: arr(ref("ProofRef"), 16), complete: bool,
  }),
  MiningPosition: obj({
    seat: ref("Seat"), state: en(...MINING), skip_reason: en(...SKIP), requested_mask: int(), executed_mask: int(), deployed: ref("U64"),
    released: ref("U64"), sol_paid: ref("U64"), ore_paid: ref("U64"),
  }),
  Mining: obj({
    official_round_id: ref("U64"), mapped: bool, map: nul(arr(int(0, 255), 81)), winning_square: nul(int(0, 24)), outcome_recorded: bool,
    positions: nul(arr(ref("MiningPosition"), 20)),
  }),
  Me: obj({ entry: { type: "object" }, shot_location: en("absent", "base", "delegated", "returned"), recovery_actions: arr(str, 64) }),
  ReceiptComponent: obj({
    component: en("market", "mining_release", "mining_sol", "ore"), amount_due: nul(ref("U64")), amount_paid: nul(ref("U64")), raw_units: nul(ref("U64")),
    reason: nul(str), signature: nul(str), commitment: ref("Commitment"), resolved: bool,
  }),
  Receipt: obj({
    round_id: ref("U64"), wallet: ref("Pubkey"), components: arr(ref("ReceiptComponent"), 8),
    chain: nul(obj({ deposit: ref("U64"), market_paid: ref("U64"), released: ref("U64"), deployed: ref("U64"), sol_paid: ref("U64"), ore_paid: ref("U64"), setup_actual: ref("U64") })),
    pending: arr(str, 64),
  }),
  WalletRound: obj({ round_id: ref("U64"), components: arr(obj({ component: str, amount_paid: nul(ref("U64")), resolved: bool, signature: nul(str) }), 8) }),
  RecoveryRequest: obj({ round_id: ref("U64"), wallet: ref("Pubkey") }, ["wallet"]),
  RecoveryTransaction: {
    oneOf: [
      { allOf: [ref("TransactionTemplate"), { type: "object", required: ["action", "recipient"], properties: { action: str, recipient: nul(ref("Pubkey")) } }] },
      obj({ already_resolved: { const: true }, status: ref("RoundStatus"), pending: arr(str, 64) }),
    ],
  },

  // ------------------------------------------------------------ events (§7.2)
  EventType: en(
    "queue.updated", "seat.offered", "seat.expired", "entry.confirmed", "round.offering", "round.cancelled", "replay.available", "arena.results",
    "arena.waiting", "arena.signing", "arena.preparing", "arena.live", "arena.settling", "arena.awaiting_ore", "arena.recovery", "arena.paused",
  ),
  Event: obj({
    schema_version: { const: 2 }, event_id: { type: "string", format: "uuid" }, topic: { type: "string", pattern: "^[a-z.]+(:[A-Za-z0-9]+)?$" },
    type: ref("EventType"), sequence: ref("U64"), round_id: nul(ref("U64")), server_time_ms: int(), stage: nul(str), commitment: ref("Commitment"),
    source_slot: nul(ref("U64")), signature: nul(str), payload: { type: "object" },
  }),
};

// Payload of each event type (validated by `eventPayload` below and in tests).
const payloads: Record<string, S> = {
  "queue.updated": obj({ state: str, ticket_id: str }),
  "seat.offered": obj({ offer_id: str, seat: ref("Seat"), expires_at: { type: "string", format: "date-time" }, official_round_id: ref("U64") }),
  "seat.expired": obj({ seat: ref("Seat") }),
  "entry.confirmed": obj({ offer_id: str }),
  "round.offering": obj({ seats: int(0, 20), offer_deadline: { type: "string", format: "date-time" } }),
  "round.cancelled": obj({ reason: str }),
  // From setPhase("results") ({blocking_reason}), publishResults (result row) and the keeper projection ({kind}).
  "arena.results": { type: "object" },
  "replay.available": obj({}),
};
for (const ph of ["waiting", "signing", "preparing", "live", "settling", "awaiting_ore", "recovery", "paused"]) payloads[`arena.${ph}`] = obj({ blocking_reason: nul(str) });
for (const [t, p] of Object.entries(payloads)) defs[`Payload_${t.replace(".", "_")}`] = p;
defs.TypedEvent = {
  allOf: [ref("Event")],
  oneOf: Object.keys(payloads).map((t) => ({ type: "object", properties: { type: { const: t }, payload: ref(`Payload_${t.replace(".", "_")}`) } })),
};

const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://orbshot.dev/schemas/v2.schema.json", title: "Orbshot /v2 (ORB-ENG-004 §7)", $defs: defs };

const ws = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://orbshot.dev/schemas/ws-v2.schema.json",
  title: "GET /v2/stream messages (ORB-ENG-004 §7.2)",
  description: "Durable, per-topic ordered stream. Resume by re-subscribing with `after` = last sequence seen, or read GET /v2/events. Private topics (queue.me:<wallet>, wallet.me:<wallet>) need op=auth first. At most 8 subscriptions per socket. market:<round_id> is live and non-durable (MarketTick, latest snapshot first, latest-only under backpressure, at most 4 per socket; `after` is ignored).",
  $defs: {
    Topic: { type: "string", pattern: "^(arena|round:[0-9]{1,20}|market:[0-9]{1,20}|queue\\.me:[1-9A-HJ-NP-Za-km-z]{32,44}|wallet\\.me:[1-9A-HJ-NP-Za-km-z]{32,44})$" },
    ClientAuth: obj({ op: { const: "auth" }, token: str }),
    ClientSubscribe: obj({ op: { const: "subscribe" }, topic: { $ref: "#/$defs/Topic" }, after: { $ref: "v2.schema.json#/$defs/U64" } }, ["after"]),
    ClientMessage: { oneOf: [{ $ref: "#/$defs/ClientAuth" }, { $ref: "#/$defs/ClientSubscribe" }] },
    ServerError: obj({ error: obj({ code: en("FORBIDDEN", "INVALID_REQUEST", "UNAUTHENTICATED"), topic: str }, ["topic"]) }),
    ServerMessage: { oneOf: [{ $ref: "v2.schema.json#/$defs/TypedEvent" }, { $ref: "v2.schema.json#/$defs/MarketTick" }, { $ref: "#/$defs/ServerError" }] },
  },
};

// ------------------------------------------------------------ OpenAPI
type Route = { method: "get" | "post" | "delete"; path: string; summary: string; data?: string; list?: boolean; auth?: boolean; idem?: boolean; body?: string; params?: string[]; query?: string[]; errors?: number[] };
const routes: Route[] = [
  { method: "get", path: "/v2/config", summary: "Program, active rules, pause flags, ORE pin, timing", data: "Config" },
  { method: "get", path: "/v2/health/ready", summary: "Readiness: genesis, program/ELF (lab), schema, gateway status and tick age, chain; 503 when not ready", data: "Readiness", errors: [503] },
  { method: "get", path: "/v2/arena", summary: "Synchronized arena: phase, blocking reason, active round, settlement barrier, ORE window, queue totals", data: "Arena" },
  { method: "post", path: "/v2/queue", summary: "Join the fund-free queue (idempotent per wallet)", data: "Ticket", auth: true, idem: true, body: "QueueJoinRequest" },
  { method: "get", path: "/v2/queue/me", summary: "My ticket, rank and any seat offer", data: "Ticket", auth: true, errors: [404] },
  { method: "delete", path: "/v2/queue/me", summary: "Leave the queue", data: "QueueLeave", auth: true, idem: true },
  { method: "post", path: "/v2/queue/heartbeat", summary: "Extend presence (missed heartbeats drop the ticket)", data: "Ticket", auth: true, errors: [404] },
  { method: "post", path: "/v2/arena/replay", summary: "Re-queue after a confirmed entry, once results are public", data: "Ticket", auth: true, idem: true, body: "QueueJoinRequest", errors: [409] },
  { method: "post", path: "/v2/rounds/{id}/quote", summary: "Exact debit quote and signed admission grant for an offered seat", data: "QuoteResponse", auth: true, idem: true, body: "QuoteRequest", params: ["id"] },
  { method: "post", path: "/v2/tx/join", summary: "Unsigned join_round transaction for a quote (debit ≤ max_wallet_debit_lamports)", data: "JoinTransaction", auth: true, idem: true, body: "JoinRequest" },
  { method: "get", path: "/v2/transactions/{sig}", summary: "Chain status of a signature, with recovery guidance", data: "TxStatus", params: ["sig"] },
  { method: "get", path: "/v2/rounds/current", summary: "Active round, else the last result", data: "Round", errors: [404] },
  { method: "get", path: "/v2/rounds", summary: "Recent rounds (chain discovery)", data: "RoundListItem", list: true, query: ["limit"] },
  { method: "get", path: "/v2/rounds/{id}", summary: "Public round state", data: "Round", params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/entries", summary: "Seats and deposits; picks only after reveal", data: "PublicEntry", list: true, params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/market", summary: "Boundary prices and coordinate", data: "Market", params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/result", summary: "Terminal result; 409 SETTLEMENT_PENDING before", data: "Result", params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/proof", summary: "Verification bundle: rules, selection commitment, map, ORE outcome, evidence accounts, archived payloads", data: "Proof", params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/mining", summary: "Map, ORE outcome and per-seat mining positions", data: "Mining", params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/me", summary: "My entry, private-record location and pending recovery", data: "Me", auth: true, params: ["id"] },
  { method: "get", path: "/v2/rounds/{id}/receipt", summary: "My settlement components (market, mining release, mining SOL, ORE)", data: "Receipt", auth: true, params: ["id"] },
  { method: "get", path: "/v2/wallets/{wallet}/entries", summary: "My history by round (owner only)", data: "WalletRound", list: true, auth: true, params: ["wallet"], errors: [403] },
  ...["claim", "cancel-timeout", "checkpoint", "release", "settle-sol", "claim-ore"].map((r): Route => ({
    method: "post", path: `/v2/tx/${r}`, summary: `Unsigned permissionless ${r} transaction (or already_resolved)`, data: "RecoveryTransaction", auth: true, idem: true, body: "RecoveryRequest",
  })),
  { method: "get", path: "/v2/events", summary: "Durable events of a topic after a sequence (stream resume)", data: "TypedEvent", list: true, query: ["topic", "after"], errors: [401, 403] },
];
const V = (n: string) => ({ $ref: `./schemas/v2.schema.json#/$defs/${n}` });
const param: Record<string, S> = { id: V("U64"), sig: V("Signature"), wallet: V("Pubkey"), limit: { type: "integer", minimum: 1, maximum: 100 }, topic: { type: "string" }, after: V("U64") };
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: V("Error") } } });
const paths: Record<string, Record<string, unknown>> = {};
for (const r of routes) {
  const data = r.data ? V(r.data) : { type: "object" };
  const params = [
    ...(r.params ?? []).map((name) => ({ name, in: "path", required: true, schema: param[name] })),
    ...(r.query ?? []).map((name) => ({ name, in: "query", required: name === "topic", schema: param[name] })),
    ...(r.idem ? [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 200 } }] : []),
  ];
  const op: Record<string, unknown> = {
    summary: r.summary,
    operationId: `v2${r.method[0]!.toUpperCase()}${r.method.slice(1)}${r.path.slice(3).replace(/[/{}-]+(\w)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
    responses: {
      "200": { description: "OK", content: { "application/json": { schema: { type: "object", required: ["data", "meta"], properties: { data: r.list ? { type: "array", maxItems: 500, items: data } : data, meta: V("Meta") } } } } },
      "400": errorResponse("INVALID_REQUEST"),
      ...(r.auth || r.errors?.includes(401) ? { "401": errorResponse("UNAUTHENTICATED") } : {}),
      ...(r.auth || r.errors?.includes(403) ? { "403": errorResponse("FORBIDDEN") } : {}),
      ...(r.params || r.errors?.includes(404) ? { "404": errorResponse("NOT_FOUND") } : {}),
      "409": errorResponse("CONFLICT, QUOTE_CHANGED, OFFER_EXPIRED, SEAT_TAKEN, SETUP_CAP_EXCEEDED, ORE_WINDOW_UNSAFE, ORE_POSITION_OPEN, SETTLEMENT_PENDING"),
      ...(r.idem ? { "422": errorResponse("IDEMPOTENCY_MISMATCH") } : {}),
      "429": errorResponse("RATE_LIMITED"),
      "503": errorResponse("UNAVAILABLE / PAUSED"),
    },
  };
  if (params.length) op.parameters = params;
  if (r.body) op.requestBody = { required: true, content: { "application/json": { schema: V(r.body) } } };
  if (r.auth) op.security = [{ walletToken: [] }];
  (paths[r.path] ??= {})[r.method] = op;
}
const openapi = {
  openapi: "3.1.0",
  info: {
    title: "Orbshot API v2 (orbshot-core)",
    version: "2.0.0",
    description:
      "ORB-ENG-004 §7. Money is u64 decimal strings. Mutations need Idempotency-Key (same key + different body → 422). Errors carry `recovery`. Picks never pass through this API: replace_selection is signed client-side and sent to the MagicBlock PER. WebSocket: GET /v2/stream (ws-v2.schema.json). Auth: /v1/auth/challenge + /v1/auth/verify.",
  },
  servers: [{ url: "http://localhost:8080" }],
  components: { securitySchemes: { walletToken: { type: "http", scheme: "bearer", description: "15-minute token from /v1/auth/verify" } } },
  paths,
};

const files: [URL, unknown][] = [
  [new URL("../schemas/v2.schema.json", import.meta.url), schema],
  [new URL("../schemas/ws-v2.schema.json", import.meta.url), ws],
  [new URL("../openapi-v2.json", import.meta.url), openapi],
];
let stale = false;
for (const [f, v] of files) {
  const text = JSON.stringify(v, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    let cur = "";
    try {
      cur = readFileSync(f, "utf8");
    } catch {}
    if (cur !== text) (stale = true), console.error(`${f.pathname} is stale: run pnpm --filter @orbshot/contracts build`);
  } else writeFileSync(f, text);
}
if (stale) process.exit(1);
if (!process.argv.includes("--check")) console.log(`wrote v2 schemas and openapi-v2.json (${routes.length} routes)`);

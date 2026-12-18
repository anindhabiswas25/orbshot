// API v2 client (same origin; the dev/preview server proxies /v1 and /v2).
// The access token lives in memory only. Mutations carry an Idempotency-Key
// derived from the logical operation (wallet, offer, quote), so a retry or a
// second tab sends the same key and gets the same answer, never a second
// effect.
import { telemetry } from "./telemetry.ts";
import type { ArenaView, RoundView, TicketView } from "../state/phase.ts";
import type { Quote } from "@orbshot/sdk/v2";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";

export class ApiError extends Error {
  constructor(readonly code: string, readonly status: number, message: string, readonly recovery?: string, readonly retryable = false) {
    super(message);
  }
}

export interface ConfigView {
  network: string;
  genesis_hash: string;
  program_id: string;
  rules_hash: string;
  rules: null | { version: number; entryLamports: string; minPlayers: number; maxPlayers: number; maxExtras: number; offerS: number; predictionS: number; suspenseS: number; setupCapMax: string; extraUnitLamports: string; assets: { assetId: number; ticker: string; lazerFeedId: number; exponent: number; cellStepPpb: string }[] };
  pause: { admissions: boolean; deployments: boolean };
  ore: { program: string; board: string };
}
export interface HealthView {
  ready: boolean;
  reasons: string[];
  genesis_hash: string;
  program_id: string;
  profile: string;
  deployment: string | null;
  elf_sha256: string | null;
  chain: boolean;
  gateway: null | { ready: boolean; age_ms: number; detail: Record<string, unknown> };
}
export interface Meta {
  server_time_ms: number;
  source_slot?: string;
}
export interface QuoteResponse {
  quote: Quote;
  disclosures: string[];
  source_slot: string;
}
export interface JoinTemplate {
  transaction: string;
  required_signers: string[];
  blockhash: string;
  last_valid_block_height: number;
  quote_hash: string;
  decoded: { program: string; instruction: string; seat: number; extras: number; grant_max_debit_lamports: string; max_wallet_debit_lamports: string; accounts: { pubkey: string; signer: boolean; writable: boolean }[] };
}
export interface ResultView {
  kind: "FINALIZED" | "CANCELLED";
  best_score: string | null;
  x: string;
  y: string;
  valid: number;
  winners: number[];
  market_paid_lamports: string;
  mining_deployed_lamports: string;
  mining_released_lamports: string;
  mining_sol_paid_lamports: string;
  ore_paid: string;
  winning_square: number;
  completed: boolean;
  outstanding_seats: number[];
}
export interface EntryView {
  seat: number;
  wallet: string;
  deposit_lamports: string;
  extras: number;
  market: number[] | null;
  score: string | null;
}
export interface ReceiptView {
  round_id: string;
  wallet: string;
  components: { component: string; amount_due: string | null; amount_paid: string | null; raw_units: string | null; reason: string | null; signature: string | null; commitment: string | null; resolved: boolean }[];
  chain: null | { deposit: string; market_paid: string; released: string; deployed: string; sol_paid: string; ore_paid: string; setup_actual: string };
  pending: string[];
}
export interface ProofView {
  program_id: string;
  round: string;
  rules_hash: string;
  pair: { asset_x: number; asset_y: number };
  selection_commit: string | null;
  map: null | { seed: string; cells: number[] };
  ore: { official_round_id: string; entropy: string | null; winning_square: number };
  evidence: { open: string | null; close: string | null };
  archive: { kind: string; sha256: string; uri: string; signature: string | null; slot: string | null; replicated: boolean }[];
  complete: boolean;
}
export type RoundDetail = RoundView & { valid_count: number | null; prize_pool_lamports: string | null; winners: number | null; deposited_lamports: string; cancel_reason: number | null; rules_hash: string; official_round_id: string };
export interface MarketView {
  asset_x: number;
  asset_y: number;
  open_prices: string[] | null;
  close_prices: string[] | null;
  x: string | null;
  y: string | null;
  status: string;
  latest_tick: MarketTickV2 | null;
}

type Method = "GET" | "POST" | "DELETE";

export class Api {
  private token: string | null = null;
  private relogin: (() => Promise<void>) | null = null;
  lastMeta: Meta | null = null;
  constructor(readonly base = "") {}

  /** Access token for the private stream topics (memory only). */
  get bearer() {
    return this.token;
  }
  get signedIn() {
    return this.token !== null;
  }
  clear() {
    this.token = null;
    this.relogin = null;
  }

  async call<T>(method: Method, path: string, body?: unknown, idem?: string, signal?: AbortSignal): Promise<{ data: T; meta: Meta }> {
    try {
      return await this.once<T>(method, path, body, idem, signal);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && this.relogin && !path.startsWith("/v1/auth/")) {
        await this.relogin();
        return this.once<T>(method, path, body, idem, signal);
      }
      throw e;
    }
  }

  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return (await this.call<T>("GET", path, undefined, undefined, signal)).data;
  }

  private async once<T>(method: Method, path: string, body?: unknown, idem?: string, signal?: AbortSignal): Promise<{ data: T; meta: Meta }> {
    const res = await fetch(this.base + path, {
      method,
      cache: "no-store",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(idem ? { "idempotency-key": idem } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { data?: T; meta?: Meta; error?: { code: string; message: string; recovery?: string; retryable?: boolean } } | null;
    if (!res.ok || !json || json.error) {
      const e = json?.error ?? { code: `HTTP${res.status}`, message: res.statusText };
      telemetry.apiErrors.push({ at: Date.now(), path: `${method} ${path.split("?")[0]}`, code: e.code, status: res.status });
      if (telemetry.apiErrors.length > 500) telemetry.apiErrors.splice(0, 100);
      throw new ApiError(e.code, res.status, e.message, e.recovery, e.retryable ?? false);
    }
    if (json.meta) this.lastMeta = json.meta;
    return { data: json.data as T, meta: json.meta as Meta };
  }

  /** SIWS: one authentication signature (not a transaction). */
  async login(wallet: string, signMessage: (m: Uint8Array) => Promise<Uint8Array>) {
    const ch = await this.call<{ message: string }>("POST", "/v1/auth/challenge", { wallet });
    const msg = ch.data.message;
    // The challenge must be an authentication text that authorizes nothing.
    if (!msg.includes("This does not authorize any transaction or transfer.") || !msg.includes(wallet)) throw new Error("unexpected sign-in text from the API");
    const sig = await signMessage(new TextEncoder().encode(msg));
    const t = await this.call<{ access_token: string }>("POST", "/v1/auth/verify", { wallet, message: msg, signature_base64: b64(sig) });
    this.token = t.data.access_token;
    this.relogin = () => this.login(wallet, signMessage);
  }

  config = () => this.get<ConfigView>("/v2/config");
  health = async () => {
    // 503 still carries the readiness body.
    const res = await fetch(this.base + "/v2/health/ready", { cache: "no-store", signal: AbortSignal.timeout(8_000) });
    const j = (await res.json().catch(() => null)) as { data?: HealthView } | null;
    if (!j?.data) throw new ApiError(`HTTP${res.status}`, res.status, "health unavailable");
    return j.data;
  };
  arena = () => this.call<ArenaView & { server_time_unix: string; slot: string }>("GET", "/v2/arena");
  round = (id: string) => this.get<RoundDetail>(`/v2/rounds/${id}`);
  rounds = (limit = 20) => this.get<{ round_id: string; status: string; completed: boolean }[]>(`/v2/rounds?limit=${limit}`);
  entries = (id: string) => this.get<EntryView[]>(`/v2/rounds/${id}/entries`);
  market = (id: string) => this.get<MarketView>(`/v2/rounds/${id}/market`);
  result = (id: string) => this.get<ResultView>(`/v2/rounds/${id}/result`);
  proof = (id: string) => this.get<ProofView>(`/v2/rounds/${id}/proof`);
  mining = (id: string) => this.get<Record<string, unknown>>(`/v2/rounds/${id}/mining`);
  me = (id: string) => this.get<{ entry: Record<string, unknown>; shot_location: unknown; recovery_actions: string[] }>(`/v2/rounds/${id}/me`);
  receipt = (id: string) => this.get<ReceiptView>(`/v2/rounds/${id}/receipt`);
  walletEntries = (w: string) => this.get<{ round_id: string; components: { component: string; amount_paid: string | null; resolved: boolean; signature: string | null }[] }[]>(`/v2/wallets/${w}/entries`);
  ticket = () => this.get<TicketView>("/v2/queue/me");
  txStatus = (sig: string) => this.get<{ signature: string; status: string; slot: number | null; err: unknown; recovery: string | null }>(`/v2/transactions/${sig}`);

  queue = (wallet: string, attempt: string) => this.call<TicketView>("POST", "/v2/queue", { extras: 0 }, `web:${wallet}:queue:${attempt}`);
  replay = (wallet: string, lastRound: string) => this.call<TicketView>("POST", "/v2/arena/replay", { extras: 0 }, `web:${wallet}:replay:${lastRound}`);
  leave = (wallet: string, attempt: string) => this.call<{ left: boolean }>("DELETE", "/v2/queue/me", undefined, `web:${wallet}:leave:${attempt}`);
  heartbeat = () => this.call<TicketView>("POST", "/v2/queue/heartbeat", {});
  quote = (wallet: string, roundId: string, b: { offer_id: string; extras: number; rules_hash: string; session_signer: string }) =>
    this.call<QuoteResponse>("POST", `/v2/rounds/${roundId}/quote`, b, `web:${wallet}:quote:${b.offer_id}:${b.extras}:${b.session_signer}`);
  joinTx = (wallet: string, b: { quote_hash: string; offer_id: string; rules_hash: string }) =>
    this.call<JoinTemplate>("POST", "/v2/tx/join", b, `web:${wallet}:join:${b.quote_hash}`);
  recoveryTx = (wallet: string, route: string, roundId: string, target: string) =>
    this.call<Record<string, unknown>>("POST", `/v2/tx/${route}`, { round_id: roundId, wallet: target }, `web:${wallet}:${route}:${roundId}:${target}`);
}

export function b64(u: Uint8Array): string {
  let s = "";
  for (const c of u) s += String.fromCharCode(c);
  return btoa(s);
}
export function unb64(s: string): Uint8Array {
  const b = atob(s);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

// HTTP routes (PRD §12.1–12.2, contracts openapi.json). Stateless apart from
// auth tables; every response is {data, meta} or {error}.
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { Ajv2020 } from "ajv/dist/2020.js";
import { PublicKey } from "@solana/web3.js";
import { cancelTimeoutReason } from "@orbshot/sdk";
import { buildCancelTimeout, buildClaimFor, buildJoinRound } from "@orbshot/sdk/client";
import { AuthError, authenticate, challenge, revoke, verify, type AuthConfig } from "./auth.ts";
import { IDL_SHA256, type ChainPort } from "./chain.ts";
import type { Db } from "./db.ts";
import { Hub, DEFAULT_STREAM, type StreamOptions } from "./stream.ts";
import {
  eventSignatures, meta, proofBundle, publicEntry, roundResult, roundSummary, TERMINAL,
  type EntryRow, type RoundRow, type SnapshotRow,
} from "./views.ts";
import { httpRequests, httpSeconds, observeHub } from "./metrics.ts";

export interface AppConfig {
  auth: AuthConfig;
  corsOrigins: string[];
  endpoints: { tee_rpc: string; er_rpc: string; stream: string };
  programs: { delegation: string; permission: string; vrf: string; pyth_verifier: string };
  teeValidator: string;
  stream?: Partial<StreamOptions>;
  /** Requests per minute per IP: [reads, auth, tx]. */
  rateLimits?: [number, number, number];
  startStream?: boolean;
  /** Fastify trustProxy: false (default) or the proxy's address/CIDR list. */
  trustProxy?: boolean | string;
  /** Serve the V1 (Anchor, devnet-only) surface. Default true. Off: only /v1/auth/* (shared sign-in) answers under /v1. */
  v1?: boolean;
  /** ORB-ENG-004 orbshot-core routes under /v2 (absent: v1 only). */
  v2?: import("./v2.ts").V2Config;
}

// ------------------------------------------------------------- schemas

const schemaDir = new URL("./", import.meta.resolve("@orbshot/contracts/schemas/common.schema.json"));
export const ajv = new Ajv2020({ strict: false, allErrors: true });
for (const f of readdirSync(schemaDir)) ajv.addSchema(JSON.parse(readFileSync(new URL(f, schemaDir), "utf8")));
const schema = (ref: string) => ajv.getSchema(`https://orbshot.dev/schemas/${ref}`)!;

// -------------------------------------------------------------- errors

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
const notFound = (what: string) => new ApiError(404, "NotFound", `${what} not found`);
const conflict = (code: string, message: string) => new ApiError(409, code, message);

// ---------------------------------------------------------- rate limit

class Limiter {
  private hits = new Map<string, { n: number; at: number }>();
  allow(key: string, perMinute: number) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || now - h.at >= 60_000) {
      this.hits.set(key, { n: 1, at: now });
      if (this.hits.size > 50_000) this.hits.clear();
      return true;
    }
    return ++h.n <= perMinute;
  }
}

// --------------------------------------------------------------- app

export async function buildApp(db: Db, chain: ChainPort, cfg: AppConfig): Promise<{ app: FastifyInstance; hub: Hub }> {
  // Behind the same-origin proxy every request arrives from the proxy: trust
  // exactly the configured hop(s) so per-IP limits see the player's address.
  // The proxy overwrites X-Forwarded-For with its peer (never appends).
  const app = Fastify({ bodyLimit: 16 * 1024, genReqId: () => randomUUID(), logger: false, trustProxy: cfg.trustProxy ?? false });
  await app.register(cors, { origin: cfg.corsOrigins.length ? cfg.corsOrigins : false });
  await app.register(websocket, { options: { maxPayload: 1024 } });

  const hub = new Hub(db, chain, { ...DEFAULT_STREAM, ...cfg.stream }, schema("ws.schema.json#/$defs/ClientMessage"));
  if (cfg.startStream !== false) await hub.start();
  app.addHook("onClose", async () => hub.stop());
  observeHub(hub);
  app.addHook("onResponse", async (req, reply) => {
    // Route templates only (e.g. /v1/rounds/:round), never raw paths.
    const route = req.routeOptions.url ?? "unmatched";
    httpRequests.inc({ route, method: req.method, status: String(reply.statusCode) });
    httpSeconds.observe({ route }, reply.elapsedTime / 1000);
  });

  const limiter = new Limiter();
  const [readRpm, authRpm, txRpm] = cfg.rateLimits ?? [600, 20, 30];
  app.addHook("onRequest", async (req) => {
    // Classify by the route the router matched (its pattern, e.g. /v2/rounds/:id/quote),
    // never the raw URL: encoded or doubled-slash variants that still reach a
    // handler cannot fall into a looser group. Unmatched requests count as reads.
    const route = req.routeOptions.url ?? "";
    const group = /^\/v[12]\/auth\//.test(route) ? "auth" : /^\/v[12]\/(tx\/|queue(\/|$)|arena\/replay$|rounds\/:id\/quote$)/.test(route) ? "tx" : "read";
    const limit = group === "auth" ? authRpm : group === "tx" ? txRpm : readRpm;
    if (!limiter.allow(`${group}:${req.ip}`, limit)) throw new ApiError(429, "RateLimited", `too many ${group} requests`, true);
  });
  const v1On = cfg.v1 !== false;
  let v2Readiness: (() => Promise<{ ready: boolean } & Record<string, unknown>>) | null = null;
  if (!v1On)
    app.addHook("onRequest", async (req) => {
      const route = req.routeOptions.url ?? "";
      if (/^\/v1\//.test(route) && !/^\/v1\/auth\//.test(route)) throw new ApiError(404, "NotFound", "the V1 surface is not served by this deployment");
    });

  app.setErrorHandler((err: any, req, reply) => {
    let e: ApiError;
    if (err instanceof ApiError) e = err;
    else if (err instanceof AuthError) e = new ApiError(err.status, err.code, err.message);
    else if (err.statusCode === 413) e = new ApiError(413, "PayloadTooLarge", "body too large");
    else if (err.statusCode && err.statusCode < 500) e = new ApiError(400, "BadRequest", err.message);
    else if (/fetch failed|ECONNREFUSED|timeout|429/i.test(String(err.message))) e = new ApiError(503, "Unavailable", "upstream dependency unavailable", true);
    else {
      req.log?.error?.(err);
      if (process.env.API_DEBUG) console.error(err);
      e = new ApiError(500, "Internal", "internal error", true);
    }
    const recovery = (e as { recovery?: string }).recovery;
    reply.status(e.status).send({ error: { code: e.code, message: e.message, retryable: e.retryable, request_id: req.id, ...(recovery ? { recovery } : {}) } });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: { code: "NotFound", message: "no such route", retryable: false, request_id: req.id } });
  });

  // ------------------------------------------------------------ helpers

  const body = <T>(req: FastifyRequest, ref: string): T => {
    const v = schema(`domain.schema.json#/$defs/${ref}`);
    if (!v(req.body)) throw new ApiError(400, "BadRequest", ajv.errorsText(v.errors));
    return req.body as T;
  };
  const pubkey = (s: string, what: string) => {
    try {
      return new PublicKey(s);
    } catch {
      throw new ApiError(400, "BadRequest", `invalid ${what}`);
    }
  };
  const ok = (req: FastifyRequest, data: unknown, rows: any[] = [], extra: Record<string, unknown> = {}) => ({
    data,
    ...extra,
    meta: meta(req.id, rows),
  });
  const roundBy = async (key: string): Promise<RoundRow> => {
    pubkey(key, "round");
    const r = (await db.query("select * from rounds where round_pubkey = $1", [key])).rows[0];
    if (!r) throw notFound("round");
    return r;
  };
  const entriesOf = async (r: RoundRow) =>
    (await db.query("select * from entries where round_pubkey = $1 order by seat", [r.round_pubkey])).rows as EntryRow[];
  const snapsOf = async (r: RoundRow) =>
    (await db.query("select * from snapshots where round_pubkey = $1 order by kind desc", [r.round_pubkey])).rows as SnapshotRow[];
  const rulesOf = async (v: number) => chain.rules(v).catch(() => null);
  const qualityOf = async (r: RoundRow) =>
    ((await db.query("select tick from market_latest where round_pubkey = $1", [r.round_pubkey])).rows[0]?.tick?.quality as string) ?? undefined;
  const summary = async (r: RoundRow) => roundSummary(r, (await rulesOf(r.rules_version))?.wire ?? null, await chain.now(), chain.network, await qualityOf(r));
  const cursor = {
    encode: (v: string) => Buffer.from(v).toString("base64url"),
    decode: (c: string | undefined) => {
      if (!c) return null;
      const v = Buffer.from(c, "base64url").toString();
      if (!/^\d{1,20}$/.test(v)) throw new ApiError(400, "BadRequest", "invalid cursor");
      return v;
    },
  };
  const limitOf = (q: any) => {
    const n = q.limit === undefined ? 50 : Number(q.limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw new ApiError(400, "BadRequest", "limit must be 1..100");
    return n;
  };

  // Idempotency-Key (convenience only; the chain is the real guard).
  const idem = new Map<string, { hash: string; body: unknown; at: number }>();
  const idempotent = async (req: FastifyRequest, who: string, make: () => Promise<unknown>) => {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !key) return make();
    const k = `${who}:${req.url}:${key}`;
    const h = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
    const hit = idem.get(k);
    if (hit && Date.now() - hit.at < 60_000) {
      if (hit.hash !== h) throw conflict("IdempotencyConflict", "Idempotency-Key reused with a different body");
      return hit.body;
    }
    const out = await make();
    idem.set(k, { hash: h, body: out, at: Date.now() });
    if (idem.size > 10_000) idem.clear();
    return out;
  };

  // ------------------------------------------------------------- health

  /**
   * Admission (new rounds and joins) is separate from recovery: claims,
   * refunds and cancellations never depend on it (ORB-ENG-002 §11).
   */
  const ADMISSION_BLOCKING_ALERTS = ["pyth_auth", "vault_missing", "vault_shortfall", "liability_mismatch"];
  async function admission(paused: boolean) {
    const reasons: string[] = [];
    if (paused) reasons.push("onchain_paused");
    const soft = (await db.query("select value from system_state where key = 'pause_new_rounds'").catch(() => ({ rows: [] as any[] }))).rows[0]?.value;
    if (soft?.paused) reasons.push("operator_paused");
    const alerts = await db
      .query("select distinct kind from alerts where resolved_at is null and kind = any($1)", [ADMISSION_BLOCKING_ALERTS])
      .catch(() => ({ rows: [] as any[] }));
    for (const a of alerts.rows) reasons.push(`alert:${a.kind}`);
    return { open: reasons.length === 0, reasons };
  }

  app.get("/health/live", async (req) => ok(req, { status: "ok" }));
  app.get("/health/ready", async (req, reply: FastifyReply) => {
    if (!v1On) {
      // V2-only deployment: readiness is the V2 surface's own (same function as /v2/health/ready).
      if (!v2Readiness) return reply.status(503).send({ error: { code: "Unavailable", message: "no surface configured", retryable: false, request_id: req.id } });
      const r = await v2Readiness();
      reply.code(r.ready ? 200 : 503);
      return ok(req, r);
    }
    try {
      await db.query("select 1");
      await chain.slot();
    } catch {
      return reply.status(503).send({ error: { code: "Unavailable", message: "dependencies not ready", retryable: true, request_id: req.id } });
    }
    const active = await chain.active();
    return ok(req, {
      status: "ready",
      admission: await admission(active.paused),
      // Needs only a base RPC and the program; not this service.
      recovery: { claims: "available", cancel_timeout: "available" },
    });
  });

  // ------------------------------------------------------------- reads

  app.get("/v1/config", async (req) => {
    const active = await chain.active();
    const rules = await chain.rules(active.rulesVersion);
    return ok(req, {
      network: chain.network,
      genesis_hash: await chain.genesisHash(),
      program_id: chain.programId.toBase58(),
      programs: cfg.programs,
      tee_validator: cfg.teeValidator,
      endpoints: cfg.endpoints,
      idl_sha256: IDL_SHA256,
      rules_version: active.rulesVersion,
      rules_hash: rules.hashHex,
      rules: rules.wire,
      paused: active.paused,
      admission: await admission(active.paused),
      session_policy: {
        signer: "owner wallet, or a SessionTokenV2 for this program, wallet and signer",
        max_seconds: 300,
        round_scoped: true,
        rule: "valid_until <= the round's t_end, so a token cannot outlive the round it was used in",
        allowed_instructions: ["replace_shots"],
      },
    }, [{ last_slot: String(await chain.slot()) }]);
  });

  app.get("/v1/rounds/current", async (req) => {
    const active = await chain.active();
    let r: RoundRow | undefined;
    if (active.activeRound) r = (await db.query("select * from rounds where round_pubkey = $1", [active.activeRound])).rows[0];
    r ??= (await db.query("select * from rounds order by round_id desc limit 1")).rows[0];
    if (!r) throw notFound("round");
    return ok(req, await summary(r), [r]);
  });

  app.get("/v1/rounds", async (req) => {
    const q = req.query as any;
    const limit = limitOf(q);
    const after = cursor.decode(q.cursor);
    const phases: Record<string, string[]> = {
      LOBBY: ["open"], PREPARING: ["preparing"], SCHEDULED: ["scheduled"], READY: ["scheduled"], ACTIVE: ["scheduled"],
      SETTLING: ["scheduled", "settling"], FINALIZED: ["finalized"], CANCELLED: ["cancelled"],
    };
    if (q.status !== undefined && !phases[q.status]) throw new ApiError(400, "BadRequest", "unknown status");
    const rows = (
      await db.query(
        `select * from rounds where ($1::numeric is null or round_id < $1) and ($2::text[] is null or phase = any($2))
         order by round_id desc limit $3`,
        [after, q.status ? phases[q.status] : null, limit + 1],
      )
    ).rows as RoundRow[];
    let page = rows.slice(0, limit);
    const data: unknown[] = [];
    for (const r of page) data.push(await summary(r));
    // Clock-derived statuses (READY/ACTIVE/SETTLING) refine the phase filter.
    const filtered = q.status ? data.filter((d: any) => d.status === q.status) : data;
    if (q.status) page = page.filter((_r, i) => (data[i] as any).status === q.status);
    return ok(req, filtered, page, { page: { next_cursor: rows.length > limit ? cursor.encode(rows[limit - 1]!.round_id) : null } });
  });

  app.get("/v1/rounds/:round", async (req) => {
    const r = await roundBy((req.params as any).round);
    return ok(req, await summary(r), [r]);
  });

  app.get("/v1/rounds/:round/entries", async (req) => {
    const r = await roundBy((req.params as any).round);
    const sigs = await eventSignatures(db, r.round_id);
    const now = await chain.now();
    const es = await entriesOf(r);
    return ok(req, es.map((e) => publicEntry(r, e, now, sigs.claims.get(e.seat) ?? null)), [r], { page: { next_cursor: null } });
  });

  /** A mid-round market row older than this is reported STALE (ORB-ENG-002 §6.2). */
  const MARKET_STALE_MS = 2_000;
  app.get("/v1/rounds/:round/market", async (req) => {
    const r = await roundBy((req.params as any).round);
    const m = (
      await db.query("select *, (extract(epoch from now() - updated_at) * 1000)::bigint as age_ms from market_latest where round_pubkey = $1", [
        r.round_pubkey,
      ])
    ).rows[0];
    const tick = m?.tick ?? null;
    const publishedAgeMs = m ? Number(m.age_ms) : null;
    // The gateway's quality, unless its last publish is itself stale mid-round
    // (gateway down or lagging): then the stored tick is not current.
    const midRound = tick && tick.phase !== "ended";
    const quality = !tick ? "UNAVAILABLE" : midRound && publishedAgeMs! > MARKET_STALE_MS ? "STALE" : tick.quality;
    return ok(
      req,
      {
        round_id: r.round_id,
        ...(m ? { seq: String(m.seq), epoch: m.epoch } : {}),
        quality,
        baseline_proven: tick?.baseline_proven ?? false,
        published_age_ms: publishedAgeMs,
        tick,
      },
      [r],
    );
  });

  app.get("/v1/rounds/:round/result", async (req) => {
    const r = await roundBy((req.params as any).round);
    if (!TERMINAL.has(r.phase)) throw conflict("NotTerminal", `round is ${r.phase}`);
    const sigs = await eventSignatures(db, r.round_id);
    return ok(req, roundResult(r, await entriesOf(r), await snapsOf(r), sigs.claims, await chain.now()), [r]);
  });

  app.get("/v1/rounds/:round/proof", async (req) => {
    const r = await roundBy((req.params as any).round);
    if (!TERMINAL.has(r.phase)) throw conflict("NotTerminal", `round is ${r.phase}`);
    const rules = await rulesOf(r.rules_version);
    return ok(
      req,
      proofBundle({
        r,
        entries: await entriesOf(r),
        snaps: await snapsOf(r),
        sigs: await eventSignatures(db, r.round_id),
        rules: rules?.wire ?? null,
        rulesHashOk: !!rules && rules.hashHex === r.rules_hash,
        network: chain.network,
        genesis: await chain.genesisHash(),
        programId: chain.programId.toBase58(),
        idlSha256: IDL_SHA256,
        now: await chain.now(),
      }),
      [r],
    );
  });

  app.get("/v1/wallets/:wallet/entries", async (req) => {
    const wallet = pubkey((req.params as any).wallet, "wallet").toBase58();
    const q = req.query as any;
    const limit = limitOf(q);
    const after = cursor.decode(q.cursor);
    const rows = (
      await db.query(
        `select e.* from entries e join rounds r using (round_pubkey)
         where e.wallet = $1 and ($2::numeric is null or r.round_id < $2) order by r.round_id desc limit $3`,
        [wallet, after, limit + 1],
      )
    ).rows as EntryRow[];
    const page = rows.slice(0, limit);
    // Plain rows, not row_to_json: numeric must stay a decimal string.
    const rounds = new Map(
      ((await db.query("select * from rounds where round_pubkey = any($1)", [page.map((e) => e.round_pubkey)])).rows as RoundRow[]).map((r) => [r.round_pubkey, r]),
    );
    const now = await chain.now();
    const data: unknown[] = [];
    for (const e of page) {
      const r = rounds.get(e.round_pubkey)!;
      const sigs = await eventSignatures(db, r.round_id);
      data.push(publicEntry(r, e, now, sigs.claims.get(e.seat) ?? null));
    }
    const last = page.length ? rounds.get(page[page.length - 1]!.round_pubkey)! : null;
    return ok(req, data, [...rounds.values()], {
      page: { next_cursor: rows.length > limit && last ? cursor.encode(last.round_id) : null },
    });
  });

  app.get("/v1/transactions/:signature", async (req) => {
    const sig = (req.params as any).signature as string;
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sig)) throw new ApiError(400, "BadRequest", "invalid signature");
    // Base layer only: a PER signature is never looked up here.
    const st = await chain.txStatus(sig);
    return ok(req, st, [{ last_slot: st.slot ?? String(await chain.slot()) }]);
  });

  // -------------------------------------------------------------- auth

  app.post("/v1/auth/challenge", async (req) => {
    const b = body<{ wallet: string }>(req, "AuthChallengeRequest");
    pubkey(b.wallet, "wallet");
    return ok(req, await challenge(db, cfg.auth, b.wallet));
  });

  app.post("/v1/auth/verify", async (req) => {
    const b = body<{ wallet: string; message: string; signature_base64: string }>(req, "AuthVerifyRequest");
    return ok(req, await verify(db, cfg.auth, b.wallet, b.message, b.signature_base64));
  });

  app.post("/v1/auth/logout", async (req) => {
    const claims = await authenticate(db, cfg.auth.secret, req.headers.authorization);
    await revoke(db, claims);
    return ok(req, { revoked: true });
  });

  // -------------------------------------------------------- tx builders

  app.post("/v1/tx/join", async (req) => {
    const claims = await authenticate(db, cfg.auth.secret, req.headers.authorization);
    const b = body<{ round: string; expected_rules_hash: string }>(req, "TxJoinRequest");
    const r = await roundBy(b.round);
    if (r.phase !== "open") throw conflict("WrongPhase", `round is ${r.phase}`);
    if (r.rules_hash !== b.expected_rules_hash) throw conflict("RulesMismatch", "round rules hash differs from expected_rules_hash");
    if (r.entry_count >= r.max_players) throw conflict("LobbyFull", "lobby is full");
    if (Number(r.lobby_deadline) <= (await chain.now())) throw conflict("LobbyExpired", "lobby deadline passed");
    const joined = await db.query("select 1 from entries where round_pubkey = $1 and wallet = $2", [r.round_pubkey, claims.sub]);
    if (joined.rowCount) throw conflict("AlreadyJoined", "wallet already joined this round");
    const data = await idempotent(req, claims.sub, () =>
      buildJoinRound({ connection: chain.connection, network: chain.network, round: new PublicKey(r.round_pubkey), wallet: new PublicKey(claims.sub) }),
    );
    return ok(req, data, [r]);
  });

  app.post("/v1/tx/claim", async (req) => {
    const b = body<{ round: string; wallet: string; fee_payer: string }>(req, "TxClaimRequest");
    const r = await roundBy(b.round);
    const wallet = pubkey(b.wallet, "wallet");
    const payer = pubkey(b.fee_payer, "fee_payer");
    if (!TERMINAL.has(r.phase)) throw conflict("NotTerminal", `round is ${r.phase}`);
    const e = (await db.query("select * from entries where round_pubkey = $1 and wallet = $2", [r.round_pubkey, wallet.toBase58()])).rows[0] as EntryRow | undefined;
    if (!e) throw notFound("entry");
    if (e.claimed) throw conflict("AlreadyClaimed", "already claimed");
    if (BigInt(e.entitlement ?? "0") === 0n) throw conflict("NoEntitlement", "nothing owed to this wallet");
    // The recipient is always the entry's own wallet; no alternate recipient exists in the request.
    const data = await idempotent(req, req.ip, () =>
      buildClaimFor({ connection: chain.connection, network: chain.network, round: new PublicKey(r.round_pubkey), wallet, feePayer: payer }),
    );
    return ok(req, data, [r]);
  });

  app.post("/v1/tx/cancel-timeout", async (req) => {
    const b = body<{ round: string; fee_payer: string }>(req, "TxCancelRequest");
    const r = await roundBy(b.round);
    const payer = pubkey(b.fee_payer, "fee_payer");
    const reason = cancelTimeoutReason(
      {
        phase: r.phase,
        entryCount: r.entry_count,
        minPlayers: r.min_players,
        ready: r.ready,
        lobbyDeadline: Number(r.lobby_deadline),
        prepDeadline: Number(r.prep_deadline ?? 0),
        t0: Number(r.t0 ?? 0),
        settleDeadline: Number(r.settle_deadline ?? 0),
      },
      await chain.now(),
    );
    if (!reason) throw conflict("NotEligible", `round is ${r.phase} and no timeout has passed`);
    const data = await idempotent(req, req.ip, () =>
      buildCancelTimeout({ connection: chain.connection, network: chain.network, round: new PublicKey(r.round_pubkey), feePayer: payer }),
    );
    return ok(req, data, [r]);
  });

  // ---------------------------------------------------------- websocket

  app.get("/v1/stream", { websocket: true }, (socket, req) => void hub.attach(socket, req.ip));

  // Dynamic import: v2.ts extends ApiError from this module.
  if (cfg.v2) v2Readiness = (await import("./v2.ts")).registerV2(app, db, cfg.v2).readiness;

  return { app, hub };
}

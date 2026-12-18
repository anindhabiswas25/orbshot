// /v2 routes for orbshot-core (ORB-ENG-004 §7.1). v1 stays unchanged for
// the legacy devnet. Reads come from chain (SDK v2 CoreReader) and the
// arena tables; every mutation is idempotent (DB-backed, keyed by wallet,
// operation and Idempotency-Key) and a quote never reserves money.

import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import {
  actionInstructions, API_ERRORS, buildQuote, canonicalJson, CoreReader, decodeOreMiner, decodeWalletMiner, encodeGrant, ed25519InlineData,
  EXT, fromHex, hex, LEN, ore, outstandingSeats, planRound, restoreSnapshot, seatList, verifyQuote, type RoundArchive, type Action, type ApiErrorCode, type Quote, type RoundSnapshot,
} from "@orbshot/sdk/v2";
import {
  arenaState, heartbeat, joinQueue, leaveQueue, myTicket, offerFor, QueueError, queueTotals, replay, type ArenaKey,
} from "../../worker/src/v2/arena.ts";
import { since } from "../../worker/src/v2/outbox.ts";
import { MarketHub } from "./market-v2.ts";
import { authenticate } from "./auth.ts";
import { ApiError } from "./app.ts";
import type { Db } from "./db.ts";

export interface V2Config {
  key: ArenaKey;
  reader: CoreReader;
  /** Admission grant issuer (separate identity from keeper and governance). */
  grantIssuer: Keypair;
  authSecret: Buffer;
  genesisHash: string;
  /** Latest blockhash for unsigned transaction templates. */
  blockhash: () => Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  txStatus: (sig: string) => Promise<{ status: string; slot: number | null; err: unknown }>;
  network: string;
  networkFeeCap?: bigint;
  checkpointFee?: bigint;
  /** Per-wallet mutations per minute, shared across replicas. */
  walletOpsPerMinute?: number;
  /** Resolved deployment profile (ORB-LAB-001 §A.4); lab serves /lab/orb. */
  profile?: { kind: "production" } | { kind: "lab"; deployment: { name: string; elfSha256: string } };
  /** Max age of the gateway readiness row before it counts as not ready. */
  gatewayStatusMaxAgeMs?: number;
}

const ORE_MINER_LEN = 752;

export class V2Error extends ApiError {
  constructor(code: ApiErrorCode, message: string, readonly recovery?: string) {
    const shape = API_ERRORS[code];
    super(shape.status, code, message, shape.retryable);
  }
}
const v2err = (code: ApiErrorCode, message: string) => new V2Error(code, message, API_ERRORS[code].recovery);
const big = (v: unknown) => (v === null || v === undefined ? null : String(v));
const s = (x: unknown): unknown =>
  typeof x === "bigint" ? x.toString() : x instanceof PublicKey ? x.toBase58() : x instanceof Uint8Array ? hex(x) : Array.isArray(x) ? x.map(s) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([, v]) => typeof v !== "function").map(([k, v]) => [k, s(v)])) : x;

export function registerV2(app: FastifyInstance, db: Db, cfg: V2Config): { readiness: () => Promise<{ ready: boolean } & Record<string, unknown>> } {
  const { reader, key } = cfg;
  const hub = new MarketHub(db, { cluster: key.cluster, programId: key.programId });
  const hubStarted = hub.start().catch((e) => app.log.error({ err: e }, "market hub LISTEN failed"));
  app.addHook("onClose", async () => {
    await hubStarted;
    await hub.stop();
  });
  if (cfg.profile?.kind === "lab") {
    const profile = cfg.profile;
    app.register(async (a) => (await import("./lab/page.ts")).registerLabPage(a, { key, deployment: profile.deployment }));
  }
  const meta = (req: FastifyRequest, extra: Record<string, unknown> = {}) => ({ request_id: req.id, server_time_ms: Date.now(), ...extra });
  const ok = (req: FastifyRequest, data: unknown, extra: Record<string, unknown> = {}) => ({ data: s(data), meta: meta(req, extra) });

  const wallet = async (req: FastifyRequest) => (await authenticate(db, cfg.authSecret, req.headers.authorization)).sub;
  const mapQueue = (e: unknown): never => {
    if (e instanceof QueueError) {
      const code = (e.code in API_ERRORS ? e.code : e.status === 404 ? "NOT_FOUND" : e.status === 403 ? "FORBIDDEN" : "CONFLICT") as ApiErrorCode;
      throw v2err(code, e.message);
    }
    throw e;
  };
  const roundIdOf = (raw: string) => {
    if (!/^\d{1,20}$/.test(raw)) throw v2err("INVALID_REQUEST", "round id must be a u64");
    return BigInt(raw);
  };
  // A round closed by the rent sweep is served from its archived account
  // bytes (round_archive), decoded exactly as the live accounts would be.
  const snap = async (id: bigint): Promise<RoundSnapshot & { roundKey: PublicKey; archived?: boolean; archiveCommitment?: "confirmed" | "finalized" }> => {
    const sn = await reader.snapshot(id);
    // A live round is read from the chain. A COMPLETED round is archived (from a
    // finalized read) before the rent sweep closes anything, and the sweep then
    // closes its accounts one by one: while it runs, the chain holds a partial
    // round (entries and price evidence already gone). Serve the archive as soon
    // as it exists so replay never shows a half-closed round.
    if (sn && !sn.round.has("COMPLETED")) return sn;
    const row = (await db.query(`select archive, commitment from round_archive where cluster=$1 and program_id=$2 and round_id=$3`, [key.cluster, key.programId, id.toString()])).rows[0];
    if (!row && sn) return sn;
    if (!row) throw v2err("NOT_FOUND", `round ${id} not found on chain or in the archive`);
    return { ...restoreSnapshot(row.archive as RoundArchive, reader.programId), archiveCommitment: row.commitment as "confirmed" | "finalized" };
  };
  const source = (sn: { archived?: boolean }) => (sn.archived ? { source: "archive" } : { source: "chain" });

  // DB-backed throttle (shared by replicas) for personal mutations.
  const throttle = async (bucket: string, limit: number) => {
    const r = await db.query(
      `insert into rate_limits (bucket, window_start, hits) values ($1, date_trunc('minute', now()), 1)
       on conflict (bucket) do update set
         hits = case when rate_limits.window_start = date_trunc('minute', now()) then rate_limits.hits + 1 else 1 end,
         window_start = date_trunc('minute', now())
       returning hits`,
      [bucket],
    );
    if (r.rows[0].hits > limit) throw v2err("RATE_LIMITED", "too many requests for this wallet");
  };

  /** Idempotency-Key required on mutations; same key + different input → 422. */
  const idempotent = async (req: FastifyRequest, who: string, op: string, make: () => Promise<unknown>) => {
    const k = req.headers["idempotency-key"];
    if (typeof k !== "string" || !k || k.length > 200) throw v2err("INVALID_REQUEST", "Idempotency-Key header is required");
    const digest = createHash("sha256").update(canonicalJson({ url: req.url, body: req.body ?? null })).digest("hex");
    const prev = (await db.query(`select request_hash, response from idempotency_records where wallet=$1 and operation=$2 and key=$3 and expires_at > now()`, [who, op, k])).rows[0];
    if (prev) {
      if (prev.request_hash !== digest) throw v2err("IDEMPOTENCY_MISMATCH", "Idempotency-Key reused with different input");
      return prev.response;
    }
    await throttle(`w:${who}`, cfg.walletOpsPerMinute ?? 60);
    const out = s(await make());
    await db.query(
      `insert into idempotency_records (wallet, operation, key, request_hash, status, response, expires_at) values ($1,$2,$3,$4,200,$5, now() + interval '24 hours')
       on conflict (wallet, operation, key) do nothing`,
      [who, op, k, digest, JSON.stringify(out)],
    );
    return out;
  };

  // ---------------------------------------------------------------- config / arena

  app.get("/v2/config", async (req) => {
    const g = await reader.global();
    const rulesAcc = (await reader.many([reader.ix.pdas.rules(g.config.activeRules)]))[0];
    const { decodeRulesAccount } = await import("@orbshot/sdk/v2");
    const rules = rulesAcc ? decodeRulesAccount(rulesAcc.data).rules : null;
    return ok(req, {
      network: cfg.network, genesis_hash: cfg.genesisHash, program_id: reader.programId, arena: key.arena ?? 0,
      admission_signer: g.config.admissionSigner, rules_hash: g.config.activeRules, rules,
      pause: { admissions: (g.config.pause & 1) !== 0, deployments: (g.config.pause & 2) !== 0 },
      ore: { program: EXT.ore, programdata_slot: g.config.oreProgramSlot, board: EXT.oreBoard },
      timing: { admission_s: 15, picks_s: 12, locked_s: 6 }, settlement_policy: "v1", mining_policy: "shared-budget-v1",
    });
  });

  /** Readiness (ORB-LAB-001 §A.1): genesis, program, schema, gateway status and tick age. 503 when not ready. */
  const readiness = async () => {
    const reasons: string[] = [];
    const mig = await db.query(`select 1 from schema_migrations where version = '0009_market_v2.sql'`).catch(() => ({ rowCount: 0 }));
    if (!mig.rowCount) reasons.push("schema_missing");
    const gw = (await db.query(`select ready, reasons, detail, extract(epoch from (now() - updated_at)) * 1000 as age_ms from market_gateway_status where cluster=$1 and program_id=$2`, [key.cluster, key.programId]).catch(() => ({ rows: [] as any[] }))).rows[0];
    const maxAge = cfg.gatewayStatusMaxAgeMs ?? 5_000;
    if (!gw) reasons.push("gateway_status_missing");
    else {
      if (Number(gw.age_ms) > maxAge) reasons.push("gateway_status_stale");
      if (!gw.ready) reasons.push(...(gw.reasons as string[]).map((r) => `gateway:${r}`));
    }
    let chainOk = true;
    try {
      await reader.global();
    } catch {
      chainOk = false;
      reasons.push("chain_unreachable");
    }
    const ready = reasons.length === 0;
    return {
      ready, reasons, genesis_hash: cfg.genesisHash, program_id: key.programId, profile: cfg.profile?.kind ?? "production",
      deployment: cfg.profile?.kind === "lab" ? cfg.profile.deployment.name : null, elf_sha256: cfg.profile?.kind === "lab" ? cfg.profile.deployment.elfSha256 : null,
      schema: "0009_market_v2.sql", chain: chainOk, gateway: gw ? { ready: gw.ready, age_ms: Math.round(Number(gw.age_ms)), detail: gw.detail } : null,
      market_stream: { subscribers: hub.subscriberCount(), ...hub.stats },
    };
  };
  app.get("/v2/health/ready", async (req, reply) => {
    const r = await readiness();
    reply.code(r.ready ? 200 : 503);
    return ok(req, r);
  });

  app.get("/v2/arena", async (req) => {
    const g = await reader.global();
    const a = await arenaState(db, key);
    const totals = await queueTotals(db, key);
    let round: null | Record<string, unknown> = null;
    let components = null;
    if (g.arena.hasActive) {
      const sn = await reader.snapshot(g.arena.activeRound);
      if (sn) {
        const r = sn.round;
        const out = outstandingSeats(r.masks);
        round = {
          round_id: r.roundId, status: r.status, official_round_id: r.officialRound, seats: r.entryCount, funded: seatList(r.masks.funded).length,
          cleared: seatList(r.masks.funded).length - seatList(out).length, t0: r.t0, t_lock: r.tLock, t_end: r.tEnd, settle_deadline: r.settleDeadline,
          offer_deadline: r.offerDeadline, prep_deadline: r.prepDeadline,
        };
        components = { open: seatList(out).length, outstanding_seats: seatList(out) };
      }
    }
    const remaining = g.board && g.board.endSlot !== (1n << 64n) - 1n && g.board.endSlot > g.clock.slot ? g.board.endSlot - g.clock.slot : null;
    const replayAllowed = a?.phase === "results";
    return ok(req, {
      phase: a?.phase ?? "waiting", blocking_reason: a?.blocking_reason ?? null, server_time_unix: g.clock.unix, slot: g.clock.slot,
      active_round: round, settlement: components, last_result_round_id: g.arena.lastResultRound || null,
      queue: totals, mining_available: (g.config.pause & 2) === 0,
      ore: { bound_round_id: g.arena.bindingHighWater, board_round_id: g.board?.roundId ?? null, remaining_slots: remaining, end_slot: g.board?.endSlot ?? null },
      replay_allowed: replayAllowed, next_offer_at: null, estimate_confidence: remaining === null ? "none" : "low",
    }, { commitment: "confirmed", source_slot: g.clock.slot.toString() });
  });

  // ---------------------------------------------------------------- queue

  // Private beta: only wallets with an active on-chain allowlist entry may
  // queue. join_round checks the same account, so a direct join that skips
  // this service is refused too.
  const requireListed = async (w: string) => {
    if (!(await reader.allowlisted([w])).has(w)) throw v2err("FORBIDDEN", "wallet is not on the private-beta allowlist");
  };
  app.post("/v2/queue", async (req) => {
    const w = await wallet(req);
    const extras = Number((req.body as any)?.extras ?? 0);
    return ok(req, await idempotent(req, w, "queue.join", async () => (await requireListed(w), joinQueue(db, key, w, { extras }).catch(mapQueue))));
  });
  app.get("/v2/queue/me", async (req) => {
    const w = await wallet(req);
    const t = await myTicket(db, key, w);
    if (!t) throw v2err("NOT_FOUND", "no ticket");
    return ok(req, t);
  });
  app.delete("/v2/queue/me", async (req) => {
    const w = await wallet(req);
    return ok(req, await idempotent(req, w, "queue.leave", async () => ({ left: await leaveQueue(db, key, w) })));
  });
  app.post("/v2/queue/heartbeat", async (req) => {
    const w = await wallet(req);
    return ok(req, await heartbeat(db, key, w).catch(mapQueue));
  });
  app.post("/v2/arena/replay", async (req) => {
    const w = await wallet(req);
    const extras = Number((req.body as any)?.extras ?? 0);
    return ok(req, await idempotent(req, w, "arena.replay", async () => (await requireListed(w), replay(db, key, w, extras).catch(mapQueue))));
  });

  // ---------------------------------------------------------------- quote and join

  app.post("/v2/rounds/:id/quote", async (req) => {
    const w = await wallet(req);
    const id = roundIdOf((req.params as any).id);
    const b = (req.body ?? {}) as { offer_id?: string; extras?: number; rules_hash?: string; session_signer?: string | null };
    if (typeof b.offer_id !== "string" || !Number.isInteger(b.extras) || b.extras! < 0 || b.extras! > 3 || typeof b.rules_hash !== "string") {
      throw v2err("INVALID_REQUEST", "offer_id, extras (0..3) and rules_hash are required");
    }
    return ok(req, await idempotent(req, w, `quote:${b.offer_id}`, async () => {
      const offer = await offerFor(db, key, b.offer_id!, w).catch(mapQueue);
      if (String(offer.round_id) !== id.toString()) throw v2err("QUOTE_CHANGED", "offer is for another round");
      if (offer.rules_hash !== b.rules_hash) throw v2err("QUOTE_CHANGED", "rules changed");
      const g = await reader.global();
      if (g.config.pause & 1) throw v2err("PAUSED", "admissions are paused");
      if (cfg.profile?.kind === "lab") {
        // Market-only lab binary (join refuses extras on chain): refuse before quoting.
        if (b.extras! > 0) throw v2err("INVALID_REQUEST", "the devnet lab is market-only: extras must be 0");
      } else if (g.board && g.board.roundId !== BigInt(offer.official_round)) throw v2err("ORE_WINDOW_UNSAFE", "the bound ORE round is no longer current");
      const sn = await snap(id);
      const wpk = new PublicKey(w);
      const auth = reader.ix.pdas.oreAuth(wpk);
      const [wm, miner, authAcc] = await reader.many([reader.ix.pdas.walletMiner(wpk), ore.miner(auth), auth]);
      if (wm && decodeWalletMiner(wm.data).open && b.extras! > 0) throw v2err("ORE_POSITION_OPEN", "previous mining position still open");
      const m = miner ? decodeOreMiner(miner.data) : null;
      const rentFor = (await reader.rent()).minimumBalance;
      let session: string | null = null;
      if (b.session_signer) {
        try {
          session = new PublicKey(b.session_signer).toBase58();
        } catch {
          throw v2err("INVALID_REQUEST", "invalid session_signer");
        }
      }
      const build = () => buildQuote({
        cluster: cfg.genesisHash, programId: reader.programId.toBase58(), roundId: id, officialRoundId: BigInt(offer.official_round), wallet: w,
        seat: offer.seat, offerId: offer.id, grantNonce: BigInt(offer.grant_nonce), sessionSigner: session, rulesHash: b.rules_hash!,
        extras: b.extras!, entryLamports: sn.rules.entryLamports, extraUnitLamports: sn.rules.extraUnitLamports,
        rent: { entry: rentFor(LEN.Entry), walletMiner: rentFor(LEN.WalletMiner), oreMiner: rentFor(ORE_MINER_LEN), authorityFloor: rentFor(0) },
        walletMinerExists: !!wm, oreMiner: { exists: !!m, checkpointFee: m?.checkpointFee ?? 0n }, authorityLamports: BigInt(authAcc?.lamports ?? 0),
        checkpointFee: cfg.checkpointFee ?? 10_000n, setupCapMax: sn.rules.setupCapMax, networkFeeCap: cfg.networkFeeCap ?? 15_000n,
        expiresAtUnix: BigInt(Math.floor(new Date(offer.expires_at).getTime() / 1000)), deployBeforeSlot: BigInt(offer.deploy_before_slot), feePayer: w,
      });
      let q: Quote;
      try {
        q = build();
      } catch (e) {
        if ((e as Error).message === "SETUP_CAP_EXCEEDED") throw v2err("SETUP_CAP_EXCEEDED", "mining setup for this wallet exceeds the rules cap");
        throw e;
      }
      const grant = {
        programId: reader.programId.toBytes(), cluster: new PublicKey(cfg.genesisHash).toBytes(), arena: key.arena ?? 0, roundId: id,
        officialRound: BigInt(offer.official_round), wallet: wpk.toBytes(), seat: offer.seat, extras: b.extras!, nonce: BigInt(offer.grant_nonce),
        expiresAt: BigInt(q.expires_at_unix_s), rulesHash: fromHex(b.rules_hash!), maxDebit: BigInt(q.grant_max_debit_lamports),
        sessionSigner: session ? new PublicKey(session).toBytes() : new Uint8Array(32),
      };
      const bytes = encodeGrant(grant);
      const sig = nacl.sign.detached(bytes, cfg.grantIssuer.secretKey);
      await db.query(
        `insert into quotes (quote_hash, offer_id, wallet, extras, max_debit, grant_max_debit, body, grant_bytes, grant_sig, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (quote_hash) do nothing`,
        [q.quote_hash, offer.id, w, b.extras, q.max_wallet_debit_lamports, q.grant_max_debit_lamports, JSON.stringify(q), Buffer.from(bytes), Buffer.from(sig), offer.expires_at],
      );
      await db.query(`update offers set state='quoted', updated_at=now() where id=$1 and state='offered'`, [offer.id]);
      return {
        quote: q,
        disclosures: [
          "A quote reserves no money. The join transaction debits at most max_wallet_debit_lamports.",
          "Mining stake is spent only on mapped matches; unused reserve is returned. ORE outcomes are decided by the official ORE program.",
          "If the round is cancelled every entry and unspent reserve is refunded. There is no rollover.",
        ],
        source_slot: sn.now.slot,
      };
    }));
  });

  app.post("/v2/tx/join", async (req) => {
    const w = await wallet(req);
    const b = (req.body ?? {}) as { quote_hash?: string; offer_id?: string; rules_hash?: string };
    if (typeof b.quote_hash !== "string" || !/^[0-9a-f]{64}$/.test(b.quote_hash)) throw v2err("INVALID_REQUEST", "quote_hash required");
    return ok(req, await idempotent(req, w, `join:${b.quote_hash}`, async () => {
      const row = (await db.query(`select * from quotes where quote_hash=$1`, [b.quote_hash])).rows[0];
      if (!row || row.wallet !== w) throw v2err("QUOTE_CHANGED", "unknown quote for this wallet");
      const q = row.body as Quote;
      if (!verifyQuote(q)) throw v2err("QUOTE_CHANGED", "quote hash mismatch");
      if (b.offer_id && b.offer_id !== q.offer_id) throw v2err("QUOTE_CHANGED", "offer mismatch");
      if (b.rules_hash && b.rules_hash !== q.rules_hash) throw v2err("QUOTE_CHANGED", "rules mismatch");
      if (new Date(row.expires_at).getTime() <= Date.now()) throw v2err("OFFER_EXPIRED", "quote expired");
      await offerFor(db, key, q.offer_id, w).catch(mapQueue);
      const grantBytes = new Uint8Array(row.grant_bytes);
      const ed = new (await import("@solana/web3.js")).TransactionInstruction({
        programId: EXT.ed25519, keys: [], data: Buffer.from(ed25519InlineData(cfg.grantIssuer.publicKey.toBytes(), new Uint8Array(row.grant_sig), grantBytes)),
      });
      const g = {
        programId: reader.programId.toBytes(), cluster: grantBytes.slice(32, 64), arena: key.arena ?? 0, roundId: BigInt(q.round_id),
        officialRound: BigInt(q.official_round_id), wallet: new PublicKey(w).toBytes(), seat: q.seat, extras: q.extra_picks, nonce: BigInt(q.grant_nonce),
        expiresAt: BigInt(q.expires_at_unix_s), rulesHash: fromHex(q.rules_hash), maxDebit: BigInt(q.grant_max_debit_lamports),
        sessionSigner: q.session_signer ? new PublicKey(q.session_signer).toBytes() : new Uint8Array(32),
      };
      const [, join] = reader.ix.join(g, new Uint8Array(row.grant_sig), cfg.grantIssuer.publicKey.toBytes(), 0);
      const tx = await template([ed, join!], new PublicKey(w));
      await db.query(`update offers set state='signed', updated_at=now() where id=$1 and state in ('offered','quoted')`, [q.offer_id]);
      return { ...tx, quote_hash: q.quote_hash, decoded: { program: reader.programId, instruction: "join_round", seat: q.seat, extras: q.extra_picks, grant_max_debit_lamports: q.grant_max_debit_lamports, max_wallet_debit_lamports: q.max_wallet_debit_lamports, accounts: join!.keys.map((k) => ({ pubkey: k.pubkey, signer: k.isSigner, writable: k.isWritable })) } };
    }));
  });

  const template = async (ixs: TransactionInstruction[], feePayer: PublicKey) => {
    const { blockhash, lastValidBlockHeight } = await cfg.blockhash();
    const tx = new Transaction({ feePayer, blockhash, lastValidBlockHeight }).add(...ixs);
    const required = tx.compileMessage().accountKeys.slice(0, tx.compileMessage().header.numRequiredSignatures).map((k) => k.toBase58());
    return {
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      required_signers: required, blockhash, last_valid_block_height: lastValidBlockHeight,
    };
  };

  app.get("/v2/transactions/:sig", async (req) => {
    const sig = (req.params as any).sig as string;
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) throw v2err("INVALID_REQUEST", "invalid signature");
    const st = await cfg.txStatus(sig);
    return ok(req, { signature: sig, ...st, recovery: st.status === "unknown" ? API_ERRORS.TX_UNKNOWN.recovery : null });
  });

  // ---------------------------------------------------------------- rounds (public)

  const publicRound = (sn: RoundSnapshot) => {
    const r = sn.round;
    const final = r.status === "FINALIZED" || r.status === "CANCELLED";
    return {
      round_id: r.roundId, status: r.status, completed: r.has("COMPLETED"), official_round_id: r.officialRound, rules_hash: r.rulesHash,
      asset_x: r.has("PAIR_SELECTED") ? r.assetX : null, asset_y: r.has("PAIR_SELECTED") ? r.assetY : null, entry_count: r.entryCount,
      deposited_lamports: r.grossDeposits, valid_count: final ? r.validCount : null, prize_pool_lamports: final && r.status === "FINALIZED" ? BigInt(r.validCount) * sn.rules.entryLamports : null,
      winners: final ? r.winnerCount : null, offer_deadline: r.offerDeadline, prep_deadline: r.prepDeadline, t0: r.t0, t_lock: r.tLock, t_end: r.tEnd,
      settle_deadline: r.settleDeadline, cancel_reason: r.status === "CANCELLED" ? r.cancelReason : null,
      roster: r.roster.map((w, seat) => (w ? { seat, wallet: w } : null)).filter(Boolean),
    };
  };
  app.get("/v2/rounds/current", async (req) => {
    const g = await reader.global();
    const id = g.arena.hasActive ? g.arena.activeRound : g.arena.lastResultRound;
    if (!id) throw v2err("NOT_FOUND", "no round yet");
    return ok(req, publicRound(await snap(id)), { commitment: "confirmed" });
  });
  app.get("/v2/rounds", async (req) => {
    const list = await reader.discover(BigInt(Math.min(Number((req.query as any)?.limit ?? 20), 100)));
    return ok(req, list.reverse().map((r) => ({ round_id: r.id, status: r.status, completed: r.completed })), { page: { next_cursor: null } });
  });
  app.get("/v2/rounds/:id", async (req) => {
    const sn = await snap(roundIdOf((req.params as any).id));
    // An archive reports the commitment it was read at, never more.
    return ok(req, publicRound(sn), { commitment: sn.archiveCommitment ?? "confirmed", ...source(sn) });
  });
  app.get("/v2/rounds/:id/entries", async (req) => {
    const sn = await snap(roundIdOf((req.params as any).id));
    const revealed = sn.round.status === "FINALIZED" || sn.round.status === "CANCELLED" || sn.round.status === "SETTLING";
    return ok(req, sn.entries.map((e) => ({
      seat: e.seat, wallet: e.wallet, deposit_lamports: e.deposit, extras: e.extras,
      // Picks are withheld until reveal (§6.2).
      market: revealed && e.revealed ? e.market.filter((c) => c !== 255) : null, score: e.scored ? e.score : null,
    })));
  });
  app.get("/v2/rounds/:id/market", async (req) => {
    const sn = await snap(roundIdOf((req.params as any).id));
    const r = sn.round;
    // latest_tick: the gateway's latest public tick (reconnect snapshot; same
    // wire format as /v2/stream topic market:<round_id>), or null.
    const latest = await hub.snapshot(r.roundId.toString());
    return ok(req, { asset_x: r.assetX, asset_y: r.assetY, open_prices: sn.evidence.open ? r.openPrices : null, close_prices: sn.evidence.close ? r.closePrices : null, x: r.status === "FINALIZED" ? r.x : null, y: r.status === "FINALIZED" ? r.y : null, status: !sn.evidence.open ? "BASELINE_PENDING" : !sn.evidence.close ? "LIVE" : "VERIFIED_CLOSE", latest_tick: latest });
  });
  app.get("/v2/rounds/:id/result", async (req) => {
    const sn = await snap(roundIdOf((req.params as any).id));
    const r = sn.round;
    if (r.status !== "FINALIZED" && r.status !== "CANCELLED") throw v2err("SETTLEMENT_PENDING", "result not final");
    return ok(req, {
      kind: r.status, best_score: r.has("HAS_BEST") ? r.bestScore : null, x: r.x, y: r.y, valid: r.validCount, winners: seatList(r.masks.winner),
      market_paid_lamports: r.claimedTotal, mining_deployed_lamports: r.miningDeployed, mining_released_lamports: r.miningReleased,
      mining_sol_paid_lamports: r.miningSolPaid, ore_paid: r.orePaid, winning_square: r.winningSquare, completed: r.has("COMPLETED"),
      outstanding_seats: seatList(outstandingSeats(r.masks)),
    });
  });
  app.get("/v2/rounds/:id/proof", async (req) => {
    const id = roundIdOf((req.params as any).id);
    const sn = await snap(id);
    const refs = (await db.query(`select kind, sha256, uri, signature, slot, replicated from proof_refs where cluster=$1 and program_id=$2 and round_id=$3 order by kind`, [key.cluster, key.programId, id.toString()])).rows;
    const r = sn.round;
    return ok(req, {
      program_id: reader.programId, round: reader.ix.pdas.round(id), rules_hash: r.rulesHash, pair: { asset_x: r.assetX, asset_y: r.assetY },
      selection_commit: r.has("COMPLETED") || r.status === "FINALIZED" ? r.selectionCommit : null,
      map: r.has("MAPPED") ? { seed: r.mapSeed, cells: r.map } : null, ore: { official_round_id: r.officialRound, entropy: r.has("OUTCOME") ? r.oreEntropy : null, winning_square: r.winningSquare },
      evidence: { open: sn.evidence.open ? reader.ix.pdas.evidence(reader.ix.pdas.round(id), 0) : null, close: sn.evidence.close ? reader.ix.pdas.evidence(reader.ix.pdas.round(id), 1) : null },
      archive: refs, complete: r.has("COMPLETED") && refs.length > 0,
    });
  });
  app.get("/v2/rounds/:id/mining", async (req) => {
    const sn = await snap(roundIdOf((req.params as any).id));
    const r = sn.round;
    const final = r.status === "FINALIZED" || r.status === "CANCELLED";
    return ok(req, {
      official_round_id: r.officialRound, mapped: r.has("MAPPED"), map: r.has("MAPPED") ? r.map : null, winning_square: r.winningSquare, outcome_recorded: r.has("OUTCOME"),
      positions: final ? sn.entries.filter((e) => e.extras > 0).map((e) => ({ seat: e.seat, state: e.miningState, skip_reason: e.skipReason, requested_mask: e.requestedMask, executed_mask: e.executedMask, deployed: e.deployed, released: e.released, sol_paid: e.solPaid, ore_paid: e.orePaid })) : null,
    });
  });

  // ---------------------------------------------------------------- personal

  app.get("/v2/rounds/:id/me", async (req) => {
    const w = await wallet(req);
    const sn = await snap(roundIdOf((req.params as any).id));
    const e = sn.entries.find((x) => x.wallet.toBase58() === w);
    if (!e) throw v2err("NOT_FOUND", "no entry for this wallet");
    const recovery = sn.archived ? [] : planRound(sn).filter((a) => a.wallet?.toBase58() === w).map((a) => a.kind);
    // Private cells are read by the owner straight from PER / the SDK, never via this API.
    return ok(req, { entry: e, shot_location: sn.shots[w], recovery_actions: recovery });
  });
  app.get("/v2/rounds/:id/receipt", async (req) => {
    const w = await wallet(req);
    const id = roundIdOf((req.params as any).id);
    const comps = (await db.query(`select component, amount_due, amount_paid, raw_units, reason, signature, commitment, resolved from settlement_components where cluster=$1 and program_id=$2 and round_id=$3 and wallet=$4 order by component`, [key.cluster, key.programId, id.toString(), w])).rows;
    const sn = await snap(id).catch(() => null);
    const e = sn?.entries.find((x) => x.wallet.toBase58() === w) ?? null;
    return ok(req, {
      round_id: id, wallet: w, components: comps.map((c) => ({ ...c, amount_due: big(c.amount_due), amount_paid: big(c.amount_paid), raw_units: big(c.raw_units) })),
      chain: e ? { deposit: e.deposit, market_paid: e.marketPaid, released: e.released, deployed: e.deployed, sol_paid: e.solPaid, ore_paid: e.orePaid, setup_actual: e.setupActual } : null,
      pending: sn && !sn.archived ? planRound(sn).filter((a) => a.wallet?.toBase58() === w).map((a) => a.kind) : [],
    });
  });
  app.get("/v2/wallets/:wallet/entries", async (req) => {
    const w = await wallet(req);
    if ((req.params as any).wallet !== w) throw v2err("FORBIDDEN", "owner-only");
    const rows = (await db.query(`select round_id, component, amount_paid, resolved, signature from settlement_components where cluster=$1 and program_id=$2 and wallet=$3 order by round_id desc, component limit 500`, [key.cluster, key.programId, w])).rows;
    const byRound = new Map<string, any[]>();
    for (const r of rows) byRound.set(String(r.round_id), [...(byRound.get(String(r.round_id)) ?? []), { component: r.component, amount_paid: big(r.amount_paid), resolved: r.resolved, signature: r.signature }]);
    return ok(req, [...byRound].map(([round_id, components]) => ({ round_id, components })), { page: { next_cursor: null } });
  });

  // ---------------------------------------------------------------- permissionless recovery tx

  const RECOVERY: Record<string, Action["kind"][]> = {
    claim: ["claim_for"], "cancel-timeout": ["cancel_timeout"], checkpoint: ["checkpoint"], release: ["release_unused"],
    "settle-sol": ["settle_mining_sol"], "claim-ore": ["claim_ore"],
  };
  for (const [route, kinds] of Object.entries(RECOVERY)) {
    app.post(`/v2/tx/${route}`, async (req) => {
      const caller = await wallet(req);
      const b = (req.body ?? {}) as { round_id?: string; wallet?: string };
      if (typeof b.round_id !== "string") throw v2err("INVALID_REQUEST", "round_id required");
      const id = roundIdOf(b.round_id);
      const target = b.wallet ?? caller;
      return ok(req, await idempotent(req, caller, `tx.${route}:${id}:${target}`, async () => {
        const sn = await snap(id);
        const action = planRound(sn).find((a) => kinds.includes(a.kind) && (kinds[0] === "cancel_timeout" || a.wallet?.toBase58() === target));
        if (!action) {
          const e = sn.entries.find((x) => x.wallet.toBase58() === target);
          if (kinds[0] !== "cancel_timeout" && !e) throw v2err("NOT_FOUND", "no entry for this wallet");
          // Already resolved (or not yet due): no money can move twice.
          return { already_resolved: true, status: sn.round.status, pending: planRound(sn).map((a) => a.kind) };
        }
        const ixs = actionInstructions(reader.ix, sn, action, { payer: new PublicKey(caller) })!;
        return { ...(await template(ixs, new PublicKey(caller))), action: action.kind, recipient: action.wallet ?? null };
      }));
    });
  }

  // ---------------------------------------------------------------- events

  /** Resume/snapshot fallback for the durable stream (§7.2). */
  app.get("/v2/events", async (req) => {
    const q = req.query as { topic?: string; after?: string };
    if (!q.topic || !/^[a-z.]+(:[A-Za-z0-9]+)?$/.test(q.topic)) throw v2err("INVALID_REQUEST", "topic required");
    let who: string | null = null;
    if (q.topic.startsWith("queue.me:") || q.topic.startsWith("wallet.me:")) {
      who = await wallet(req);
      if (q.topic.split(":")[1] !== who) throw v2err("FORBIDDEN", "private topic");
    }
    const after = /^\d{1,20}$/.test(q.after ?? "") ? BigInt(q.after!) : 0n;
    return ok(req, await since(db, q.topic, after, who));
  });

  app.get("/v2/stream", { websocket: true }, (socket, req) => {
    const subs = new Map<string, bigint>();
    const marketSubs = new Set<string>();
    let who: string | null = null;
    // The token is re-validated while the socket lives: expiry before every
    // delivery, revocation (DB) at least every 30 s. On failure the identity
    // and every owner-only subscription are dropped.
    let session: { token: string; exp: number; checkedAt: number } | null = null;
    let timer: NodeJS.Timeout | null = null;
    const isPrivate = (t: string) => t.startsWith("queue.me:") || t.startsWith("wallet.me:");
    const dropSession = () => {
      who = null;
      session = null;
      for (const t of [...subs.keys()]) if (isPrivate(t)) subs.delete(t);
      socket.send(JSON.stringify({ error: { code: "UNAUTHENTICATED", topic: "*" } }));
    };
    const sessionValid = async () => {
      if (!session) return;
      const now = Date.now();
      if (session.exp * 1000 <= now) return dropSession();
      if (now - session.checkedAt >= 30_000) {
        try {
          await authenticate(db, cfg.authSecret, `Bearer ${session.token}`);
          session.checkedAt = now;
        } catch {
          dropSession();
        }
      }
    };
    const pump = async () => {
      await sessionValid();
      for (const [topic, after] of subs) {
        const ev = await since(db, topic, after, who, 100).catch(() => []);
        for (const e of ev) {
          socket.send(JSON.stringify(e));
          subs.set(topic, BigInt(e.sequence));
        }
      }
    };
    socket.on("message", async (raw: Buffer) => {
      try {
        const m = JSON.parse(raw.toString()) as { op: string; topic?: string; after?: string; token?: string };
        if (m.op === "auth" && m.token) {
          const c = await authenticate(db, cfg.authSecret, `Bearer ${m.token}`).catch(() => null);
          if (!c) {
            if (session) dropSession();
            else socket.send(JSON.stringify({ error: { code: "UNAUTHENTICATED", topic: "*" } }));
            return;
          }
          who = c.sub;
          session = { token: m.token, exp: c.exp, checkedAt: Date.now() };
        }
        else if (m.op === "subscribe" && m.topic && /^market:[0-9]{1,20}$/.test(m.topic)) {
          // Live, non-durable, public: latest snapshot first, then ticks.
          if (marketSubs.size >= 4) return;
          marketSubs.add(m.topic);
          await hub.subscribe(socket, m.topic.slice("market:".length));
        }
        else if (m.op === "subscribe" && m.topic && /^[a-z.]+(:[A-Za-z0-9]+)?$/.test(m.topic)) {
          await sessionValid();
          if (isPrivate(m.topic) && m.topic.split(":")[1] !== who) {
            socket.send(JSON.stringify({ error: { code: "FORBIDDEN", topic: m.topic } }));
            return;
          }
          if (subs.size >= 8) return;
          subs.set(m.topic, /^\d{1,20}$/.test(m.after ?? "") ? BigInt(m.after!) : 0n);
          timer ??= setInterval(() => void pump(), 500);
          await pump();
        }
      } catch {
        socket.send(JSON.stringify({ error: { code: "INVALID_REQUEST" } }));
      }
    });
    socket.on("close", () => {
      if (timer) clearInterval(timer);
      hub.unsubscribeAll(socket);
    });
    void req;
  });
  return { readiness };
}

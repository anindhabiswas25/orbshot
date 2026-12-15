// Coordinator/keeper loop (PRD §11.1). Each tick: read chain state for every
// tracked round, plan, sync jobs, lease due jobs and execute them. On startup
// the tracked set is rebuilt from chain (every round with open obligations),
// so a restarted or second keeper picks up exactly where the chain is.
import type { Connection, PublicKey } from "@solana/web3.js";
import { PublicKey as PK } from "@solana/web3.js";
import { errorName as sdkErrorName } from "@orbshot/sdk";
import type { Chain } from "./chain.ts";
import { alert, finishRounds, isPaused, resolveAlert, setPause, type Db } from "./db.ts";
import { actionFailures, perClockSkew, rebroadcasts, txSent } from "./metrics.ts";
import { archive, fetchSigned, Prefetcher, PythAuthError, snapshotIxs } from "./evidence.ts";
import { backoff, lease, release, syncJobs, type Job } from "./jobs.ts";
import { build, type RoundCtx } from "./actions.ts";
import type { Per } from "./per.ts";
import { planGlobal, planRound, type Clocks, type RoundView } from "./plan.ts";
import { Sender, SendError, type Net } from "./tx.ts";
import { logLine } from "./redact.ts";

export const GLOBAL = "global";
const log = (o: Record<string, unknown>) => console.log(logLine(o));

/** A confirmed transaction whose effect still isn't visible after this long may be retried. */
const CONFIRMED_GRACE_MS = 20_000;
/** A signature still pending after this long is re-broadcast verbatim (dropped packets). */
const REBROADCAST_AFTER_MS = 2_000;

export class Coordinator {
  readonly tracked = new Set<string>();
  private ctx = new Map<string, { ctx: RoundCtx; view: RoundView }>();
  private rules = new Map<number, any>();
  readonly base: Sender;
  readonly er: Sender;
  lastClocks: Clocks = { base: 0, per: null };
  private prefetch: Prefetcher;
  /** Wall-clock ms of the next snapshot boundary that still needs evidence. */
  private boundaries = new Map<string, number[]>();

  constructor(
    private db: Db,
    private chain: Chain,
    private per: Per,
    readonly owner: string,
  ) {
    this.base = new Sender(db, chain.conn, "base", sdkErrorName);
    // ER sends go through the (token-refreshing) TEE connection.
    const erNet: Net = {
      getLatestBlockhash: async (c?: any) => (await per.connection()).getLatestBlockhash(c),
      sendRawTransaction: async (raw: any, o?: any) => (await per.connection()).sendRawTransaction(raw, o),
      getSignatureStatuses: async (s: any, o?: any) => (await per.connection()).getSignatureStatuses(s, o),
      getBlockHeight: async (c?: any) => (await per.connection()).getBlockHeight(c),
    } as Net;
    this.er = new Sender(db, erNet, "er", sdkErrorName);
    this.prefetch = new Prefetcher(chain, (round) => {
      this.wake();
      void this.fastLane(round).catch((e) => log({ step: "fast_lane_error", round, error: String((e as Error).message ?? e).slice(0, 200) }));
    });
  }

  /**
   * Evidence just arrived for `round`: lease and run that round's due jobs
   * now (the submit job among them, if planned) instead of after the next
   * full tick. Leases are exclusive, so this never runs a job twice.
   */
  private async fastLane(round: string) {
    if (!this.chain.cfg.execute || !this.ctx.has(round)) return;
    const jobs = await lease(this.db, this.owner, 4, round);
    await Promise.all(jobs.map((j) => this.execute(j, this.lastClocks)));
  }

  private waker: (() => void) | null = null;
  /** Ends the current `sleep` early (evidence arrived: submit it now). */
  wake() {
    this.waker?.();
  }
  /** Loop sleep that `wake` can cut short. */
  sleep(ms: number, stop: Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.waker = done;
      void stop.then(done);
    }).finally(() => (this.waker = null));
  }

  /**
   * Loop delay: fast (KEEPER_FAST_TICK_MS) from just before a snapshot
   * boundary until its evidence is on chain, so the opening lands within
   * ~1-2 s of t0 instead of waiting for the next regular tick.
   */
  nextDelayMs(regularMs: number, fastMs = Number(process.env.KEEPER_FAST_TICK_MS ?? 200)): number {
    const now = Date.now();
    for (const list of this.boundaries.values())
      for (const b of list) if (now >= b - 1_500 && now <= b + 30_000) return Math.min(regularMs, fastMs);
    return regularMs;
  }

  /** Rebuild the tracked set from chain: rounds that still need anything. */
  async rescan() {
    const all = await this.chain.allRounds();
    const vaults = await this.chain.conn.getMultipleAccountsInfo(all.map((r) => this.chain.vaultPda(r.pubkey)));
    // Terminal rounds without a vault stay tracked only while shot records
    // remain (rent to reclaim). One batched read covers all of them.
    const candidates: { key: string; shots: PublicKey[] }[] = [];
    for (const [i, r] of all.entries()) {
      const terminal = "finalized" in r.round.status || "cancelled" in r.round.status;
      if (!terminal || vaults[i]) this.tracked.add(r.pubkey.toBase58());
      else {
        const wallets = (r.round.roster as PublicKey[]).slice(0, r.round.entryCount);
        candidates.push({ key: r.pubkey.toBase58(), shots: wallets.map((w) => this.chain.shotPda(r.pubkey, w)) });
      }
    }
    const keys = candidates.flatMap((c) => c.shots);
    const exists = new Set<string>();
    for (let i = 0; i < keys.length; i += 100) {
      const infos = await this.chain.conn.getMultipleAccountsInfo(keys.slice(i, i + 100));
      infos.forEach((x, j) => x && exists.add(keys[i + j]!.toBase58()));
    }
    const done: string[] = [];
    for (const c of candidates) {
      if (c.shots.some((s) => exists.has(s.toBase58()))) this.tracked.add(c.key);
      else if (!this.tracked.has(c.key)) done.push(c.key);
    }
    // Nothing left to do for these rounds.
    await finishRounds(this.db, done);
    log({ step: "rescan", rounds: all.length, tracked: [...this.tracked] });
  }

  async tick() {
    const [baseNow, baseProcessed, perNow, config, paused] = await Promise.all([
      this.chain.baseTime(),
      this.chain.baseClockProcessed(),
      this.per.clock(),
      this.chain.fetchConfig(),
      isPaused(this.db),
    ]);
    const clocks: Clocks = { base: baseNow, per: perNow, wall: Date.now() / 1000, ...(baseProcessed !== null ? { baseProcessed } : {}) };
    if (perNow === null) perClockSkew.reset();
    else perClockSkew.set(perNow - baseNow);
    this.lastClocks = clocks;
    const active = config.activeRound.equals(PK.default) ? null : (config.activeRound as PublicKey).toBase58();
    if (active) this.tracked.add(active);

    await syncJobs(this.db, GLOBAL, config.paused ? [] : planGlobal(active, paused, this.chain.cfg.autoCreate));

    for (const key of [...this.tracked]) {
      try {
        await this.planOne(new PK(key), clocks);
      } catch (e) {
        log({ step: "plan_error", round: key, error: String((e as Error).message ?? e).slice(0, 200) });
      }
    }

    // Observe-only (KEEPER_EXECUTE=false): track, plan and index, send nothing.
    if (!this.chain.cfg.execute) return;
    const jobs = await lease(this.db, this.owner, 16);
    await Promise.all(jobs.map((j) => this.execute(j, clocks)));
  }

  private async planOne(roundKey: PublicKey, clocks: Clocks) {
    const read = await this.chain.readRound(roundKey);
    const key = roundKey.toBase58();
    if (!read) {
      this.tracked.delete(key);
      return;
    }
    const phase = Object.keys(read.round.status)[0];
    let perms: (boolean | null)[] = [];
    if ((phase === "scheduled" || phase === "settling") && (clocks.per === null || clocks.per < Number(read.round.tLock))) {
      const shots = read.wallets.map((w) => this.chain.shotPda(roundKey, w));
      const delegated = read.shots.map((s) => !!s?.owner.equals(this.chain.cfg.delegationProgram));
      const got = await this.per.permissions(shots.filter((_, i) => delegated[i]));
      let j = 0;
      perms = delegated.map((d) => (d ? (got[j++] ?? null) : null));
    }
    const view = this.chain.toView(roundKey, read, perms);
    this.watchBoundaries(key, read.round, view);
    const actions = planRound(view, clocks, { autoClaim: this.chain.cfg.autoClaim });
    this.ctx.set(key, { ctx: { round: roundKey, data: read.round, wallets: read.wallets }, view });
    await syncJobs(this.db, key, actions);
    const terminal = phase === "finalized" || phase === "cancelled";
    if (terminal) {
      this.boundaries.delete(key);
      this.prefetch.forget(key);
    }
    if (terminal && !view.vaultExists && !view.seats.some((s) => s.shot !== "missing")) {
      this.tracked.delete(key);
      await finishRounds(this.db, [key]);
      log({ step: "round_done", round: key, phase });
    }
  }

  private async layerOf(sig: string): Promise<{ layer: "base" | "er"; ageMs: number } | null> {
    const r = await this.db.query(
      "select layer, extract(epoch from now() - created_at) * 1000 as age from tx_attempts where signature = $1",
      [sig],
    );
    return r.rows[0] ? { layer: r.rows[0].layer, ageMs: Number(r.rows[0].age) } : null;
  }

  async execute(job: Job, clocks: Clocks) {
    const a = job.payload;
    try {
      // Never resend blindly: an earlier signature is resolved first.
      if (job.tx_sig) {
        const meta = await this.layerOf(job.tx_sig);
        const sender = meta?.layer === "er" ? this.er : this.base;
        const st = await sender.status(job.tx_sig);
        if (st === "pending" || (st === "confirmed" && (meta?.ageMs ?? 0) < CONFIRMED_GRACE_MS)) {
          // Still pending after a couple of seconds: the packet may have been
          // dropped. Re-broadcast the same signed bytes (lands at most once).
          if (st === "pending" && (meta?.ageMs ?? 0) > REBROADCAST_AFTER_MS && (await sender.rebroadcast(job.tx_sig)))
            rebroadcasts.inc({ action: a.kind, layer: meta?.layer ?? "base" });
          await release(this.db, job, this.owner, { state: "sent", delayMs: 1000 });
          return;
        }
        log({ step: "resend_allowed", round: job.round_pubkey, action: a.kind, seat: a.seat, previous: job.tx_sig, status: st });
      }

      const entry = this.ctx.get(job.round_pubkey);
      if (job.round_pubkey !== GLOBAL && !entry) {
        await release(this.db, job, this.owner, { state: "pending", delayMs: 1000 });
        return;
      }
      let built;
      if (a.kind === "submit_open" || a.kind === "submit_close") {
        built = await this.snapshot(entry!.ctx, a.kind === "submit_open" ? "open" : "close", entry!.view);
      } else {
        built = await build(this.chain, a, entry?.ctx ?? null);
      }
      const sender = built.layer === "er" ? this.er : this.base;
      const snapshotAction = a.kind === "submit_open" || a.kind === "submit_close";
      const sig = await sender.send({
        jobId: job.id,
        round: job.round_pubkey,
        action: a.kind,
        ixs: built.ixs,
        payer: built.payer,
        // Simulate against the newest bank: the confirmed one's Clock trails
        // and would refuse on-time evidence as SnapshotTooEarly. The program's
        // own `clock >= boundary` check still decides on chain.
        ...(snapshotAction ? { preflightCommitment: "processed" as const } : {}),
      });
      txSent.inc({ action: a.kind, layer: built.layer });
      log({ step: "sent", round: job.round_pubkey, action: a.kind, seat: a.seat, seats: a.seats, layer: built.layer, sig });
      await release(this.db, job, this.owner, { state: "sent", delayMs: 1500, error: null });
    } catch (e) {
      if (e instanceof PythAuthError) {
        await alert(this.db, "pyth_auth", "critical", e.message);
        await setPause(this.db, `pyth_auth: ${e.message}`);
      }
      const code = e instanceof SendError ? e.code : String((e as Error).message ?? e).slice(0, 200);
      actionFailures.inc({ action: a.kind });
      log({ step: "action_failed", round: job.round_pubkey, action: a.kind, seat: a.seat, attempts: job.attempts, error: code });
      if (job.attempts >= 12 && code !== "SnapshotTooEarly")
        await alert(this.db, `stuck_${a.kind}`, "warning", `${a.kind} failing: ${code}`, job.round_pubkey);
      // Evidence a moment early for the base Clock: retry shortly, not with backoff.
      const delayMs = code === "SnapshotTooEarly" ? 250 : backoff(job.attempts);
      await release(this.db, job, this.owner, { state: "pending", delayMs, error: code });
    }
    void clocks;
  }

  private async rulesOf(r: any) {
    let rules = this.rules.get(r.rulesVersion);
    if (!rules) {
      rules = (await (this.chain.program.account as any).rules.fetch(r.rules)).rules;
      this.rules.set(r.rulesVersion, rules);
    }
    return rules;
  }

  private async feedsOf(r: any): Promise<number[]> {
    const rules = await this.rulesOf(r);
    const feed = (id: number) => rules.assets.find((x: any) => x.assetId === id).lazerFeedId as number;
    return [feed(r.assetX), feed(r.assetY)];
  }

  /** Records the round's pending snapshot boundaries and prefetches due evidence. */
  private watchBoundaries(key: string, r: any, view: RoundView) {
    const pending: number[] = [];
    // Evidence is only useful for a ready, scheduled round (else it cancels).
    if (view.phase === "scheduled" && view.ready && view.pairSelected) {
      if (!view.openSnapshot) pending.push(view.t0 * 1000);
      if (!view.closeSnapshot) pending.push(view.tEnd * 1000);
    }
    if (!pending.length) {
      this.boundaries.delete(key);
      return;
    }
    this.boundaries.set(key, pending);
    if (!this.chain.cfg.execute) return;
    void this.feedsOf(r)
      .then((feeds) => {
        const deadline = view.settleDeadline * 1000;
        if (!view.openSnapshot) this.prefetch.schedule(key, "open", BigInt(view.t0) * 1_000_000n, feeds, deadline);
        if (!view.closeSnapshot) this.prefetch.schedule(key, "close", BigInt(view.tEnd) * 1_000_000n, feeds, deadline);
      })
      .catch(() => {});
  }

  /** Polls the processed Clock until >= `boundary` (or `maxMs`); returns wall ms after the boundary when reached, else null. */
  private async untilBaseClock(boundary: number, maxMs: number): Promise<number | null> {
    const end = Date.now() + maxMs;
    for (;;) {
      const c = await this.chain.baseClockProcessed();
      if (c !== null && c >= boundary) return Date.now() - boundary * 1000;
      if (Date.now() > end) return null; // send anyway: the program decides, the job retries
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private async snapshot(ctx: RoundCtx, kind: "open" | "close", view: RoundView) {
    const r = ctx.data;
    const feeds = await this.feedsOf(r);
    const boundary = kind === "open" ? view.t0 : view.tEnd;
    const tsUs = BigInt(boundary) * 1_000_000n;
    const key = ctx.round.toBase58();
    const pre = this.prefetch.take(key, kind, tsUs);
    const signed = await (pre ?? fetchSigned(this.chain, tsUs, feeds, view.settleDeadline * 1000)).catch((e) => {
      this.prefetch.forget(key); // the next attempt fetches afresh
      throw e;
    });
    await resolveAlert(this.db, "pyth_auth");
    // The program refuses evidence until the base Clock reaches the boundary
    // (it trails wall time ~1-2 s on devnet). Wait for it here instead of
    // failing and re-planning: the send then goes out on the first slot that
    // can accept it.
    const clockMs = await this.untilBaseClock(boundary, 10_000);
    const uri = archive(this.chain, ctx.round, kind, signed, tsUs, feeds);
    const timing = this.prefetch.timingOf(key, kind, tsUs);
    log({
      step: "evidence_fetched", round: key, kind, payloadHash: signed.payloadHash, uri,
      // ms after the boundary: prefetch start, payload ready, and now (about to send)
      after_boundary_ms: {
        fetch_started: timing?.startedMs ?? null,
        fetched: timing?.doneMs ?? null,
        base_clock_reached: clockMs,
        sending: Date.now() - boundary * 1000,
      },
    });
    return { layer: "base" as const, ixs: await snapshotIxs(this.chain, ctx.round, r.rules, kind, signed.message), payer: this.chain.cfg.keeper };
  }
}

export type { Connection };

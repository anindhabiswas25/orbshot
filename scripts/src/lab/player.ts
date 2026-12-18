// Orb lab player client (ORB-LAB-001 §C). Plays through the ordinary service
// path: SIWS login, free queue (or replay), offer from /v2/queue/me, quote
// with a fresh session signer, unsigned join template from /v2/tx/join, ONE
// wallet signature (the join) sent to devnet, then private edits on the PER
// signed only by the session key (no wallet prompt per edit).
//
// Privacy: selections live only in memory. Traces record revisions, timings
// and verdicts, never cells, until the round reveals them publicly.
import { Keypair, SYSVAR_CLOCK_PUBKEY, Transaction, type Connection, type PublicKey } from "@solana/web3.js";
import { CoreIx, CorePdas, canonicalSelection, decodeShot } from "@orbshot/sdk/v2";
import { MarketStreamClient, type TickEvent } from "@orbshot/sdk/v2/market-client";
import { Api, ApiError, conn, now, PROGRAM, sendPer, sleep, teeConn, TxError } from "./common.ts";

export interface EditRec {
  rev: number;
  rel_t0_ms: number;
  ack_ms: number | null;
  send_ms: number | null;
  ok: boolean;
  err: string | null;
  sig: string | null;
}
export interface PlayResult {
  name: string;
  wallet: string;
  round_id: string;
  seat: number;
  plan: string;
  timings: Record<string, number | null>;
  prompts: { wallet_tx_signatures: number; auth_signatures: number; per_auth_signatures: number };
  join_sig: string | null;
  edits: EditRec[];
  readback_ms: number[];
  lock_probe: { at_per_unix: number | null; t_lock: number; rejected: string | null; accepted: boolean } | null;
  privacy: { reader: string; target: string; visible: boolean; rel_t0_ms?: number }[];
  final_market: number[] | null;
  errors: string[];
}

const ix = new CoreIx(PROGRAM);
const pdas = new CorePdas(PROGRAM);

export class Player {
  readonly api = new Api();
  /** Extra cells bought with the next entry (0 = market only; 1..3 mine ORE with the extras). */
  extras = 0;
  readonly ticks = new Map<string, Map<string, { epoch: string; tick: TickEvent["tick"]; receivedMs: number }>>();
  market: MarketStreamClient | null = null;
  reconnects = 0;
  private hb: ReturnType<typeof setInterval> | null = null;
  private walletTee: Connection | null = null;
  authSignatures = 0;
  apiErrors: string[] = [];
  diag = false;
  perAuthSignatures = 0;

  constructor(readonly name: string, readonly wallet: Keypair) {}
  get pk(): PublicKey {
    return this.wallet.publicKey;
  }

  async login() {
    await this.api.login(this.wallet);
    this.authSignatures++;
  }

  watchMarket() {
    this.market = new MarketStreamClient({
      api: this.api.base,
      onTick: (e) => {
        const r = e.tick.round_id;
        if (!this.ticks.has(r)) this.ticks.set(r, new Map());
        this.ticks.get(r)!.set(e.tick.sequence, { epoch: e.tick.epoch, tick: e.tick, receivedMs: e.receivedMs });
      },
      onStatus: (s) => (this.reconnects = s.reconnects),
    });
    this.market.start();
  }

  async queue(replay: boolean) {
    const path = replay ? "/v2/arena/replay" : "/v2/queue";
    try {
      await this.api.call("POST", path, { extras: this.extras }, `${this.name}:${path}:${Date.now()}`);
    } catch (e) {
      // Replay is only for the previous round's participants once it is final; fall back to the free queue.
      if (!replay || !(e instanceof ApiError)) throw e;
      await this.api.call("POST", "/v2/queue", { extras: this.extras }, `${this.name}:queue:${Date.now()}`);
    }
    if (!this.hb) this.hb = setInterval(() => this.api.call("POST", "/v2/queue/heartbeat", {}).catch(() => {}), 20_000);
  }

  async leave() {
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    await this.api.call("DELETE", "/v2/queue/me", undefined, `${this.name}:leave:${Date.now()}`).catch(() => {});
  }

  async ticket() {
    return this.api.call("GET", "/v2/queue/me").catch((e) => {
      if (e instanceof ApiError && e.code === "NOT_FOUND") return null;
      this.apiErrors.push(String(e.message).slice(0, 120));
      return Promise.reject(e);
    });
  }

  /** Waits for a usable offer (state 'offered'); null on timeout. */
  async waitOffer(timeoutMs: number, minRound = 0n) {
    const t = now();
    while (now() - t < timeoutMs) {
      const tk = await this.ticket().catch(() => null);
      if (tk?.offer && tk.offer.state === "offered" && BigInt(tk.offer.round_id) >= minRound) return { ...tk.offer, seen_ms: now() };
      await sleep(400);
    }
    return null;
  }

  /** Quote with a fresh session signer, sign the join once, send it. */
  async join(offer: { offer_id: string; round_id: string; seat: number }, rulesHash: string) {
    const session = Keypair.generate();
    const t0 = now();
    const q = await this.api.call("POST", `/v2/rounds/${offer.round_id}/quote`, { offer_id: offer.offer_id, extras: this.extras, rules_hash: rulesHash, session_signer: session.publicKey.toBase58() }, `${this.name}:q:${offer.offer_id}`);
    const tQuote = now();
    const tpl = await this.api.call("POST", "/v2/tx/join", { quote_hash: q.quote.quote_hash, offer_id: offer.offer_id, rules_hash: rulesHash }, `${this.name}:j:${q.quote.quote_hash}`);
    if (tpl.decoded.instruction !== "join_round" || tpl.decoded.program !== PROGRAM.toBase58() || tpl.decoded.extras !== this.extras) throw new Error("join template does not match the requested entry");
    const tx = Transaction.from(Buffer.from(tpl.transaction, "base64"));
    if (tx.instructions.some((i) => !i.programId.equals(PROGRAM) && i.programId.toBase58() !== "Ed25519SigVerify111111111111111111111111111")) throw new Error("unexpected program in join template");
    tx.partialSign(this.wallet); // the one wallet approval for this entry
    const tSigned = now();
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
    const r = await conn.confirmTransaction({ signature: sig, blockhash: tpl.blockhash, lastValidBlockHeight: tpl.last_valid_block_height }, "confirmed");
    if (r.value.err) throw new TxError(JSON.stringify(r.value.err), sig, `join failed ${sig}`);
    const tConf = now();
    const sessionTee = await teeConn(session); // PER token signed by the session key, before t0
    await this.ownerTee(); // owner read token (authentication, cached across rounds)
    return { session, sessionTee, sig, quote_ms: tQuote - t0, template_ms: tSigned - tQuote, confirm_ms: tConf - tSigned, per_token_ms: now() - tConf, max_debit: q.quote.max_wallet_debit_lamports };
  }

  async round(id: string) {
    return this.api.call("GET", `/v2/rounds/${id}`);
  }

  async ownerTee() {
    if (!this.walletTee) {
      this.walletTee = await teeConn(this.wallet);
      this.perAuthSignatures++;
    }
    return this.walletTee;
  }

  /**
   * Plays a scheduled round: edits on [t0, t_lock) every `intervalMs`, drawing
   * from `cells` (null = no-shot), then optionally probes the t12 lock.
   */
  async play(o: {
    roundId: string; seat: number; session: Keypair; sessionTee: Connection; cells: number[][] | null; intervalMs: number; lockProbe: boolean;
    readbackEvery: number; deadlineMs?: number; dropMarketAtMs?: number; finalCells?: number[]; privacyReaders?: { label: string; key: Keypair | null }[];
  }): Promise<Omit<PlayResult, "name" | "wallet" | "round_id" | "seat" | "plan" | "join_sig" | "final_market" | "prompts"> & { t0: number; t_lock: number }> {
    const errors: string[] = [];
    const edits: EditRec[] = [];
    const readback: number[] = [];
    const privacy: PlayResult["privacy"] = [];
    const timings: Record<string, number | null> = {};
    let r: any;
    const waitStart = now();
    const bail = (why: string) => ({ timings: { ...timings, scheduled_wait_ms: now() - waitStart }, edits, readback_ms: readback, lock_probe: null, privacy, errors: [why], t0: 0, t_lock: 0 });
    for (;;) {
      r = await this.round(o.roundId).catch(() => null);
      if (r && (r.status === "CANCELLED" || r.status === "FINALIZED")) return bail(`round ${r.status} before start`);
      if (r && r.t0 && Number(r.t0) > 0 && (r.status === "SCHEDULED" || r.status === "SETTLING")) break;
      if (now() - waitStart > (o.deadlineMs ?? 150_000)) return bail("never scheduled");
      await sleep(200);
    }
    const t0 = Number(r.t0), tLock = Number(r.t_lock);
    timings.scheduled_seen_wall_ms = now();
    timings.scheduled_seen_rel_t0_ms = now() - t0 * 1000;
    const shot = pdas.shot(pdas.round(BigInt(o.roundId)), this.pk);
    const sess = o.sessionTee; // session key's own PER token (fetched at join): no wallet prompt
    const t0Ms = t0 * 1000;
    let rev = 0;
    const edit = async (cells: number[]) => {
      const rec: EditRec = { rev: rev + 1, rel_t0_ms: now() - t0Ms, ack_ms: null, send_ms: null, ok: false, err: null, sig: null };
      try {
        const w = await sendPer(sess, [ix.replaceSelection({ signer: o.session.publicKey, roundId: BigInt(o.roundId), owner: this.pk, revision: rev + 1, selection: canonicalSelection(cells.slice(0, 2), cells.slice(2)) })], [o.session]);
        Object.assign(rec, { ok: true, ack_ms: w.ms, send_ms: w.sendMs, sig: w.sig });
        rev++;
      } catch (e) {
        rec.err = e instanceof TxError ? e.code : (e as Error).message.slice(0, 120);
        rec.sig = e instanceof TxError ? e.sig : null;
        if (rec.err === "InvalidDelegation" && !this.diag) {
          this.diag = true;
          const { permissionPda } = await import("@orbshot/sdk/v2");
          const { harnessKey } = await import("./common.ts");
          const pp = permissionPda(shot);
          const look = async (label: string, c: Connection) => {
            const a = await c.getAccountInfo(pp, "confirmed").catch((e) => ({ err: String(e).slice(0, 80) }) as any);
            const sh = await c.getAccountInfo(shot, "confirmed").catch(() => null);
            return `${label}: perm=${a ? (a.err ?? `${a.owner.toBase58()} len=${a.data.length} hdr=${Buffer.from(a.data.subarray(0, 40)).toString("hex")}`) : "null"} shotOwner=${sh?.owner.toBase58() ?? "null"}`;
          };
          errors.push(await look("session", sess));
          errors.push(await look("keeper", await teeConn(harnessKey("keeper"))));
          errors.push(await look("base", conn));
          errors.push(`shot=${shot.toBase58()} perm=${pp.toBase58()}`);
        }
        if (rec.err === "StaleRevision" || rec.err === "InvalidRevision") {
          const s = await sess.getAccountInfo(shot, "confirmed").catch(() => null);
          if (s) rev = decodeShot(s.data).revision;
        }
      }
      edits.push(rec);
      return rec;
    };
    if (o.cells) {
      // Wait for wall-clock t0, then retry WrongPhase briefly (PER clock granularity is 1 s).
      while (now() < t0Ms) await sleep(5);
      let i = 0;
      let privacyP: Promise<void> | null = null;
      timings.loop_start_rel_t0_ms = now() - t0Ms;
      const endMs = tLock * 1000 - 250;
      while (now() < endMs) {
        if (o.dropMarketAtMs !== undefined && this.market && now() - t0Ms >= o.dropMarketAtMs) {
          this.market.drop();
          o.dropMarketAtMs = undefined;
        }
        const next = now() + o.intervalMs;
        if (o.finalCells && now() >= endMs - 1500) {
          // One deterministic last revision (tie scenario: both players end on the same cells).
          const fin = await edit(o.finalCells);
          if (!fin.ok) errors.push(`final selection rejected: ${fin.err}`);
          break;
        }
        const rec = await edit(o.cells[i % o.cells.length]!);
        if (rec.err === "WrongPhase" && now() - t0Ms < 2500) {
          edits.pop(); // pre-start retry on the 1 s PER clock, not an accepted/failed edit
          await sleep(60);
          continue;
        }
        if (rec.ok && rev === 1) timings.first_accept_rel_t0_ms = now() - t0Ms;
        if (rec.ok && rev === 2 && o.privacyReaders?.length) {
          // Inside [t0, t_lock): who besides the owner can read this delegated record on the PER?
          privacyP = Promise.all(o.privacyReaders.map(async (rd) => {
            const c = rd.key === o.session ? sess : rd.key === this.wallet ? await this.ownerTee() : await teeConn(rd.key);
            const a = await c.getAccountInfo(shot, "confirmed").catch(() => null);
            privacy.push({ reader: rd.label, target: this.name, visible: !!a, rel_t0_ms: Math.round(now() - t0Ms) } as PlayResult["privacy"][number]);
          })).then(() => undefined);
        }
        if (rec.ok && o.readbackEvery > 0 && rev % o.readbackEvery === 1) {
          const rb0 = now();
          // Owner read-back: only the wallet is a member of the record's PER
          // permission (the session key may write, not read).
          const own = await this.ownerTee();
          for (;;) {
            const s = await own.getAccountInfo(shot, "confirmed").catch(() => null);
            if (s && decodeShot(s.data).revision >= rev) break;
            if (now() - rb0 > 3000) {
              errors.push(`readback timeout rev ${rev}`);
              break;
            }
            await sleep(20);
          }
          readback.push(now() - rb0);
        }
        i++;
        const wait = next - now();
        if (wait > 0) await sleep(wait);
      }
      timings.loop_end_rel_t0_ms = now() - t0Ms;
      if (privacyP) await privacyP;
    }
    let lock: PlayResult["lock_probe"] = null;
    if (o.lockProbe && o.cells) {
      // Wait until the PER's Clock sysvar (what the program checks) reads
      // t_lock, then try one more edit. getBlockTime is not used: on the local
      // emulator it does not track the Clock sysvar.
      let at: number | null = null;
      for (let k = 0; k < 200; k++) {
        const ck = await sess.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed").catch(() => null);
        at = ck ? Number(ck.data.readBigInt64LE(32)) : null;
        if (at !== null && at >= tLock) break;
        await sleep(50);
      }
      const rec = await edit(o.cells[0]!);
      lock = { at_per_unix: at, t_lock: tLock, rejected: rec.ok ? null : rec.err, accepted: rec.ok };
      edits.pop(); // the lock probe is reported separately
    }
    if (o.cells && !edits.some((e) => e.ok)) errors.push(`no accepted edit (loop_start_rel_t0_ms=${timings.loop_start_rel_t0_ms})`);
    return { timings: { ...timings, scheduled_wait_ms: now() - waitStart }, edits, readback_ms: readback, lock_probe: lock, privacy, errors, t0, t_lock: tLock };
  }

  /** Can `reader` (with its own PER token, or anonymous) see this player's shot on the PER? */
  async visibleTo(reader: Keypair | null, roundId: string) {
    const c = await teeConn(reader);
    const a = await c.getAccountInfo(pdas.shot(pdas.round(BigInt(roundId)), this.pk), "confirmed").catch(() => null);
    return !!a;
  }

  async waitFinal(roundId: string, timeoutMs = 240_000) {
    const t = now();
    for (;;) {
      const r = await this.round(roundId).catch(() => null);
      if (r && (r.status === "FINALIZED" || r.status === "CANCELLED")) return r;
      if (now() - t > timeoutMs) return r;
      await sleep(1000);
    }
  }

  stop() {
    if (this.hb) clearInterval(this.hb);
    this.market?.stop();
  }
}

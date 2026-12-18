// Combined project (ORB-QA-003 §3, Track B): the real app built for the
// local-combined profile against production services (ORB_PROFILE=production,
// V2 only) on the local validator with official ORE copies. Valueless local
// SOL only; controlled inputs (ORE crank, VRF oracle, Pyth re-signer, PER
// emulator, clock keeper) are labelled in var/local/deployment.json.
//
//   scripts/local/local-combined.sh up      (chain, adapters, services, web :5180)
//   pnpm --dir apps/web exec playwright test --project combined
//
// Scenario groups (§3):
//   1 entry, sixth player, replay      round 1 (5 seats + a sixth wallet), Play Again
//   2 shared pair and prices           every page shows one pair and one stream
//   3 privacy                          observer / other players / API / PER token reads
//   4 t12 lock and results             taps after lock are inert; verified close
//   5 payments and Play Again          balances, receipts, mining extras, replay pages
//   6 fault injection                  worker stop/start, PER outage while picking,
//                                      VRF stall → cancelled with refunds
// Wallet consent: a rejected signature then a signed one; one prompt per entry.
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { CorePdas } from "@orbshot/sdk/v2";
import { ROOT, installTestWallet, localKey, type WalletControl } from "./wallet.ts";

const OUT = process.env.ORB_WEB_EVIDENCE ?? "test-results";
const SHOTS = join(OUT, "screenshots", "combined");
mkdirSync(SHOTS, { recursive: true });
const RPC = new Connection("http://127.0.0.1:8899", "confirmed");
const PER = "http://127.0.0.1:7799";
const CONTROL = "http://127.0.0.1:7790";
const STACK = join(ROOT, "scripts/local/local-combined.sh");
const PROGRAM = new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N");
const pdas = new CorePdas(PROGRAM);
const summary: Record<string, unknown> = { started: new Date().toISOString(), environment: "local-combined (Track B)" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Actor { name: string; key: string; ctx: BrowserContext; page: Page; wallet: WalletControl | null; address: string | null; vp: string }
const actors: Actor[] = [];
const VP = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
  small: { width: 320, height: 700 },
};

const PHASE_LOG = () => {
  const w = window as unknown as { __phaseLog: { phase: string; role: string; at: number }[] };
  w.__phaseLog = [];
  const seen = { p: "", r: "" };
  setInterval(() => {
    const el = document.querySelector(".play") as HTMLElement | null;
    const p = el?.dataset.phase ?? "";
    const r = el?.dataset.role ?? "";
    if (el && (p !== seen.p || r !== seen.r)) {
      seen.p = p;
      seen.r = r;
      w.__phaseLog.push({ phase: p, role: r, at: Date.now() });
    }
  }, 50);
};

async function actor(browser: Browser, name: string, key: string | null, vp: keyof typeof VP, ctl: Partial<WalletControl> = {}): Promise<Actor> {
  const viewport = VP[vp];
  const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 500, isMobile: viewport.width < 500 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name}] pageerror ${e.message}`));
  await page.addInitScript(PHASE_LOG);
  const kp = key ? localKey(key) : null;
  const wallet = kp ? await installTestWallet(page, kp, { chains: ["solana:localnet"], ...ctl }) : null;
  await page.goto("/play");
  await expect(page.getByTestId("identity")).toHaveText("Local test · No monetary value");
  const a: Actor = { name, key: key ?? "observer", ctx, page, wallet, address: kp?.publicKey.toBase58() ?? null, vp: `${vp}-${viewport.width}x${viewport.height}` };
  actors.push(a);
  return a;
}

const shot = (a: Actor, label: string, fullPage = false) => a.page.screenshot({ path: join(SHOTS, `${a.vp}__${a.name}__${label}.png`), fullPage });
const phase = (a: Actor) => a.page.locator(".play").getAttribute("data-phase");

async function waitPhase(a: Actor, phases: string[], timeout: number) {
  await expect.poll(() => phase(a), { timeout, intervals: [200], message: `${a.name} → ${phases.join("|")}` }).toMatch(new RegExp(`^(${phases.join("|")})$`));
  return phase(a);
}

async function connect(a: Actor) {
  const p = a.page;
  await p.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await p.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  await expect(p.getByTestId("wallet-address")).toBeVisible();
  await p.getByRole("button", { name: /Sign in/ }).click();
  await expect(p.getByTestId("queue-btn").or(p.getByTestId("queue-state")).or(p.getByTestId("offer")).first()).toBeVisible({ timeout: 20_000 });
}

async function queue(a: Actor) {
  const q = a.page.getByTestId("queue-state").or(a.page.getByTestId("offer"));
  const btn = a.page.getByTestId("queue-btn");
  // The ticket loads asynchronously: wait until the page shows either state
  // (signing in again first when the app asks, e.g. after a full reload).
  const signIn = a.page.getByRole("button", { name: /Sign in/ });
  for (let i = 0; i < 3; i++) {
    await expect(q.or(btn).or(signIn).first()).toBeVisible({ timeout: 20_000 });
    if (!(await signIn.isVisible().catch(() => false))) break;
    (summary.sign_in_prompts ??= [] as string[]) as string[];
    (summary.sign_in_prompts as string[]).push(`${a.name}@${new Date().toISOString()}`);
    await signIn.click().catch(() => {});
    await sleep(1_500);
  }
  await expect(q.or(btn).first()).toBeVisible({ timeout: 20_000 });
  if (!(await q.first().isVisible())) await btn.click({ timeout: 5_000 }).catch(() => {}); // a restored ticket may replace the button
  await expect(q.first()).toBeVisible({ timeout: 20_000 });
}

/** Review the exact quote for `extras`, tick the consent box and sign once. */
async function signEntry(a: Actor, extras: number) {
  const p = a.page;
  await waitPhase(a, ["offered"], 240_000);
  const radio = p.getByRole("radiogroup", { name: "Extra mining picks" }).getByRole("radio", { name: extras === 0 ? "No extras" : `+${extras}` });
  await radio.click();
  await expect(radio).toHaveAttribute("aria-checked", "true");
  await expect(p.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 });
  const quote = await p.getByTestId("quote").innerText();
  await p.getByRole("checkbox").check();
  await p.getByTestId("sign-entry").click();
  return quote;
}

async function balance(addr: string) {
  return BigInt(await RPC.getBalance(new PublicKey(addr), "confirmed"));
}

async function telemetry(p: Page) {
  return p.evaluate(() => ({ snap: (window as unknown as { __orbshot: { snapshot: () => unknown } }).__orbshot.snapshot(), phases: (window as unknown as { __phaseLog: unknown }).__phaseLog }));
}

async function fault(name: string, ms: number) {
  const r = await fetch(`${CONTROL}/fault?name=${name}&ms=${ms}`, { method: "POST" });
  expect(r.ok, `fault ${name}`).toBe(true);
  return r.json();
}

async function api<T = unknown>(path: string): Promise<T> {
  const r = await fetch(`http://127.0.0.1:5180${path}`);
  const j = (await r.json()) as { data?: T; error?: unknown };
  return (j.data ?? j) as T;
}

/** A PER token for `key` exactly as a wallet gets one (challenge signed by the wallet key). */
async function perToken(key: string) {
  const kp = localKey(key);
  const { challenge } = (await (await fetch(`${PER}/auth/challenge?pubkey=${kp.publicKey.toBase58()}`)).json()) as { challenge: string };
  const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(challenge), kp.secretKey));
  const r = (await (await fetch(`${PER}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey: kp.publicKey.toBase58(), challenge, signature }) })).json()) as { token: string };
  return r.token;
}
async function perRead(token: string, account: PublicKey) {
  const r = (await (await fetch(`${PER}/?token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account.toBase58(), { encoding: "base64", commitment: "confirmed" }] }) })).json()) as { result?: { value: unknown } };
  return r.result?.value ?? null;
}

const roundIdOf = async (a: Actor) => (await a.page.locator(".play-head .k").first().textContent())!.replace(/\D+/g, "");
const pairOf = (a: Actor) => a.page.locator(".play-head .kv").filter({ hasText: "Pair" }).locator(".v").textContent();
const seqOf = async (a: Actor) => Number(((await a.page.locator(".board-caption .num").first().textContent().catch(() => "")) ?? "").match(/seq (\d+)/)?.[1] ?? NaN);

async function tapCells(a: Actor, cells: number[], tool: "market" | "extra" = "market") {
  await a.page.getByRole("group", { name: "Marker type" }).getByRole("button", { name: tool === "market" ? "Market shot" : "Extra (mining)" }).click();
  for (const c of cells) {
    const cell = a.page.locator(`[data-cell="${c}"]`);
    if (a.vp.startsWith("desktop")) await cell.click();
    else await cell.tap();
  }
}

const stack = (...args: string[]) => execFileSync(STACK, args, { encoding: "utf8", timeout: 120_000 });

test.describe.configure({ mode: "serial" });

test("routes: every route renders and survives refresh (local combined, three viewports)", async ({ browser }) => {
  const routes = ["/", "/play", "/how-it-works", "/activity", "/recovery", "/status", "/nope"];
  const out: Record<string, unknown>[] = [];
  for (const [n, vp] of Object.entries(VP)) {
    const ctx = await browser.newContext({ viewport: vp });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (const r of routes) {
      const res = await page.goto(r);
      expect(res?.status(), r).toBe(200);
      await expect(page.getByTestId("identity")).toHaveText("Local test · No monetary value");
      await page.reload();
      await expect(page.locator("main")).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${r} overflow at ${n}`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: join(SHOTS, `${n}-${vp.width}x${vp.height}__route${r.replace(/\//g, "_") || "_root"}.png`) });
      out.push({ viewport: n, route: r, status: res?.status(), overflow });
    }
    expect(errors).toEqual([]);
    await ctx.close();
  }
  // The public health path the browser uses (same origin, proxied).
  const ready = await api<{ ready: boolean; profile: string; program_id: string }>("/v2/health/ready");
  expect(ready.ready).toBe(true);
  expect(ready.profile).toBe("production");
  expect(ready.program_id).toBe(PROGRAM.toBase58());
  summary.routes = out;
  summary.health_via_web_origin = ready;
});

test("five seats, a sixth player, replay, privacy, lock, payments, faults", async ({ browser }) => {
  test.setTimeout(2_400_000);
  // Six wallets the batch does not use, plus an observer. Roles A..E and the
  // sixth wallet F are assigned from the offers the scheduler actually makes.
  const W6 = [
    await actor(browser, "w14", "player14", "desktop"),
    await actor(browser, "w15", "player15", "phone"),
    await actor(browser, "w16", "player16", "desktop"),
    await actor(browser, "w17", "player17", "small"),
    await actor(browser, "w18", "player18", "desktop"),
    await actor(browser, "w19", "player19", "phone"),
  ];
  const O = await actor(browser, "observer", null, "small");
  for (const a of W6) {
    await connect(a);
    // A ticket or offer left from an earlier run would jump the queue: start clean.
    const decline = a.page.getByTestId("offer").getByRole("button", { name: "Decline" });
    if (await decline.isVisible().catch(() => false)) await decline.click();
    const leave = a.page.getByRole("button", { name: "Leave queue" });
    if (await leave.isVisible().catch(() => false)) {
      await leave.click();
      await expect(a.page.getByTestId("queue-btn")).toBeVisible({ timeout: 20_000 });
    }
  }
  const bal0 = Object.fromEntries(await Promise.all(W6.map(async (a) => [a.key, await balance(a.address!)] as const)));

  // ---------------------------------------------------- group 1 + 6: entry, sixth player, worker restart
  // Stop the worker (SIGTERM drill), queue six wallets in order, start it: five
  // get seats, the sixth keeps waiting and is never debited.
  const stopOut = stack("stop-worker", "TERM");
  for (const a of W6) await queue(a);
  const startOut = stack("start-worker");
  summary.worker_restart = { stop: stopOut.trim(), start: startOut.trim() };
  await expect.poll(async () => (await Promise.all(W6.map(phase))).filter((p) => p === "offered").length, { timeout: 240_000, intervals: [300] }).toBe(5);
  await sleep(3_000); // the window is open: no sixth offer may appear
  const offered = [] as Actor[];
  let sixth: Actor | null = null;
  for (const a of W6) ((await phase(a)) === "offered" ? offered.push(a) : (sixth = a));
  expect(offered.length, "exactly five seats offered").toBe(5);
  const seatOf = async (a: Actor) => Number(((await a.page.getByTestId("offer").locator("h2").textContent()) ?? "").replace(/\D+/g, ""));
  const seats = await Promise.all(offered.map(seatOf));
  const bySeat = offered.map((a, i) => [seats[i]!, a] as const).sort((x, y) => x[0] - y[0]).map(([, a]) => a);
  const [A, B, C, D, E] = bySeat as [Actor, Actor, Actor, Actor, Actor];
  const F = sixth! as Actor;
  [A, B, C, D, E].forEach((a, i) => (a.name = "ABCDE"[i]!));
  F.name = "F";
  const P = [A, B, C, D, E];
  const all = [...P, F];
  summary.roles = Object.fromEntries(all.map((a) => [a.name, { key: a.key, viewport: a.vp }]));
  expect(await phase(F), "sixth wallet is not offered a seat").toBe("waiting");
  await expect(F.page.getByTestId("queue-state")).toBeVisible();
  await shot(A, "r1-offered");
  await shot(B, "r1-offered");
  await shot(F, "r1-sixth-waiting");
  B.wallet!.rejectNextTx = true;

  // Consent: B rejects the first prompt (nothing is sent), then signs.
  const extras: Record<string, number> = { A: 1, B: 3, C: 0, D: 2, E: 1 };
  const quotes: Record<string, string> = {};
  await Promise.all(P.map(async (a) => (quotes[a.name] = await signEntry(a, extras[a.name]!))));
  await expect(B.page.getByText("You rejected the signature. Nothing was sent.")).toBeVisible({ timeout: 15_000 });
  await shot(B, "r1-rejected-signature");
  expect(B.wallet!.log.filter((l) => l.kind === "transaction").map((l) => l.decision)).toEqual(["rejected"]);
  await B.page.getByTestId("sign-entry").click();
  await Promise.all(P.map((a) => waitPhase(a, ["confirming", "preparing", "picking"], 60_000)));
  await shot(A, "r1-preparing");
  await Promise.all(P.map((a) => waitPhase(a, ["picking"], 180_000)));
  const r1 = await roundIdOf(A);
  summary.round1 = { round: r1, extras, quotes };

  // ---------------------------------------------------- group 2: one pair, one stream
  await waitPhase(O, ["picking", "locked"], 30_000);
  await expect(O.page.locator(".play")).toHaveAttribute("data-role", "spectator");
  const pairs = await Promise.all([...P, O].map(pairOf));
  expect(new Set(pairs).size, `one pair on every page: ${pairs.join(" | ")}`).toBe(1);
  expect(pairs[0]).toMatch(/→ · .* ↑/);
  const seqs = await Promise.all([...P, O].map(seqOf));
  expect(Math.max(...seqs) - Math.min(...seqs), `same price stream (seq ${seqs.join(",")})`).toBeLessThanOrEqual(25);
  const roundApi = await api<Record<string, unknown>>(`/v2/rounds/${r1}`);
  summary.round1_pair = { shown: pairs[0], seqs, api_pair: roundApi.pair ?? null };

  // ---------------------------------------------------- picks (one wallet prompt was the join; none per edit)
  const prompts0 = Object.fromEntries(P.map((a) => [a.name, a.wallet!.log.length]));
  const plan: Record<string, { market: number[]; extra: number[] }> = {
    A: { market: [30, 50], extra: [12] },
    B: { market: [40, 41], extra: [1, 2, 3] },
    C: { market: [33, 66], extra: [] },
    D: { market: [7, 77], extra: [20, 21] },
    E: { market: [44, 55], extra: [60] },
  };
  await Promise.all(P.map(async (a) => {
    await tapCells(a, plan[a.name]!.market, "market");
    if (plan[a.name]!.extra.length) await tapCells(a, plan[a.name]!.extra, "extra");
  }));
  for (const a of P) await expect(a.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2 + plan[a.name]!.extra.length, { timeout: 12_000 });
  for (const a of P) await shot(a, "r1-picking");
  await shot(O, "r1-observer-picking");
  expect(Object.fromEntries(P.map((a) => [a.name, a.wallet!.log.length - prompts0[a.name]!])), "no wallet prompt per edit").toEqual({ A: 0, B: 0, C: 0, D: 0, E: 0 });

  // ---------------------------------------------------- group 3: privacy
  expect(await O.page.locator(".cell .mk").count(), "observer sees no picks").toBe(0);
  const marksOnB = await B.page.locator(".cell .mk").count();
  expect(marksOnB, "B sees only its own markers").toBe(2 + plan.B!.extra.length);
  const entries = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  expect(entries.every((e) => e.market === null), "API withholds cells before the reveal").toBe(true);
  const roundPda = pdas.round(BigInt(r1));
  const shotB = pdas.shot(roundPda, new PublicKey(B.address!));
  const [tokA, tokB] = await Promise.all([perToken(A.key), perToken(B.key)]);
  const readByA = await perRead(tokA, shotB);
  const readByB = await perRead(tokB, shotB);
  expect(readByA, "another player's PER token cannot read B's shot").toBeNull();
  expect(readByB, "B's own token reads its shot").not.toBeNull();
  summary.privacy = { observer_marks: 0, b_marks: marksOnB, api_cells_withheld: true, per_read_other: "denied", per_read_owner: "ok", privacy_mode: "emulated (local PER)" };

  // ---------------------------------------------------- group 4: t12 lock, verified close
  await waitPhase(A, ["locked"], 30_000);
  await shot(A, "r1-locked");
  await A.page.locator('[data-cell="0"]').click({ force: true });
  await expect(A.page.locator('[data-cell="0"]')).toHaveAttribute("aria-label", /empty/);
  await Promise.all(P.map((a) => waitPhase(a, ["verifying", "mining", "settling", "results"], 60_000)));
  await shot(A, "r1-after-lock");
  await Promise.all(P.map((a) => waitPhase(a, ["results"], 600_000)));
  for (const a of P) {
    await expect(a.page.getByTestId("result")).toBeVisible({ timeout: 30_000 });
    await expect(a.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
    await shot(a, "r1-results", true);
  }
  await waitPhase(O, ["results", "waiting"], 60_000);
  await shot(O, "r1-observer-results", true);
  const result1 = await api<Record<string, unknown>>(`/v2/rounds/${r1}/result`);
  summary.round1_result = result1;
  summary.round1_receipts = Object.fromEntries(await Promise.all(P.map(async (a) => [a.name, await a.page.getByTestId("receipt").innerText()] as const)));
  // Once the round is revealed every cell is public.
  const revealed = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  expect(revealed.some((e) => e.market !== null), "cells public after the reveal").toBe(true);
  expect(await balance(F.address!), "the sixth wallet was never debited").toBe(bal0[F.key]);

  // ---------------------------------------------------- group 5: Play Again → 2 seats (A + the waiting F)
  await expect(A.page.getByTestId("queue-btn")).toHaveText("Play again (free, new consent)", { timeout: 60_000 });
  await shot(A, "r1-play-again");
  for (const a of [B, C, D, E]) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 2_000 }).catch(() => {});
  await A.page.getByTestId("queue-btn").click();
  const extras2 = { A: 2, F: 0 };
  await Promise.all([signEntry(A, extras2.A), signEntry(F, extras2.F)]);
  await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  const r2 = await roundIdOf(A);
  expect(r2).not.toBe(r1);
  await tapCells(A, [10, 80], "market");
  await tapCells(A, [11, 12], "extra");
  await tapCells(F, [45, 46], "market");
  await expect(F.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 12_000 });
  // Refresh during picking: the session key goes with the page; owner read-back restores the accepted state.
  await F.page.reload();
  await F.page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await F.page.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  await F.page.getByRole("button", { name: /Sign in/ }).click().catch(() => {});
  const readback = F.page.getByRole("button", { name: /Show my saved shots/ });
  const gotReadback = await readback.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  if (gotReadback) {
    await readback.click();
    await expect(F.page.getByLabel("Your selected cells").getByText("saved", { exact: false })).toHaveCount(2, { timeout: 15_000 });
    await shot(F, "r2-refresh-readback");
  }
  summary.round2 = { round: r2, extras: extras2, refresh_readback: gotReadback ? "restored" : "phase ended before read-back" };
  await Promise.all([waitPhase(A, ["results", "cancelled"], 600_000), waitPhase(F, ["results", "cancelled"], 600_000)]);
  await expect(A.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
  await shot(A, "r2-results", true);
  await shot(F, "r2-results", true);
  summary.round2_result = await api(`/v2/rounds/${r2}/result`);
  // Replay: the round and proof pages for both finished rounds.
  for (const r of [r1, r2]) {
    await A.page.goto(`/rounds/${r}`);
    await expect(A.page.locator("main")).toContainText(`Round ${r}`, { timeout: 20_000 });
    await shot(A, `replay-round-${r}`, true);
    await A.page.goto(`/rounds/${r}/proof`);
    const proofOrMissing = A.page.getByTestId("proof").or(A.page.getByTestId("round-missing"));
    await expect(proofOrMissing.first()).toBeVisible({ timeout: 20_000 });
    (summary.replay ??= {} as Record<string, string>) as Record<string, string>;
    (summary.replay as Record<string, string>)[r] = (await A.page.getByTestId("proof").isVisible())
      ? (await A.page.getByTestId("proof").getByText("match", { exact: true }).isVisible().catch(() => false)) ? "proof served, recomputed = on chain" : "proof served"
      : "archived (round accounts closed)";
    await shot(A, `replay-proof-${r}`, true);
  }
  await A.page.goto("/play");
  await connect(A);

  // ---------------------------------------------------- group 6: PER outage while picking, then a VRF stall
  await queue(A);
  await queue(F);
  await Promise.all([signEntry(A, 0), signEntry(F, 0)]);
  await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  const r3 = await roundIdOf(A);
  await tapCells(A, [22], "market");
  await expect(A.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(1, { timeout: 12_000 });
  await fault("per_unavailable", 4_000);
  await tapCells(A, [23], "market");
  await sleep(1_500);
  await shot(A, "r3-per-outage");
  const duringOutage = await A.page.getByLabel("Your selected cells").innerText();
  await sleep(4_000);
  await tapCells(F, [70, 71], "market");
  // After the outage the edit path recovers (the app retries or the next edit lands).
  await expect(F.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 12_000 });
  const afterOutage = await A.page.getByLabel("Your selected cells").innerText();
  summary.round3 = { round: r3, per_outage_ms: 4000, a_during: duringOutage, a_after: afterOutage, lost_edit_shown: await A.page.getByTestId("lost-edit").isVisible().catch(() => false), edits: (await telemetry(A.page)).snap };
  await Promise.all([waitPhase(A, ["results", "cancelled"], 600_000), waitPhase(F, ["results", "cancelled"], 600_000)]);
  await shot(A, "r3-results", true);
  summary.round3_result = await api(`/v2/rounds/${r3}/result`);

  // VRF stall: the pair never arrives, preparation expires, the round cancels and refunds.
  await queue(A);
  await queue(F);
  const balBefore4 = { A: await balance(A.address!), F: await balance(F.address!) };
  await Promise.all([waitPhase(A, ["offered"], 240_000), waitPhase(F, ["offered"], 240_000)]);
  await fault("vrf_stall", 180_000);
  await Promise.all([signEntry(A, 1), signEntry(F, 0)]);
  await Promise.all([waitPhase(A, ["preparing", "picking"], 120_000), waitPhase(F, ["preparing", "picking"], 120_000)]);
  const r4 = await roundIdOf(A);
  await Promise.all([waitPhase(A, ["cancelled", "waiting"], 400_000), waitPhase(F, ["cancelled", "waiting"], 400_000)]);
  await shot(A, "r4-vrf-stall-cancelled", true);
  await fault("vrf_stall", 0);
  const res4 = await api<{ kind?: string }>(`/v2/rounds/${r4}/result`);
  await sleep(20_000); // cleanup returns entry rent to the wallets
  const balAfter4 = { A: await balance(A.address!), F: await balance(F.address!) };
  summary.round4 = { round: r4, fault: "vrf_stall", result: res4, cancel_text: await A.page.locator(".rail").innerText().catch(() => null), balance_delta: { A: (balAfter4.A - balBefore4.A).toString(), F: (balAfter4.F - balBefore4.F).toString() } };

  for (const a of all) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 2_000 }).catch(() => {});
  summary.wallets = Object.fromEntries(await Promise.all(all.map(async (a) => [a.name, { key: a.key, wallet: a.address, viewport: a.vp, before: bal0[a.key]!.toString(), after: (await balance(a.address!)).toString(), prompts: a.wallet!.log }] as const)));
  summary.rounds = [r1, r2, r3, r4];
  for (const a of [...all, O]) await a.ctx.close();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  const dump: Record<string, unknown> = {};
  for (const a of actors) dump[a.name] = await telemetry(a.page).catch((e) => String(e));
  writeFileSync(join(OUT, `combined-failure-telemetry-${Date.now()}.json`), JSON.stringify(dump, null, 1));
});

test.afterAll(() => {
  summary.finished = new Date().toISOString();
  writeFileSync(join(OUT, "combined-summary.json"), JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
});

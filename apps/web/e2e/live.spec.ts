// Live project: the real app (Vite dev server, same-origin proxy) against
// the local lab services on Solana devnet and the MagicBlock devnet PER.
// Test SOL only; isolated harness keys; the key never enters the page.
//
//   1. routes: deep links and refresh on every route, three viewports
//   2. wrong network: a build pinned to the mainnet preview refuses the devnet API
//   3. two wallets + observer: queue, offer, one signature each, private
//      picks by tap, lock, verified close, results, receipts
//   4. second round: refresh during picking (session lost → owner read-back
//      → wallet-signed edit), a rejected signature then a retry, and a third
//      wallet that never signs (offer expires, no debit)
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { harnessKey, installTestWallet, type WalletControl } from "./wallet.ts";

const OUT = process.env.ORB_WEB_EVIDENCE ?? "test-results";
const SHOTS = join(OUT, "screenshots", "live");
mkdirSync(SHOTS, { recursive: true });
const RPC = new Connection("https://api.devnet.solana.com", "confirmed");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const summary: Record<string, unknown> = { started: new Date().toISOString() };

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

const openActors: Actor[] = [];
interface Actor { name: string; ctx: BrowserContext; page: Page; wallet: WalletControl | null; address: string | null }

async function actor(browser: Browser, name: string, key: string | null, viewport: { width: number; height: number }, ctl: Partial<WalletControl> = {}): Promise<Actor> {
  const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 500, isMobile: viewport.width < 500 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name}] pageerror ${e.message}`));
  await page.addInitScript(PHASE_LOG);
  const kp = key ? harnessKey(key) : null;
  const wallet = kp ? await installTestWallet(page, kp, ctl) : null;
  await page.goto("/play");
  await expect(page.getByTestId("identity")).toHaveText("Devnet · Test SOL · Market only");
  const a = { name, ctx, page, wallet, address: kp?.publicKey.toBase58() ?? null };
  openActors.push(a);
  return a;
}

async function connectAndQueue(a: Actor) {
  const p = a.page;
  await p.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await p.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  await expect(p.getByTestId("wallet-address")).toBeVisible();
  await p.getByRole("button", { name: /Sign in/ }).click();
  // A ticket left over from an earlier session is restored instead of a new one.
  // Give the first ticket poll (every 2.5 s) time to restore it before offering to join.
  const queued = p.getByTestId("queue-state").or(p.getByTestId("offer")).first();
  const restored = await queued.waitFor({ timeout: 6_000 }).then(() => true).catch(() => false);
  if (!restored) await p.getByTestId("queue-btn").click({ timeout: 10_000 });
  await expect(queued).toBeVisible({ timeout: 20_000 });
}

async function waitPhase(p: Page, phases: string[], timeout: number) {
  await expect.poll(async () => p.locator(".play").getAttribute("data-phase"), { timeout, intervals: [200] }).toMatch(new RegExp(`^(${phases.join("|")})$`));
  return p.locator(".play").getAttribute("data-phase");
}

async function signOffer(a: Actor) {
  const p = a.page;
  await expect(p.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 });
  await p.getByRole("checkbox").check();
  await p.getByTestId("sign-entry").click();
}

/**
 * Sign whatever offer the wallet gets until it is seated. A slow devnet quote can
 * leave too little of the 15 s window (OFFER_EXPIRED, nothing debited); the next
 * offer is then signed. Returns the number of offers it took.
 */
async function signUntilSeated(a: Actor, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    await waitPhase(a.page, ["offered"], 240_000);
    const offerId = await a.page.evaluate(() => (window as unknown as { __orbshot: { snapshot: () => { joins: { offer_id: string }[] } } }).__orbshot.snapshot().joins.at(-1)?.offer_id ?? null);
    await signOffer(a).catch(() => {});
    const out = await waitPhase(a.page, ["confirming", "preparing", "picking", "waiting", "offered"], 60_000);
    if (out !== "offered" && out !== "waiting") return i;
    // Still offered: either the same expired offer is winding down or a new one arrived.
    await expect.poll(async () => {
      const ph = await a.page.locator(".play").getAttribute("data-phase");
      const last = await a.page.evaluate(() => (window as unknown as { __orbshot: { snapshot: () => { joins: { offer_id: string }[] } } }).__orbshot.snapshot().joins.at(-1)?.offer_id ?? null);
      return ph !== "offered" || last !== offerId;
    }, { timeout: 60_000 }).toBe(true);
    const ph = await a.page.locator(".play").getAttribute("data-phase");
    if (ph && ["confirming", "preparing", "picking"].includes(ph)) return i;
  }
  throw new Error(`${a.name} not seated after ${attempts} offers`);
}

async function balance(addr: string) {
  const { PublicKey } = await import("@solana/web3.js");
  for (let i = 0; ; i++) {
    try {
      return BigInt(await RPC.getBalance(new PublicKey(addr), "confirmed"));
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1))); // public devnet RPC hiccups
    }
  }
}

async function telemetry(p: Page) {
  return p.evaluate(() => ({ snap: (window as unknown as { __orbshot: { snapshot: () => unknown } }).__orbshot.snapshot(), phases: (window as unknown as { __phaseLog: unknown }).__phaseLog }));
}

test.describe.configure({ mode: "serial" });

test("routes: deep links and refresh on every route (live API)", async ({ browser }) => {
  const routes = ["/", "/play", "/how-it-works", "/activity", "/recovery", "/status", "/rounds/91", "/rounds/91/proof", "/nope"];
  const out: Record<string, unknown>[] = [];
  for (const vp of [{ n: "desktop-1440x900", width: 1440, height: 900 }, { n: "phone-390x844", width: 390, height: 844 }, { n: "phone-320x700", width: 320, height: 700 }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (const r of routes) {
      const res = await page.goto(r);
      expect(res?.status(), r).toBe(200);
      await expect(page.locator("main")).toBeVisible();
      await page.waitForTimeout(1200);
      const h = await page.locator("main h1, main .phase-name").first().textContent();
      await page.reload();
      await expect(page.locator("main h1, main .phase-name").first()).toHaveText(h ?? "", { timeout: 10_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${r} overflow at ${vp.n}`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: join(SHOTS, `${vp.n}__route${r.replace(/\//g, "_") || "_root"}.png`) });
      out.push({ viewport: vp.n, route: r, status: res?.status(), heading: h, overflow });
    }
    expect(errors).toEqual([]);
    await ctx.close();
  }
  summary.routes = out;
});

test("wrong network: a build pinned to the mainnet preview refuses the devnet service", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("http://127.0.0.1:5174/play");
  await expect(page.getByTestId("wrong-network")).toContainText("Wrong network", { timeout: 20_000 });
  await expect(page.getByTestId("wrong-network")).toContainText("not the pinned mainnet-beta genesis");
  await expect(page.getByTestId("identity")).toHaveText("Mainnet · Private beta · Read only");
  await expect(page.locator("header").getByRole("button", { name: "Connect wallet" })).toBeDisabled();
  await page.screenshot({ path: join(SHOTS, "desktop-1440x900__wrong-network.png") });
  summary.wrong_network = "blocked";
  await ctx.close();
});

test("two wallets and an observer play live rounds on devnet", async ({ browser }) => {
  test.setTimeout(1_200_000);
  const A = await actor(browser, "A", "player1", { width: 1440, height: 900 });
  const B = await actor(browser, "B", "player3", { width: 390, height: 844 });
  const O = await actor(browser, "observer", null, { width: 320, height: 700 });
  const before = { A: await balance(A.address!), B: await balance(B.address!) };

  // ------------------------------------------------------------ round 1
  await connectAndQueue(A);
  await connectAndQueue(B);
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__queued.png") });
  await Promise.all([waitPhase(A.page, ["offered"], 180_000), waitPhase(B.page, ["offered"], 180_000)]);
  await expect(A.page.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 }).catch(() => {});
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__offered.png") });
  await B.page.screenshot({ path: join(SHOTS, "phone-390x844__offered.png") });
  const offersTaken = await Promise.all([signUntilSeated(A), signUntilSeated(B)]);
  summary.round1_offers_until_seated = { A: offersTaken[0], B: offersTaken[1] };
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__confirming-or-preparing.png") });
  await Promise.all([waitPhase(A.page, ["picking"], 150_000), waitPhase(B.page, ["picking"], 150_000)]);
  const round1 = await A.page.locator(".play-head .k").first().textContent();
  const roundId = round1!.replace(/\D+/g, "");
  summary.round1 = roundId;

  // Observer: spectating, sees the orb, sees no picks; the public API withholds cells.
  await waitPhase(O.page, ["picking", "locked"], 30_000);
  await expect(O.page.locator(".play")).toHaveAttribute("data-role", "spectator");

  // Players tap two cells each (one wallet approval was the join; no prompt per edit).
  const promptsBefore = { A: A.wallet!.log.length, B: B.wallet!.log.length };
  await A.page.locator('[data-cell="30"]').click();
  await A.page.locator('[data-cell="50"]').click();
  await B.page.locator('[data-cell="40"]').tap();
  await B.page.locator('[data-cell="41"]').tap();
  await expect(A.page.getByLabel("Your selected cells")).toContainText("saved privately", { timeout: 8_000 });
  await expect(A.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 8_000 });
  await expect(B.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 8_000 });
  // Move one shot (select marker, tap destination).
  await A.page.locator('[data-cell="50"]').click();
  await A.page.locator('[data-cell="51"]').click();
  await expect(A.page.locator('[data-cell="51"]')).toHaveAttribute("aria-label", /shot 2, saved/, { timeout: 8_000 });
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__picking.png") });
  await B.page.screenshot({ path: join(SHOTS, "phone-390x844__picking.png") });
  await O.page.screenshot({ path: join(SHOTS, "phone-320x700__observer-picking.png") });
  expect(await O.page.locator(".cell .mk").count(), "observer sees no picks").toBe(0);
  const entriesDuring = await O.page.request.get(`/v2/rounds/${roundId}/entries`).then((r) => r.json());
  expect((entriesDuring.data as { market: unknown }[]).every((e) => e.market === null), "API withholds cells before reveal").toBe(true);
  const promptsDuring = { A: A.wallet!.log.length - promptsBefore.A, B: B.wallet!.log.length - promptsBefore.B };
  expect(promptsDuring, "no wallet prompt per edit").toEqual({ A: 0, B: 0 });

  await waitPhase(A.page, ["locked"], 20_000);
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__locked.png") });
  // A tap during lock does nothing.
  await A.page.locator('[data-cell="0"]').click({ force: true });
  await expect(A.page.locator('[data-cell="0"]')).toHaveAttribute("aria-label", /empty/);
  await waitPhase(A.page, ["verifying", "settling", "results"], 20_000);
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__verifying.png") });
  await Promise.all([waitPhase(A.page, ["results"], 240_000), waitPhase(B.page, ["results"], 240_000)]);
  const shown = await A.page.getByTestId("result").waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
  if (!shown) {
    console.log("RESULT MISSING", JSON.stringify((await telemetry(A.page)).snap).slice(0, 3000));
    console.log("API result now:", await A.page.request.get(`/v2/rounds/${roundId}/result`).then((r) => r.text()).catch((e) => String(e)));
  }
  await expect(A.page.getByTestId("result")).toBeVisible();
  await expect(A.page.getByTestId("receipt")).toContainText(/Market (payout|refund)/, { timeout: 60_000 });
  await expect(A.page.getByTestId("receipt")).toContainText(/paid|finalized/, { timeout: 90_000 });
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__results.png"), fullPage: true });
  await B.page.screenshot({ path: join(SHOTS, "phone-390x844__results.png"), fullPage: true });
  await waitPhase(O.page, ["results", "waiting"], 60_000);
  await O.page.screenshot({ path: join(SHOTS, "phone-320x700__observer-results.png"), fullPage: true });
  summary.round1_result = await A.page.request.get(`/v2/rounds/${roundId}/result`).then((r) => r.json()).then((j) => j.data ?? j.error).catch(() => null);
  summary.round1_result_shown = await A.page.getByTestId("result").innerText();
  summary.round1_receipt_shown = await A.page.getByTestId("receipt").innerText();
  summary.round1_prompts = { A: A.wallet!.log, B: B.wallet!.log };
  summary.round1_telemetry = { A: await telemetry(A.page), B: await telemetry(B.page), O: await telemetry(O.page) };
  // Proof and activity by in-app navigation (the wallet session lives in this page).
  await A.page.getByTestId("result").getByRole("link", { name: "Proof" }).click();
  // The lab worker closes finished rounds while idle (rent sweep); after that the
  // service cannot serve the proof. Record which one we got.
  const proofOrMissing = A.page.getByTestId("proof").or(A.page.getByTestId("round-missing"));
  await expect(proofOrMissing.first()).toBeVisible({ timeout: 20_000 });
  if (await A.page.getByTestId("proof").isVisible()) {
    await expect(A.page.getByTestId("proof").getByText("match", { exact: true })).toBeVisible({ timeout: 20_000 });
    summary.round1_proof = "served; recomputed coordinate = on chain";
  } else summary.round1_proof = "unavailable: round accounts already closed by the idle rent sweep";
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__proof.png"), fullPage: true });
  await A.page.locator("header").getByRole("link", { name: "Activity" }).click();
  await expect(A.page.getByTestId("activity-list")).toContainText(`Round ${roundId}`, { timeout: 20_000 });
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__activity.png") });
  await A.page.locator("header").getByRole("link", { name: "Arena" }).click();

  // ------------------------------------------------------------ round 2
  // B rejects its first signature, then signs; C (third wallet) never answers.
  B.wallet!.rejectNextTx = true;
  const C = await actor(browser, "C", "player0", { width: 1440, height: 900 }, { ignoreTx: true });
  const beforeC = await balance(C.address!);
  await A.page.getByTestId("queue-btn").click();
  await B.page.getByTestId("queue-btn").click();
  await connectAndQueue(C);
  await Promise.all([waitPhase(A.page, ["offered"], 240_000), waitPhase(B.page, ["offered"], 240_000), waitPhase(C.page, ["offered"], 240_000)]);
  await Promise.all([signOffer(A), signOffer(B), (async () => {
    await expect(C.page.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 });
    await C.page.getByRole("checkbox").check();
    await C.page.getByTestId("sign-entry").click(); // the wallet never answers
  })()]);
  await expect(B.page.getByText("You rejected the signature. Nothing was sent.")).toBeVisible({ timeout: 15_000 });
  await B.page.screenshot({ path: join(SHOTS, "phone-390x844__rejected-signature.png") });
  await B.page.getByTestId("sign-entry").click();
  await Promise.all([waitPhase(A.page, ["picking"], 180_000), waitPhase(B.page, ["picking"], 180_000)]);
  const round2 = (await A.page.locator(".play-head .k").first().textContent())!.replace(/\D+/g, "");
  summary.round2 = round2;
  await A.page.locator('[data-cell="20"]').click();
  await A.page.locator('[data-cell="60"]').click();
  await B.page.locator('[data-cell="44"]').tap();
  await expect(A.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 8_000 });
  // Refresh: the session key is gone with the page. The last accepted state is safe.
  await A.page.reload();
  await expect(A.page.locator(".play")).toBeVisible();
  // Reconnect (same wallet), sign in, then owner read-back.
  await A.page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await A.page.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  await A.page.getByRole("button", { name: /Sign in/ }).click().catch(() => {});
  await expect(A.page.getByRole("button", { name: /Show my saved shots/ })).toBeVisible({ timeout: 15_000 });
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__refresh-session-lost.png") });
  await A.page.getByRole("button", { name: /Show my saved shots/ }).click();
  await expect(A.page.getByLabel("Your selected cells")).toContainText("C3", { timeout: 15_000 });
  await expect(A.page.getByLabel("Your selected cells")).toContainText("G7");
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__refresh-readback.png") });
  // Wallet-signed edit (one prompt per edit, explicit).
  const txBefore = A.wallet!.log.filter((l) => l.kind === "transaction").length;
  await A.page.locator('[data-cell="60"]').click();
  await A.page.locator('[data-cell="61"]').click();
  const ownerEdit = await expect(A.page.locator('[data-cell="61"]')).toHaveAttribute("aria-label", /saved/, { timeout: 10_000 }).then(() => "saved").catch(() => "not saved (phase ended)");
  summary.round2_owner_edit = { result: ownerEdit, wallet_tx_prompts: A.wallet!.log.filter((l) => l.kind === "transaction").length - txBefore };
  await Promise.all([waitPhase(A.page, ["results", "cancelled"], 300_000), waitPhase(B.page, ["results", "cancelled"], 300_000)]);
  await expect(C.page.locator(".play")).not.toHaveAttribute("data-phase", "offered", { timeout: 60_000 });
  await C.page.screenshot({ path: join(SHOTS, "desktop-1440x900__offer-expired.png") });
  const afterC = await balance(C.address!);
  summary.round2_expiry = { wallet: C.address, before: beforeC.toString(), after: afterC.toString(), debited: (beforeC - afterC).toString(), prompts: C.wallet!.log };
  expect(afterC, "expired offer debits nothing").toBe(beforeC);
  summary.round2_result = await A.page.request.get(`/v2/rounds/${round2}/result`).then((r) => r.json()).then((j) => j.data ?? j.error).catch(() => null);
  summary.round2_result_shown = await A.page.getByTestId("result").innerText().catch(() => null);
  summary.round2_telemetry = { A: await telemetry(A.page), B: await telemetry(B.page) };
  await A.page.screenshot({ path: join(SHOTS, "desktop-1440x900__round2-results.png"), fullPage: true });
  // Leave the queue so the lab does not keep re-offering these wallets.
  for (const a of [A, B, C]) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 3_000 }).catch(() => {});
  summary.balances = { A: { before: before.A.toString(), after: (await balance(A.address!)).toString() }, B: { before: before.B.toString(), after: (await balance(B.address!)).toString() } };
  for (const a of [A, B, C, O]) await a.ctx.close();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  const dump: Record<string, unknown> = {};
  for (const a of openActors) dump[a.name] = await telemetry(a.page).catch((e) => String(e));
  writeFileSync(join(OUT, `failure-telemetry-${Date.now()}.json`), JSON.stringify(dump, null, 1));
  console.log("FAILURE TELEMETRY", JSON.stringify(dump).slice(0, 4000));
});

test.afterAll(() => {
  summary.finished = new Date().toISOString();
  writeFileSync(join(OUT, "live-summary.json"), JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
});

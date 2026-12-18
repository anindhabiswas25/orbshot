# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:201:1

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: getByTestId('queue-state').or(getByTestId('offer')).or(getByTestId('queue-btn')).first()
Expected: visible
Timeout: 20000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" getByTestId('queue-state').or(getByTestId('offer')).or(getByTestId('queue-btn')).first() with timeout 20000ms
  - waiting for getByTestId('queue-state').or(getByTestId('offer')).or(getByTestId('queue-btn')).first()

```

```yaml
- link "Skip to content":
  - /url: "#main"
- banner:
  - link "orbshot home":
    - /url: /
    - text: orbshot.
  - navigation "Main":
    - link "Arena":
      - /url: /play
    - link "How it works":
      - /url: /how-it-works
    - link "Activity":
      - /url: /activity
  - text: Local test · No monetary value
  - 'link "Service status: Operational"':
    - /url: /status
    - text: Operational
  - text: BBtt…bRZy
  - button "Disconnect"
- main:
  - text: Round 63 Results Timer – Seats 1 waiting Verified pot 0.20 Local SOL Pair BNB → · XRP ↑ XRP ↑ +0.0037%
  - grid "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5.":
    - 'row "A1: empty A2: empty A3: empty A4: empty A5: empty A6: empty A7: empty A8: empty A9: empty"':
      - 'gridcell "A1: empty"':
        - 'button "A1: empty" [disabled]'
      - 'gridcell "A2: empty"':
        - 'button "A2: empty" [disabled]'
      - 'gridcell "A3: empty"':
        - 'button "A3: empty" [disabled]'
      - 'gridcell "A4: empty"':
        - 'button "A4: empty" [disabled]'
      - 'gridcell "A5: empty"':
        - 'button "A5: empty" [disabled]'
      - 'gridcell "A6: empty"':
        - 'button "A6: empty" [disabled]'
      - 'gridcell "A7: empty"':
        - 'button "A7: empty" [disabled]'
      - 'gridcell "A8: empty"':
        - 'button "A8: empty" [disabled]'
      - 'gridcell "A9: empty"':
        - 'button "A9: empty" [disabled]'
    - 'row "B1: empty B2: empty B3: empty B4: empty B5: empty B6: empty B7: empty B8: empty B9: empty"':
      - 'gridcell "B1: empty"':
        - 'button "B1: empty" [disabled]'
      - 'gridcell "B2: empty"':
        - 'button "B2: empty" [disabled]'
      - 'gridcell "B3: empty"':
        - 'button "B3: empty" [disabled]'
      - 'gridcell "B4: empty"':
        - 'button "B4: empty" [disabled]'
      - 'gridcell "B5: empty"':
        - 'button "B5: empty" [disabled]'
      - 'gridcell "B6: empty"':
        - 'button "B6: empty" [disabled]'
      - 'gridcell "B7: empty"':
        - 'button "B7: empty" [disabled]'
      - 'gridcell "B8: empty"':
        - 'button "B8: empty" [disabled]'
      - 'gridcell "B9: empty"':
        - 'button "B9: empty" [disabled]'
    - 'row "C1: empty C2: empty C3: empty C4: empty C5: empty C6: empty C7: empty C8: empty C9: empty"':
      - 'gridcell "C1: empty"':
        - 'button "C1: empty" [disabled]'
      - 'gridcell "C2: empty"':
        - 'button "C2: empty" [disabled]'
      - 'gridcell "C3: empty"':
        - 'button "C3: empty" [disabled]'
      - 'gridcell "C4: empty"':
        - 'button "C4: empty" [disabled]'
      - 'gridcell "C5: empty"':
        - 'button "C5: empty" [disabled]'
      - 'gridcell "C6: empty"':
        - 'button "C6: empty" [disabled]'
      - 'gridcell "C7: empty"':
        - 'button "C7: empty" [disabled]'
      - 'gridcell "C8: empty"':
        - 'button "C8: empty" [disabled]'
      - 'gridcell "C9: empty"':
        - 'button "C9: empty" [disabled]'
    - 'row "D1: empty D2: empty D3: empty D4: empty D5: empty D6: empty D7: empty D8: empty D9: empty"':
      - 'gridcell "D1: empty"':
        - 'button "D1: empty" [disabled]'
      - 'gridcell "D2: empty"':
        - 'button "D2: empty" [disabled]'
      - 'gridcell "D3: empty"':
        - 'button "D3: empty" [disabled]'
      - 'gridcell "D4: empty"':
        - 'button "D4: empty" [disabled]'
      - 'gridcell "D5: empty"':
        - 'button "D5: empty" [disabled]'
      - 'gridcell "D6: empty"':
        - 'button "D6: empty" [disabled]'
      - 'gridcell "D7: empty"':
        - 'button "D7: empty" [disabled]'
      - 'gridcell "D8: empty"':
        - 'button "D8: empty" [disabled]'
      - 'gridcell "D9: empty"':
        - 'button "D9: empty" [disabled]'
    - 'row "E1: empty E2: empty E3: empty E4: empty E5 (centre): empty E6: empty E7: empty E8: empty E9: empty"':
      - 'gridcell "E1: empty"':
        - 'button "E1: empty" [disabled]'
      - 'gridcell "E2: empty"':
        - 'button "E2: empty" [disabled]'
      - 'gridcell "E3: empty"':
        - 'button "E3: empty" [disabled]'
      - 'gridcell "E4: empty"':
        - 'button "E4: empty" [disabled]'
      - 'gridcell "E5 (centre): empty"':
        - 'button "E5 (centre): empty" [disabled]'
      - 'gridcell "E6: empty"':
        - 'button "E6: empty" [disabled]'
      - 'gridcell "E7: empty"':
        - 'button "E7: empty" [disabled]'
      - 'gridcell "E8: empty"':
        - 'button "E8: empty" [disabled]'
      - 'gridcell "E9: empty"':
        - 'button "E9: empty" [disabled]'
    - 'row "F1: empty F2: empty F3: empty F4: empty F5: empty F6: empty F7: empty F8: empty F9: empty"':
      - 'gridcell "F1: empty"':
        - 'button "F1: empty" [disabled]'
      - 'gridcell "F2: empty"':
        - 'button "F2: empty" [disabled]'
      - 'gridcell "F3: empty"':
        - 'button "F3: empty" [disabled]'
      - 'gridcell "F4: empty"':
        - 'button "F4: empty" [disabled]'
      - 'gridcell "F5: empty"':
        - 'button "F5: empty" [disabled]'
      - 'gridcell "F6: empty"':
        - 'button "F6: empty" [disabled]'
      - 'gridcell "F7: empty"':
        - 'button "F7: empty" [disabled]'
      - 'gridcell "F8: empty"':
        - 'button "F8: empty" [disabled]'
      - 'gridcell "F9: empty"':
        - 'button "F9: empty" [disabled]'
    - 'row "G1: empty G2: empty G3: empty G4: empty G5: empty G6: empty G7: empty G8: empty G9: empty"':
      - 'gridcell "G1: empty"':
        - 'button "G1: empty" [disabled]'
      - 'gridcell "G2: empty"':
        - 'button "G2: empty" [disabled]'
      - 'gridcell "G3: empty"':
        - 'button "G3: empty" [disabled]'
      - 'gridcell "G4: empty"':
        - 'button "G4: empty" [disabled]'
      - 'gridcell "G5: empty"':
        - 'button "G5: empty" [disabled]'
      - 'gridcell "G6: empty"':
        - 'button "G6: empty" [disabled]'
      - 'gridcell "G7: empty"':
        - 'button "G7: empty" [disabled]'
      - 'gridcell "G8: empty"':
        - 'button "G8: empty" [disabled]'
      - 'gridcell "G9: empty"':
        - 'button "G9: empty" [disabled]'
    - 'row "H1: empty H2: empty H3: empty H4: empty H5: empty H6: empty H7: empty H8: empty H9: empty"':
      - 'gridcell "H1: empty"':
        - 'button "H1: empty" [disabled]'
      - 'gridcell "H2: empty"':
        - 'button "H2: empty" [disabled]'
      - 'gridcell "H3: empty"':
        - 'button "H3: empty" [disabled]'
      - 'gridcell "H4: empty"':
        - 'button "H4: empty" [disabled]'
      - 'gridcell "H5: empty"':
        - 'button "H5: empty" [disabled]'
      - 'gridcell "H6: empty"':
        - 'button "H6: empty" [disabled]'
      - 'gridcell "H7: empty"':
        - 'button "H7: empty" [disabled]'
      - 'gridcell "H8: empty"':
        - 'button "H8: empty" [disabled]'
      - 'gridcell "H9: empty"':
        - 'button "H9: empty" [disabled]'
    - 'row "I1: empty I2: empty I3: empty I4: empty I5: empty I6: empty I7: empty I8: empty I9: empty"':
      - 'gridcell "I1: empty"':
        - 'button "I1: empty" [disabled]'
      - 'gridcell "I2: empty"':
        - 'button "I2: empty" [disabled]'
      - 'gridcell "I3: empty"':
        - 'button "I3: empty" [disabled]'
      - 'gridcell "I4: empty"':
        - 'button "I4: empty" [disabled]'
      - 'gridcell "I5: empty"':
        - 'button "I5: empty" [disabled]'
      - 'gridcell "I6: empty"':
        - 'button "I6: empty" [disabled]'
      - 'gridcell "I7: empty"':
        - 'button "I7: empty" [disabled]'
      - 'gridcell "I8: empty"':
        - 'button "I8: empty" [disabled]'
      - 'gridcell "I9: empty"':
        - 'button "I9: empty" [disabled]'
  - text: BNB → −0.0008% Verified close seq 751 · opening on chain
  - complementary "Your action":
    - text: Results are final.
    - heading "Round 63 · final" [level=2]
    - paragraph: One winner of 2 valid players. You won.
    - paragraph: Verified endpoint -0.017, 0.046 cells · best distance 4.029 cells
    - paragraph:
      - link "Round details":
        - /url: /rounds/63
      - text: ·
      - link "Proof":
        - /url: /rounds/63/proof
    - heading "Next round" [level=2]
    - paragraph: 1 waiting, 0 offered. A round starts when two players are ready; up to 5 seats.
    - button "Sign in (message, no transaction)"
    - paragraph: Play again only signals free interest. It does not sign or guarantee a seat; extras reset to zero.
    - heading "Your receipt" [level=2]
    - text: Gross prize – Your net change –
    - table:
      - rowgroup:
        - row "Entry – paid":
          - rowheader "Entry"
          - cell "–"
          - cell "paid"
        - row "Market payout – unavailable":
          - rowheader "Market payout"
          - cell "–"
          - cell "unavailable"
        - row "Mining stake used – unavailable":
          - rowheader "Mining stake used"
          - cell "–"
          - cell "unavailable"
        - row "Unused reserve returned a return of your own reserve, not profit – unavailable":
          - rowheader "Unused reserve returned a return of your own reserve, not profit"
          - cell "–"
          - cell "unavailable"
        - row "Official SOL return – unavailable":
          - rowheader "Official SOL return"
          - cell "–"
          - cell "unavailable"
        - row "Setup retained (ORE accounts) – locked rent":
          - rowheader "Setup retained (ORE accounts)"
          - cell "–"
          - cell "locked rent"
        - row "Account rent returned to the payer when the round's accounts close not itemized":
          - columnheader "Account rent returned to the payer when the round's accounts close"
          - cell
          - cell "not itemized"
        - row "Network fees paid by your wallet; see the transaction not itemized":
          - columnheader "Network fees paid by your wallet; see the transaction"
          - cell
          - cell "not itemized"
        - row "Net SOL (excl. rent and fees) –":
          - rowheader "Net SOL (excl. rent and fees)"
          - cell "–"
          - cell
        - row "Net ORE –":
          - rowheader "Net ORE"
          - cell "–"
          - cell
    - text: stream open market live slot 31978
- contentinfo:
  - text: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
  - link "Recovery":
    - /url: /recovery
  - link "Status":
    - /url: /status
  - link "How it works":
    - /url: /how-it-works
```

# Test source

```ts
  1   | // Combined project (ORB-QA-003 §3, Track B): the real app built for the
  2   | // local-combined profile against production services (ORB_PROFILE=production,
  3   | // V2 only) on the local validator with official ORE copies. Valueless local
  4   | // SOL only; controlled inputs (ORE crank, VRF oracle, Pyth re-signer, PER
  5   | // emulator, clock keeper) are labelled in var/local/deployment.json.
  6   | //
  7   | //   scripts/local/local-combined.sh up      (chain, adapters, services, web :5180)
  8   | //   pnpm --dir apps/web exec playwright test --project combined
  9   | //
  10  | // Scenario groups (§3):
  11  | //   1 entry, sixth player, replay      round 1 (5 seats + a sixth wallet), Play Again
  12  | //   2 shared pair and prices           every page shows one pair and one stream
  13  | //   3 privacy                          observer / other players / API / PER token reads
  14  | //   4 t12 lock and results             taps after lock are inert; verified close
  15  | //   5 payments and Play Again          balances, receipts, mining extras, replay pages
  16  | //   6 fault injection                  worker stop/start, PER outage while picking,
  17  | //                                      VRF stall → cancelled with refunds
  18  | // Wallet consent: a rejected signature then a signed one; one prompt per entry.
  19  | import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
  20  | import { execFileSync } from "node:child_process";
  21  | import { mkdirSync, writeFileSync } from "node:fs";
  22  | import { join } from "node:path";
  23  | import { Connection, PublicKey } from "@solana/web3.js";
  24  | import nacl from "tweetnacl";
  25  | import bs58 from "bs58";
  26  | import { CorePdas } from "@orbshot/sdk/v2";
  27  | import { ROOT, installTestWallet, localKey, type WalletControl } from "./wallet.ts";
  28  | 
  29  | const OUT = process.env.ORB_WEB_EVIDENCE ?? "test-results";
  30  | const SHOTS = join(OUT, "screenshots", "combined");
  31  | mkdirSync(SHOTS, { recursive: true });
  32  | const RPC = new Connection("http://127.0.0.1:8899", "confirmed");
  33  | const PER = "http://127.0.0.1:7799";
  34  | const CONTROL = "http://127.0.0.1:7790";
  35  | const STACK = join(ROOT, "scripts/local/local-combined.sh");
  36  | const PROGRAM = new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N");
  37  | const pdas = new CorePdas(PROGRAM);
  38  | const summary: Record<string, unknown> = { started: new Date().toISOString(), environment: "local-combined (Track B)" };
  39  | const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  40  | 
  41  | interface Actor { name: string; key: string; ctx: BrowserContext; page: Page; wallet: WalletControl | null; address: string | null; vp: string }
  42  | const actors: Actor[] = [];
  43  | const VP = {
  44  |   desktop: { width: 1440, height: 900 },
  45  |   phone: { width: 390, height: 844 },
  46  |   small: { width: 320, height: 700 },
  47  | };
  48  | 
  49  | const PHASE_LOG = () => {
  50  |   const w = window as unknown as { __phaseLog: { phase: string; role: string; at: number }[] };
  51  |   w.__phaseLog = [];
  52  |   const seen = { p: "", r: "" };
  53  |   setInterval(() => {
  54  |     const el = document.querySelector(".play") as HTMLElement | null;
  55  |     const p = el?.dataset.phase ?? "";
  56  |     const r = el?.dataset.role ?? "";
  57  |     if (el && (p !== seen.p || r !== seen.r)) {
  58  |       seen.p = p;
  59  |       seen.r = r;
  60  |       w.__phaseLog.push({ phase: p, role: r, at: Date.now() });
  61  |     }
  62  |   }, 50);
  63  | };
  64  | 
  65  | async function actor(browser: Browser, name: string, key: string | null, vp: keyof typeof VP, ctl: Partial<WalletControl> = {}): Promise<Actor> {
  66  |   const viewport = VP[vp];
  67  |   const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 500, isMobile: viewport.width < 500 });
  68  |   const page = await ctx.newPage();
  69  |   page.on("pageerror", (e) => console.log(`[${name}] pageerror ${e.message}`));
  70  |   await page.addInitScript(PHASE_LOG);
  71  |   const kp = key ? localKey(key) : null;
  72  |   const wallet = kp ? await installTestWallet(page, kp, { chains: ["solana:localnet"], ...ctl }) : null;
  73  |   await page.goto("/play");
  74  |   await expect(page.getByTestId("identity")).toHaveText("Local test · No monetary value");
  75  |   const a: Actor = { name, key: key ?? "observer", ctx, page, wallet, address: kp?.publicKey.toBase58() ?? null, vp: `${vp}-${viewport.width}x${viewport.height}` };
  76  |   actors.push(a);
  77  |   return a;
  78  | }
  79  | 
  80  | const shot = (a: Actor, label: string, fullPage = false) => a.page.screenshot({ path: join(SHOTS, `${a.vp}__${a.name}__${label}.png`), fullPage });
  81  | const phase = (a: Actor) => a.page.locator(".play").getAttribute("data-phase");
  82  | 
  83  | async function waitPhase(a: Actor, phases: string[], timeout: number) {
  84  |   await expect.poll(() => phase(a), { timeout, intervals: [200], message: `${a.name} → ${phases.join("|")}` }).toMatch(new RegExp(`^(${phases.join("|")})$`));
  85  |   return phase(a);
  86  | }
  87  | 
  88  | async function connect(a: Actor) {
  89  |   const p = a.page;
  90  |   await p.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  91  |   await p.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  92  |   await expect(p.getByTestId("wallet-address")).toBeVisible();
  93  |   await p.getByRole("button", { name: /Sign in/ }).click();
  94  |   await expect(p.getByTestId("queue-btn").or(p.getByTestId("queue-state")).or(p.getByTestId("offer")).first()).toBeVisible({ timeout: 20_000 });
  95  | }
  96  | 
  97  | async function queue(a: Actor) {
  98  |   const q = a.page.getByTestId("queue-state").or(a.page.getByTestId("offer"));
  99  |   const btn = a.page.getByTestId("queue-btn");
  100 |   // The ticket loads asynchronously: wait until the page shows either state.
> 101 |   await expect(q.or(btn).first()).toBeVisible({ timeout: 20_000 });
      |                                   ^ Error: expect(locator).toBeVisible() failed
  102 |   if (!(await q.first().isVisible())) await btn.click({ timeout: 5_000 }).catch(() => {}); // a restored ticket may replace the button
  103 |   await expect(q.first()).toBeVisible({ timeout: 20_000 });
  104 | }
  105 | 
  106 | /** Review the exact quote for `extras`, tick the consent box and sign once. */
  107 | async function signEntry(a: Actor, extras: number) {
  108 |   const p = a.page;
  109 |   await waitPhase(a, ["offered"], 240_000);
  110 |   const radio = p.getByRole("radiogroup", { name: "Extra mining picks" }).getByRole("radio", { name: extras === 0 ? "No extras" : `+${extras}` });
  111 |   await radio.click();
  112 |   await expect(radio).toHaveAttribute("aria-checked", "true");
  113 |   await expect(p.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 });
  114 |   const quote = await p.getByTestId("quote").innerText();
  115 |   await p.getByRole("checkbox").check();
  116 |   await p.getByTestId("sign-entry").click();
  117 |   return quote;
  118 | }
  119 | 
  120 | async function balance(addr: string) {
  121 |   return BigInt(await RPC.getBalance(new PublicKey(addr), "confirmed"));
  122 | }
  123 | 
  124 | async function telemetry(p: Page) {
  125 |   return p.evaluate(() => ({ snap: (window as unknown as { __orbshot: { snapshot: () => unknown } }).__orbshot.snapshot(), phases: (window as unknown as { __phaseLog: unknown }).__phaseLog }));
  126 | }
  127 | 
  128 | async function fault(name: string, ms: number) {
  129 |   const r = await fetch(`${CONTROL}/fault?name=${name}&ms=${ms}`, { method: "POST" });
  130 |   expect(r.ok, `fault ${name}`).toBe(true);
  131 |   return r.json();
  132 | }
  133 | 
  134 | async function api<T = unknown>(path: string): Promise<T> {
  135 |   const r = await fetch(`http://127.0.0.1:5180${path}`);
  136 |   const j = (await r.json()) as { data?: T; error?: unknown };
  137 |   return (j.data ?? j) as T;
  138 | }
  139 | 
  140 | /** A PER token for `key` exactly as a wallet gets one (challenge signed by the wallet key). */
  141 | async function perToken(key: string) {
  142 |   const kp = localKey(key);
  143 |   const { challenge } = (await (await fetch(`${PER}/auth/challenge?pubkey=${kp.publicKey.toBase58()}`)).json()) as { challenge: string };
  144 |   const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(challenge), kp.secretKey));
  145 |   const r = (await (await fetch(`${PER}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey: kp.publicKey.toBase58(), challenge, signature }) })).json()) as { token: string };
  146 |   return r.token;
  147 | }
  148 | async function perRead(token: string, account: PublicKey) {
  149 |   const r = (await (await fetch(`${PER}/?token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account.toBase58(), { encoding: "base64", commitment: "confirmed" }] }) })).json()) as { result?: { value: unknown } };
  150 |   return r.result?.value ?? null;
  151 | }
  152 | 
  153 | const roundIdOf = async (a: Actor) => (await a.page.locator(".play-head .k").first().textContent())!.replace(/\D+/g, "");
  154 | const pairOf = (a: Actor) => a.page.locator(".play-head .kv").filter({ hasText: "Pair" }).locator(".v").textContent();
  155 | const seqOf = async (a: Actor) => Number(((await a.page.locator(".board-caption .num").first().textContent().catch(() => "")) ?? "").match(/seq (\d+)/)?.[1] ?? NaN);
  156 | 
  157 | async function tapCells(a: Actor, cells: number[], tool: "market" | "extra" = "market") {
  158 |   await a.page.getByRole("group", { name: "Marker type" }).getByRole("button", { name: tool === "market" ? "Market shot" : "Extra (mining)" }).click();
  159 |   for (const c of cells) {
  160 |     const cell = a.page.locator(`[data-cell="${c}"]`);
  161 |     if (a.vp.startsWith("desktop")) await cell.click();
  162 |     else await cell.tap();
  163 |   }
  164 | }
  165 | 
  166 | const stack = (...args: string[]) => execFileSync(STACK, args, { encoding: "utf8", timeout: 120_000 });
  167 | 
  168 | test.describe.configure({ mode: "serial" });
  169 | 
  170 | test("routes: every route renders and survives refresh (local combined, three viewports)", async ({ browser }) => {
  171 |   const routes = ["/", "/play", "/how-it-works", "/activity", "/recovery", "/status", "/nope"];
  172 |   const out: Record<string, unknown>[] = [];
  173 |   for (const [n, vp] of Object.entries(VP)) {
  174 |     const ctx = await browser.newContext({ viewport: vp });
  175 |     const page = await ctx.newPage();
  176 |     const errors: string[] = [];
  177 |     page.on("pageerror", (e) => errors.push(e.message));
  178 |     for (const r of routes) {
  179 |       const res = await page.goto(r);
  180 |       expect(res?.status(), r).toBe(200);
  181 |       await expect(page.getByTestId("identity")).toHaveText("Local test · No monetary value");
  182 |       await page.reload();
  183 |       await expect(page.locator("main")).toBeVisible();
  184 |       const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  185 |       expect(overflow, `${r} overflow at ${n}`).toBeLessThanOrEqual(0);
  186 |       await page.screenshot({ path: join(SHOTS, `${n}-${vp.width}x${vp.height}__route${r.replace(/\//g, "_") || "_root"}.png`) });
  187 |       out.push({ viewport: n, route: r, status: res?.status(), overflow });
  188 |     }
  189 |     expect(errors).toEqual([]);
  190 |     await ctx.close();
  191 |   }
  192 |   // The public health path the browser uses (same origin, proxied).
  193 |   const ready = await api<{ ready: boolean; profile: string; program_id: string }>("/v2/health/ready");
  194 |   expect(ready.ready).toBe(true);
  195 |   expect(ready.profile).toBe("production");
  196 |   expect(ready.program_id).toBe(PROGRAM.toBase58());
  197 |   summary.routes = out;
  198 |   summary.health_via_web_origin = ready;
  199 | });
  200 | 
  201 | test("five seats, a sixth player, replay, privacy, lock, payments, faults", async ({ browser }) => {
```
# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:198:1

# Error details

```
TimeoutError: locator.click: Timeout 15000ms exceeded.
Call log:
  - waiting for getByTestId('queue-btn')

```

# Page snapshot

```yaml
- generic [ref=f5e2]:
  - link "Skip to content" [ref=f5e3] [cursor=pointer]:
    - /url: "#main"
  - banner [ref=f5e4]:
    - link "orbshot home" [ref=f5e5] [cursor=pointer]:
      - /url: /
      - generic [ref=f5e9]: orbshot.
    - navigation "Main" [ref=f5e10]:
      - link "Arena" [ref=f5e11] [cursor=pointer]:
        - /url: ""
      - link "How it works" [ref=f5e12] [cursor=pointer]:
        - /url: /how-it-works
      - link "Activity" [ref=f5e13] [cursor=pointer]:
        - /url: /activity
    - generic "Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled." [ref=f5e14]: Local test · No monetary value
    - 'link "Service status: Operational" [ref=f5e15] [cursor=pointer]':
      - /url: /status
      - text: Operational
    - generic [ref=f5e16]:
      - generic "BcGifvfyu4DKMXYovjsQEaDPqNSCYTqVtNAvThdwVqRS" [ref=f5e17]: BcGi…VqRS · 20.0896378 Local SOL
      - button "Disconnect" [ref=f5e18] [cursor=pointer]
  - main [ref=f5e19]:
    - generic [ref=f5e20]:
      - generic [ref=f5e21]:
        - generic [ref=f5e22]:
          - generic [ref=f5e23]: Round 61
          - generic [ref=f5e24]: Results
        - generic [ref=f5e25]:
          - generic [ref=f5e26]: Timer
          - generic [ref=f5e27]: –
        - generic [ref=f5e28]:
          - generic [ref=f5e29]: Seats
          - generic [ref=f5e30]: 1 waiting
        - generic [ref=f5e31]:
          - generic [ref=f5e32]: Verified pot
          - generic [ref=f5e33]: 0.20 Local SOL
        - generic [ref=f5e34]:
          - generic [ref=f5e35]: Pair
          - generic [ref=f5e36]: ETH → · SOL ↑
      - generic [ref=f5e37]:
        - generic [ref=f5e38]:
          - generic "Vertical axis" [ref=f5e39]:
            - generic [ref=f5e40]: Asset 2 ↑
            - generic [ref=f5e41]: –
          - grid "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5." [ref=f5e43]:
            - row [ref=f5e44]:
              - gridcell [ref=f5e45]:
                - 'button "A1: empty" [disabled] [ref=f5e46]'
              - gridcell [ref=f5e47]:
                - 'button "A2: empty" [disabled] [ref=f5e48]'
              - gridcell [ref=f5e49]:
                - 'button "A3: empty" [disabled] [ref=f5e50]'
              - gridcell [ref=f5e51]:
                - 'button "A4: empty" [disabled] [ref=f5e52]'
              - gridcell [ref=f5e53]:
                - 'button "A5: empty" [disabled] [ref=f5e54]'
              - gridcell [ref=f5e55]:
                - 'button "A6: empty" [disabled] [ref=f5e56]'
              - gridcell [ref=f5e57]:
                - 'button "A7: empty" [disabled] [ref=f5e58]'
              - gridcell [ref=f5e59]:
                - 'button "A8: empty" [disabled] [ref=f5e60]'
              - gridcell [ref=f5e61]:
                - 'button "A9: empty" [disabled] [ref=f5e62]'
            - row [ref=f5e63]:
              - gridcell [ref=f5e64]:
                - 'button "B1: empty" [disabled] [ref=f5e65]'
              - gridcell [ref=f5e66]:
                - 'button "B2: empty" [disabled] [ref=f5e67]'
              - gridcell [ref=f5e68]:
                - 'button "B3: empty" [disabled] [ref=f5e69]'
              - gridcell [ref=f5e70]:
                - 'button "B4: empty" [disabled] [ref=f5e71]'
              - gridcell [ref=f5e72]:
                - 'button "B5: empty" [disabled] [ref=f5e73]'
              - gridcell [ref=f5e74]:
                - 'button "B6: empty" [disabled] [ref=f5e75]'
              - gridcell [ref=f5e76]:
                - 'button "B7: empty" [disabled] [ref=f5e77]'
              - gridcell [ref=f5e78]:
                - 'button "B8: empty" [disabled] [ref=f5e79]'
              - gridcell [ref=f5e80]:
                - 'button "B9: empty" [disabled] [ref=f5e81]'
            - row [ref=f5e82]:
              - gridcell [ref=f5e83]:
                - 'button "C1: empty" [disabled] [ref=f5e84]'
              - gridcell [ref=f5e85]:
                - 'button "C2: empty" [disabled] [ref=f5e86]'
              - gridcell [ref=f5e87]:
                - 'button "C3: empty" [disabled] [ref=f5e88]'
              - gridcell [ref=f5e89]:
                - 'button "C4: empty" [disabled] [ref=f5e90]'
              - gridcell [ref=f5e91]:
                - 'button "C5: empty" [disabled] [ref=f5e92]'
              - gridcell [ref=f5e93]:
                - 'button "C6: empty" [disabled] [ref=f5e94]'
              - gridcell [ref=f5e95]:
                - 'button "C7: empty" [disabled] [ref=f5e96]'
              - gridcell [ref=f5e97]:
                - 'button "C8: empty" [disabled] [ref=f5e98]'
              - gridcell [ref=f5e99]:
                - 'button "C9: empty" [disabled] [ref=f5e100]'
            - row [ref=f5e101]:
              - gridcell [ref=f5e102]:
                - 'button "D1: empty" [disabled] [ref=f5e103]'
              - gridcell [ref=f5e104]:
                - 'button "D2: empty" [disabled] [ref=f5e105]'
              - gridcell [ref=f5e106]:
                - 'button "D3: empty" [disabled] [ref=f5e107]'
              - gridcell [ref=f5e108]:
                - 'button "D4: empty" [disabled] [ref=f5e109]'
              - gridcell [ref=f5e110]:
                - 'button "D5: empty" [disabled] [ref=f5e111]'
              - gridcell [ref=f5e112]:
                - 'button "D6: empty" [disabled] [ref=f5e113]'
              - gridcell [ref=f5e114]:
                - 'button "D7: empty" [disabled] [ref=f5e115]'
              - gridcell [ref=f5e116]:
                - 'button "D8: empty" [disabled] [ref=f5e117]'
              - gridcell [ref=f5e118]:
                - 'button "D9: empty" [disabled] [ref=f5e119]'
            - row [ref=f5e120]:
              - gridcell [ref=f5e121]:
                - 'button "E1: empty" [disabled] [ref=f5e122]'
              - gridcell [ref=f5e123]:
                - 'button "E2: empty" [disabled] [ref=f5e124]'
              - gridcell [ref=f5e125]:
                - 'button "E3: empty" [disabled] [ref=f5e126]'
              - gridcell [ref=f5e127]:
                - 'button "E4: empty" [disabled] [ref=f5e128]'
              - gridcell [ref=f5e129]:
                - 'button "E5 (centre): empty" [disabled] [ref=f5e130]'
              - gridcell [ref=f5e131]:
                - 'button "E6: empty" [disabled] [ref=f5e132]'
              - gridcell [ref=f5e133]:
                - 'button "E7: empty" [disabled] [ref=f5e134]'
              - gridcell [ref=f5e135]:
                - 'button "E8: empty" [disabled] [ref=f5e136]'
              - gridcell [ref=f5e137]:
                - 'button "E9: empty" [disabled] [ref=f5e138]'
            - row [ref=f5e139]:
              - gridcell [ref=f5e140]:
                - 'button "F1: empty" [disabled] [ref=f5e141]'
              - gridcell [ref=f5e142]:
                - 'button "F2: empty" [disabled] [ref=f5e143]'
              - gridcell [ref=f5e144]:
                - 'button "F3: empty" [disabled] [ref=f5e145]'
              - gridcell [ref=f5e146]:
                - 'button "F4: empty" [disabled] [ref=f5e147]'
              - gridcell [ref=f5e148]:
                - 'button "F5: empty" [disabled] [ref=f5e149]'
              - gridcell [ref=f5e150]:
                - 'button "F6: empty" [disabled] [ref=f5e151]'
              - gridcell [ref=f5e152]:
                - 'button "F7: empty" [disabled] [ref=f5e153]'
              - gridcell [ref=f5e154]:
                - 'button "F8: empty" [disabled] [ref=f5e155]'
              - gridcell [ref=f5e156]:
                - 'button "F9: empty" [disabled] [ref=f5e157]'
            - row [ref=f5e158]:
              - gridcell [ref=f5e159]:
                - 'button "G1: empty" [disabled] [ref=f5e160]'
              - gridcell [ref=f5e161]:
                - 'button "G2: empty" [disabled] [ref=f5e162]'
              - gridcell [ref=f5e163]:
                - 'button "G3: empty" [disabled] [ref=f5e164]'
              - gridcell [ref=f5e165]:
                - 'button "G4: empty" [disabled] [ref=f5e166]'
              - gridcell [ref=f5e167]:
                - 'button "G5: empty" [disabled] [ref=f5e168]'
              - gridcell [ref=f5e169]:
                - 'button "G6: empty" [disabled] [ref=f5e170]'
              - gridcell [ref=f5e171]:
                - 'button "G7: empty" [disabled] [ref=f5e172]'
              - gridcell [ref=f5e173]:
                - 'button "G8: empty" [disabled] [ref=f5e174]'
              - gridcell [ref=f5e175]:
                - 'button "G9: empty" [disabled] [ref=f5e176]'
            - row [ref=f5e177]:
              - gridcell [ref=f5e178]:
                - 'button "H1: empty" [disabled] [ref=f5e179]'
              - gridcell [ref=f5e180]:
                - 'button "H2: empty" [disabled] [ref=f5e181]'
              - gridcell [ref=f5e182]:
                - 'button "H3: empty" [disabled] [ref=f5e183]'
              - gridcell [ref=f5e184]:
                - 'button "H4: empty" [disabled] [ref=f5e185]'
              - gridcell [ref=f5e186]:
                - 'button "H5: empty" [disabled] [ref=f5e187]'
              - gridcell [ref=f5e188]:
                - 'button "H6: empty" [disabled] [ref=f5e189]'
              - gridcell [ref=f5e190]:
                - 'button "H7: empty" [disabled] [ref=f5e191]'
              - gridcell [ref=f5e192]:
                - 'button "H8: empty" [disabled] [ref=f5e193]'
              - gridcell [ref=f5e194]:
                - 'button "H9: empty" [disabled] [ref=f5e195]'
            - row [ref=f5e196]:
              - gridcell [ref=f5e197]:
                - 'button "I1: empty" [disabled] [ref=f5e198]'
              - gridcell [ref=f5e199]:
                - 'button "I2: empty" [disabled] [ref=f5e200]'
              - gridcell [ref=f5e201]:
                - 'button "I3: empty" [disabled] [ref=f5e202]'
              - gridcell [ref=f5e203]:
                - 'button "I4: empty" [disabled] [ref=f5e204]'
              - gridcell [ref=f5e205]:
                - 'button "I5: empty" [disabled] [ref=f5e206]'
              - gridcell [ref=f5e207]:
                - 'button "I6: empty" [disabled] [ref=f5e208]'
              - gridcell [ref=f5e209]:
                - 'button "I7: empty" [disabled] [ref=f5e210]'
              - gridcell [ref=f5e211]:
                - 'button "I8: empty" [disabled] [ref=f5e212]'
              - gridcell [ref=f5e213]:
                - 'button "I9: empty" [disabled] [ref=f5e214]'
          - generic "Horizontal axis" [ref=f5e215]:
            - generic [ref=f5e216]: Asset 1 →
            - generic [ref=f5e217]: –
        - generic [ref=f5e218]: Waiting for the market
      - complementary "Your action" [ref=f5e220]:
        - generic [ref=f5e221]: Results are final.
        - generic [ref=f5e223]:
          - generic [ref=f5e224]:
            - heading "Round 61 · final" [level=2] [ref=f5e225]
            - paragraph [ref=f5e226]: One winner of 2 valid players. Not your round.
            - paragraph [ref=f5e227]: Verified endpoint 0.294, -0.027 cells · best distance 4.267 cells
            - paragraph [ref=f5e228]:
              - link "Round details" [ref=f5e229] [cursor=pointer]:
                - /url: /rounds/61
              - text: ·
              - link "Proof" [ref=f5e230] [cursor=pointer]:
                - /url: /rounds/61/proof
          - heading "Next round" [level=2] [ref=f5e231]
          - paragraph [ref=f5e232]: 1 waiting, 0 offered. A round starts when two players are ready; up to 5 seats.
          - paragraph [ref=f5e233]: Final. Waiting is free.
          - button "Leave queue" [ref=f5e235] [cursor=pointer]
          - paragraph [ref=f5e236]: Play again only signals free interest. It does not sign or guarantee a seat; extras reset to zero.
        - generic [ref=f5e237]:
          - heading "Your receipt" [level=2] [ref=f5e238]
          - generic [ref=f5e239]:
            - generic [ref=f5e240]:
              - generic [ref=f5e241]:
                - generic [ref=f5e242]: Gross prize
                - generic [ref=f5e243]: 0.00 Local SOL
              - generic [ref=f5e244]:
                - generic [ref=f5e245]: Your net change
                - generic [ref=f5e246]: −0.07965412 Local SOL
            - table [ref=f5e247]:
              - rowgroup [ref=f5e248]:
                - row [ref=f5e249]:
                  - rowheader "Entry" [ref=f5e250]
                  - cell "−0.10" [ref=f5e251]
                  - cell "paid" [ref=f5e252]
                - row [ref=f5e254]:
                  - rowheader "Market payout" [ref=f5e255]
                  - cell "0.00" [ref=f5e256]
                  - cell "finalized" [ref=f5e257]
                - row [ref=f5e259]:
                  - rowheader "Mining stake used" [ref=f5e260]
                  - cell "0.005" [ref=f5e261]
                  - cell "finalized" [ref=f5e262]
                - row [ref=f5e264]:
                  - rowheader "Unused reserve returned a return of your own reserve, not profit" [ref=f5e265]:
                    - text: Unused reserve returned
                    - generic [ref=f5e266]: a return of your own reserve, not profit
                  - cell "0.015" [ref=f5e267]
                  - cell "finalized" [ref=f5e268]
                - row [ref=f5e270]:
                  - rowheader "Official SOL return" [ref=f5e271]
                  - cell "0.00534588" [ref=f5e272]
                  - cell "finalized" [ref=f5e273]
                - row [ref=f5e275]:
                  - rowheader "Setup retained (ORE accounts)" [ref=f5e276]
                  - cell "0.00" [ref=f5e277]
                  - cell "locked rent" [ref=f5e278]
                - row [ref=f5e280]:
                  - columnheader "Account rent returned to the payer when the round's accounts close" [ref=f5e281]:
                    - text: Account rent
                    - generic [ref=f5e282]: returned to the payer when the round's accounts close
                  - cell [ref=f5e283]
                  - cell "not itemized" [ref=f5e284]
                - row [ref=f5e286]:
                  - columnheader "Network fees paid by your wallet; see the transaction" [ref=f5e287]:
                    - text: Network fees
                    - generic [ref=f5e288]: paid by your wallet; see the transaction
                  - cell [ref=f5e289]
                  - cell "not itemized" [ref=f5e290]
                - row [ref=f5e292]:
                  - rowheader "Net SOL (excl. rent and fees)" [ref=f5e293]
                  - cell "−0.07965412" [ref=f5e294]
                  - cell [ref=f5e295]
                - row [ref=f5e296]:
                  - rowheader "Net ORE" [ref=f5e297]
                  - cell "0 ORE" [ref=f5e298]
                  - cell [ref=f5e299]
                - row [ref=f5e300]:
                  - rowheader "ORE raw units" [ref=f5e301]
                  - cell "0 raw units, 11 decimals" [ref=f5e302]
            - paragraph [ref=f5e303]:
              - link "Market payment transaction" [ref=f5e304] [cursor=pointer]:
                - /url: https://explorer.solana.com/tx/5VG318gGRx4uexutNw4fEWAuMJy8F3QtkEdqn2nnLb8jRjLDxptLBJU374ghKYmb3cZxcFLyiPrmQKsmGKpEXbFv?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899
        - generic "Connection" [ref=f5e306]:
          - generic [ref=f5e307]: stream idle (no live round)
          - generic [ref=f5e308]: slot 30889
  - contentinfo [ref=f5e309]:
    - generic [ref=f5e310]: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
    - generic [ref=f5e311]:
      - link "Recovery" [ref=f5e312] [cursor=pointer]:
        - /url: /recovery
      - link "Status" [ref=f5e313] [cursor=pointer]:
        - /url: /status
      - link "How it works" [ref=f5e314] [cursor=pointer]:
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
  98  |   const q = a.page.getByTestId("queue-state").or(a.page.getByTestId("offer")).first();
> 99  |   if (!(await q.isVisible())) await a.page.getByTestId("queue-btn").click({ timeout: 15_000 });
      |                                                                     ^ TimeoutError: locator.click: Timeout 15000ms exceeded.
  100 |   await expect(q).toBeVisible({ timeout: 20_000 });
  101 | }
  102 | 
  103 | /** Review the exact quote for `extras`, tick the consent box and sign once. */
  104 | async function signEntry(a: Actor, extras: number) {
  105 |   const p = a.page;
  106 |   await waitPhase(a, ["offered"], 240_000);
  107 |   const radio = p.getByRole("radiogroup", { name: "Extra mining picks" }).getByRole("radio", { name: extras === 0 ? "No extras" : `+${extras}` });
  108 |   await radio.click();
  109 |   await expect(radio).toHaveAttribute("aria-checked", "true");
  110 |   await expect(p.getByTestId("max-debit")).toBeVisible({ timeout: 20_000 });
  111 |   const quote = await p.getByTestId("quote").innerText();
  112 |   await p.getByRole("checkbox").check();
  113 |   await p.getByTestId("sign-entry").click();
  114 |   return quote;
  115 | }
  116 | 
  117 | async function balance(addr: string) {
  118 |   return BigInt(await RPC.getBalance(new PublicKey(addr), "confirmed"));
  119 | }
  120 | 
  121 | async function telemetry(p: Page) {
  122 |   return p.evaluate(() => ({ snap: (window as unknown as { __orbshot: { snapshot: () => unknown } }).__orbshot.snapshot(), phases: (window as unknown as { __phaseLog: unknown }).__phaseLog }));
  123 | }
  124 | 
  125 | async function fault(name: string, ms: number) {
  126 |   const r = await fetch(`${CONTROL}/fault?name=${name}&ms=${ms}`, { method: "POST" });
  127 |   expect(r.ok, `fault ${name}`).toBe(true);
  128 |   return r.json();
  129 | }
  130 | 
  131 | async function api<T = unknown>(path: string): Promise<T> {
  132 |   const r = await fetch(`http://127.0.0.1:5180${path}`);
  133 |   const j = (await r.json()) as { data?: T; error?: unknown };
  134 |   return (j.data ?? j) as T;
  135 | }
  136 | 
  137 | /** A PER token for `key` exactly as a wallet gets one (challenge signed by the wallet key). */
  138 | async function perToken(key: string) {
  139 |   const kp = localKey(key);
  140 |   const { challenge } = (await (await fetch(`${PER}/auth/challenge?pubkey=${kp.publicKey.toBase58()}`)).json()) as { challenge: string };
  141 |   const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(challenge), kp.secretKey));
  142 |   const r = (await (await fetch(`${PER}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey: kp.publicKey.toBase58(), challenge, signature }) })).json()) as { token: string };
  143 |   return r.token;
  144 | }
  145 | async function perRead(token: string, account: PublicKey) {
  146 |   const r = (await (await fetch(`${PER}/?token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account.toBase58(), { encoding: "base64", commitment: "confirmed" }] }) })).json()) as { result?: { value: unknown } };
  147 |   return r.result?.value ?? null;
  148 | }
  149 | 
  150 | const roundIdOf = async (a: Actor) => (await a.page.locator(".play-head .k").first().textContent())!.replace(/\D+/g, "");
  151 | const pairOf = (a: Actor) => a.page.locator(".play-head .kv").filter({ hasText: "Pair" }).locator(".v").textContent();
  152 | const seqOf = async (a: Actor) => Number(((await a.page.locator(".board-caption .num").first().textContent().catch(() => "")) ?? "").match(/seq (\d+)/)?.[1] ?? NaN);
  153 | 
  154 | async function tapCells(a: Actor, cells: number[], tool: "market" | "extra" = "market") {
  155 |   await a.page.getByRole("group", { name: "Marker type" }).getByRole("button", { name: tool === "market" ? "Market shot" : "Extra (mining)" }).click();
  156 |   for (const c of cells) {
  157 |     const cell = a.page.locator(`[data-cell="${c}"]`);
  158 |     if (a.vp.startsWith("desktop")) await cell.click();
  159 |     else await cell.tap();
  160 |   }
  161 | }
  162 | 
  163 | const stack = (...args: string[]) => execFileSync(STACK, args, { encoding: "utf8", timeout: 120_000 });
  164 | 
  165 | test.describe.configure({ mode: "serial" });
  166 | 
  167 | test("routes: every route renders and survives refresh (local combined, three viewports)", async ({ browser }) => {
  168 |   const routes = ["/", "/play", "/how-it-works", "/activity", "/recovery", "/status", "/nope"];
  169 |   const out: Record<string, unknown>[] = [];
  170 |   for (const [n, vp] of Object.entries(VP)) {
  171 |     const ctx = await browser.newContext({ viewport: vp });
  172 |     const page = await ctx.newPage();
  173 |     const errors: string[] = [];
  174 |     page.on("pageerror", (e) => errors.push(e.message));
  175 |     for (const r of routes) {
  176 |       const res = await page.goto(r);
  177 |       expect(res?.status(), r).toBe(200);
  178 |       await expect(page.getByTestId("identity")).toHaveText("Local test · No monetary value");
  179 |       await page.reload();
  180 |       await expect(page.locator("main")).toBeVisible();
  181 |       const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  182 |       expect(overflow, `${r} overflow at ${n}`).toBeLessThanOrEqual(0);
  183 |       await page.screenshot({ path: join(SHOTS, `${n}-${vp.width}x${vp.height}__route${r.replace(/\//g, "_") || "_root"}.png`) });
  184 |       out.push({ viewport: n, route: r, status: res?.status(), overflow });
  185 |     }
  186 |     expect(errors).toEqual([]);
  187 |     await ctx.close();
  188 |   }
  189 |   // The public health path the browser uses (same origin, proxied).
  190 |   const ready = await api<{ ready: boolean; profile: string; program_id: string }>("/v2/health/ready");
  191 |   expect(ready.ready).toBe(true);
  192 |   expect(ready.profile).toBe("production");
  193 |   expect(ready.program_id).toBe(PROGRAM.toBase58());
  194 |   summary.routes = out;
  195 |   summary.health_via_web_origin = ready;
  196 | });
  197 | 
  198 | test("five seats, a sixth player, replay, privacy, lock, payments, faults", async ({ browser }) => {
  199 |   test.setTimeout(2_400_000);
```
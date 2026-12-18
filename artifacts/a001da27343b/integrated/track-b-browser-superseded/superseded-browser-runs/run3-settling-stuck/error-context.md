# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:198:1

# Error details

```
Error: B → results

B → results

expect(received).toMatch(expected)

Expected pattern: /^(results)$/
Received string:  "settling"

Call Log:
- Timeout 600000ms exceeded while waiting on the predicate
```

# Page snapshot

```yaml
- generic [ref=e2]:
  - link "Skip to content" [ref=e3] [cursor=pointer]:
    - /url: "#main"
  - banner [ref=e4]:
    - link "orbshot home" [ref=e5] [cursor=pointer]:
      - /url: /
      - generic [ref=e9]: orbshot.
    - navigation "Main" [ref=e10]:
      - link "Arena" [ref=e11] [cursor=pointer]:
        - /url: ""
      - link "How it works" [ref=e12] [cursor=pointer]:
        - /url: /how-it-works
      - link "Activity" [ref=e13] [cursor=pointer]:
        - /url: /activity
    - generic "Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled." [ref=e14]: Local test · No monetary value
    - 'link "Service status: Operational" [ref=e15] [cursor=pointer]':
      - /url: /status
      - text: Operational
    - generic [ref=e16]:
      - generic "BcGifvfyu4DKMXYovjsQEaDPqNSCYTqVtNAvThdwVqRS" [ref=e17]: BcGi…VqRS · 19.85805448 Local SOL
      - button "Disconnect" [ref=e18] [cursor=pointer]
  - main [ref=e19]:
    - generic [ref=e20]:
      - generic [ref=e21]:
        - generic [ref=e22]:
          - generic [ref=e23]: Round 57
          - generic [ref=e24]: Settling
        - generic [ref=e25]:
          - generic [ref=e26]: Timer
          - generic [ref=e27]: –
        - generic [ref=e28]:
          - generic [ref=e29]: Seats
          - generic [ref=e30]: 1 waiting
        - generic [ref=e31]:
          - generic [ref=e32]: Verified pot
          - generic [ref=e33]: 0.50 Local SOL
        - generic [ref=e34]:
          - generic [ref=e35]: Pair
          - generic [ref=e36]: ETH → · BNB ↑
      - generic [ref=e37]:
        - generic [ref=e38]:
          - 'generic "Vertical axis: BNB, up is positive" [ref=e39]':
            - generic [ref=e40]: BNB ↑
            - generic [ref=e41]: −0.0629%
          - grid "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5." [ref=e43]:
            - row [ref=e44]:
              - gridcell [ref=e45]:
                - 'button "A1: empty" [disabled] [ref=e46]'
              - gridcell [ref=e47]:
                - 'button "A2: extra E1, saved" [disabled] [ref=e48]':
                  - img [aria-hidden]:
                    - generic: E1
              - gridcell [ref=e49]:
                - 'button "A3: extra E2, saved" [disabled] [ref=e50]':
                  - img [aria-hidden]:
                    - generic: E2
              - gridcell [ref=e51]:
                - 'button "A4: extra E3, saved" [disabled] [active] [ref=e52]':
                  - img [aria-hidden]:
                    - generic: E3
              - gridcell [ref=e53]:
                - 'button "A5: empty" [disabled] [ref=e54]'
              - gridcell [ref=e55]:
                - 'button "A6: empty" [disabled] [ref=e56]'
              - gridcell [ref=e57]:
                - 'button "A7: empty" [disabled] [ref=e58]'
              - gridcell [ref=e59]:
                - 'button "A8: empty" [disabled] [ref=e60]'
              - gridcell [ref=e61]:
                - 'button "A9: empty" [disabled] [ref=e62]'
            - row [ref=e63]:
              - gridcell [ref=e64]:
                - 'button "B1: empty" [disabled] [ref=e65]'
              - gridcell [ref=e66]:
                - 'button "B2: empty" [disabled] [ref=e67]'
              - gridcell [ref=e68]:
                - 'button "B3: empty" [disabled] [ref=e69]'
              - gridcell [ref=e70]:
                - 'button "B4: empty" [disabled] [ref=e71]'
              - gridcell [ref=e72]:
                - 'button "B5: empty" [disabled] [ref=e73]'
              - gridcell [ref=e74]:
                - 'button "B6: empty" [disabled] [ref=e75]'
              - gridcell [ref=e76]:
                - 'button "B7: empty" [disabled] [ref=e77]'
              - gridcell [ref=e78]:
                - 'button "B8: empty" [disabled] [ref=e79]'
              - gridcell [ref=e80]:
                - 'button "B9: empty" [disabled] [ref=e81]'
            - row [ref=e82]:
              - gridcell [ref=e83]:
                - 'button "C1: empty" [disabled] [ref=e84]'
              - gridcell [ref=e85]:
                - 'button "C2: empty" [disabled] [ref=e86]'
              - gridcell [ref=e87]:
                - 'button "C3: empty" [disabled] [ref=e88]'
              - gridcell [ref=e89]:
                - 'button "C4: empty" [disabled] [ref=e90]'
              - gridcell [ref=e91]:
                - 'button "C5: empty" [disabled] [ref=e92]'
              - gridcell [ref=e93]:
                - 'button "C6: empty" [disabled] [ref=e94]'
              - gridcell [ref=e95]:
                - 'button "C7: empty" [disabled] [ref=e96]'
              - gridcell [ref=e97]:
                - 'button "C8: empty" [disabled] [ref=e98]'
              - gridcell [ref=e99]:
                - 'button "C9: empty" [disabled] [ref=e100]'
            - row [ref=e101]:
              - gridcell [ref=e102]:
                - 'button "D1: empty" [disabled] [ref=e103]'
              - gridcell [ref=e104]:
                - 'button "D2: empty" [disabled] [ref=e105]'
              - gridcell [ref=e106]:
                - 'button "D3: empty" [disabled] [ref=e107]'
              - gridcell [ref=e108]:
                - 'button "D4: empty" [disabled] [ref=e109]'
              - gridcell [ref=e110]:
                - 'button "D5: empty" [disabled] [ref=e111]'
              - gridcell [ref=e112]:
                - 'button "D6: empty" [disabled] [ref=e113]'
              - gridcell [ref=e114]:
                - 'button "D7: empty" [disabled] [ref=e115]'
              - gridcell [ref=e116]:
                - 'button "D8: empty" [disabled] [ref=e117]'
              - gridcell [ref=e118]:
                - 'button "D9: empty" [disabled] [ref=e119]'
            - row [ref=e120]:
              - gridcell [ref=e121]:
                - 'button "E1: empty" [disabled] [ref=e122]'
              - gridcell [ref=e123]:
                - 'button "E2: empty" [disabled] [ref=e124]'
              - gridcell [ref=e125]:
                - 'button "E3: empty" [disabled] [ref=e126]'
              - gridcell [ref=e127]:
                - 'button "E4: empty" [disabled] [ref=e128]'
              - gridcell [ref=e129]:
                - 'button "E5 (centre): shot 1, saved" [disabled] [ref=e130]':
                  - img [aria-hidden]:
                    - generic: "1"
              - gridcell [ref=e131]:
                - 'button "E6: shot 2, saved" [disabled] [ref=e132]':
                  - img [aria-hidden]:
                    - generic: "2"
              - gridcell [ref=e133]:
                - 'button "E7: empty" [disabled] [ref=e134]'
              - gridcell [ref=e135]:
                - 'button "E8: empty" [disabled] [ref=e136]'
              - gridcell [ref=e137]:
                - 'button "E9: empty" [disabled] [ref=e138]'
            - row [ref=e139]:
              - gridcell [ref=e140]:
                - 'button "F1: empty" [disabled] [ref=e141]'
              - gridcell [ref=e142]:
                - 'button "F2: empty" [disabled] [ref=e143]'
              - gridcell [ref=e144]:
                - 'button "F3: empty" [disabled] [ref=e145]'
              - gridcell [ref=e146]:
                - 'button "F4: empty" [disabled] [ref=e147]'
              - gridcell [ref=e148]:
                - 'button "F5: empty" [disabled] [ref=e149]'
              - gridcell [ref=e150]:
                - 'button "F6: empty" [disabled] [ref=e151]'
              - gridcell [ref=e152]:
                - 'button "F7: empty" [disabled] [ref=e153]'
              - gridcell [ref=e154]:
                - 'button "F8: empty" [disabled] [ref=e155]'
              - gridcell [ref=e156]:
                - 'button "F9: empty" [disabled] [ref=e157]'
            - row [ref=e158]:
              - gridcell [ref=e159]:
                - 'button "G1: empty" [disabled] [ref=e160]'
              - gridcell [ref=e161]:
                - 'button "G2: empty" [disabled] [ref=e162]'
              - gridcell [ref=e163]:
                - 'button "G3: empty" [disabled] [ref=e164]'
              - gridcell [ref=e165]:
                - 'button "G4: empty" [disabled] [ref=e166]'
              - gridcell [ref=e167]:
                - 'button "G5: empty" [disabled] [ref=e168]'
              - gridcell [ref=e169]:
                - 'button "G6: empty" [disabled] [ref=e170]'
              - gridcell [ref=e171]:
                - 'button "G7: empty" [disabled] [ref=e172]'
              - gridcell [ref=e173]:
                - 'button "G8: empty" [disabled] [ref=e174]'
              - gridcell [ref=e175]:
                - 'button "G9: empty" [disabled] [ref=e176]'
            - row [ref=e177]:
              - gridcell [ref=e178]:
                - 'button "H1: empty" [disabled] [ref=e179]'
              - gridcell [ref=e180]:
                - 'button "H2: empty" [disabled] [ref=e181]'
              - gridcell [ref=e182]:
                - 'button "H3: empty" [disabled] [ref=e183]'
              - gridcell [ref=e184]:
                - 'button "H4: empty" [disabled] [ref=e185]'
              - gridcell [ref=e186]:
                - 'button "H5: empty" [disabled] [ref=e187]'
              - gridcell [ref=e188]:
                - 'button "H6: empty" [disabled] [ref=e189]'
              - gridcell [ref=e190]:
                - 'button "H7: empty" [disabled] [ref=e191]'
              - gridcell [ref=e192]:
                - 'button "H8: empty" [disabled] [ref=e193]'
              - gridcell [ref=e194]:
                - 'button "H9: empty" [disabled] [ref=e195]'
            - row [ref=e196]:
              - gridcell [ref=e197]:
                - 'button "I1: empty" [disabled] [ref=e198]'
              - gridcell [ref=e199]:
                - 'button "I2: empty" [disabled] [ref=e200]'
              - gridcell [ref=e201]:
                - 'button "I3: empty" [disabled] [ref=e202]'
              - gridcell [ref=e203]:
                - 'button "I4: empty" [disabled] [ref=e204]'
              - gridcell [ref=e205]:
                - 'button "I5: empty" [disabled] [ref=e206]'
              - gridcell [ref=e207]:
                - 'button "I6: empty" [disabled] [ref=e208]'
              - gridcell [ref=e209]:
                - 'button "I7: empty" [disabled] [ref=e210]'
              - gridcell [ref=e211]:
                - 'button "I8: empty" [disabled] [ref=e212]'
              - gridcell [ref=e213]:
                - 'button "I9: empty" [disabled] [ref=e214]'
          - 'generic "Horizontal axis: ETH, right is positive" [ref=e215]':
            - generic [ref=e216]: ETH →
            - generic [ref=e217]: −0.0498%
        - generic [ref=e218]:
          - generic [ref=e219]: Verified close
          - generic [ref=e220]: seq 983 · opening on chain
      - complementary "Your action" [ref=e221]:
        - generic [ref=e222]: Settling payments.
        - generic [ref=e224]:
          - heading "Settling" [level=2] [ref=e225]
          - paragraph [ref=e226]: Each seat's transfers are settling. No new debit.
        - generic [ref=e227]:
          - heading "Your receipt" [level=2] [ref=e228]
          - generic [ref=e229]:
            - generic [ref=e230]:
              - generic [ref=e231]:
                - generic [ref=e232]: Gross prize
                - generic [ref=e233]: 0.00 Local SOL
              - generic [ref=e234]:
                - generic [ref=e235]: Your net change
                - generic [ref=e236]: −0.10 Local SOL
            - table [ref=e237]:
              - rowgroup [ref=e238]:
                - row [ref=e239]:
                  - rowheader "Entry" [ref=e240]
                  - cell "−0.10" [ref=e241]
                  - cell "paid" [ref=e242]
                - row [ref=e244]:
                  - rowheader "Market payout" [ref=e245]
                  - cell "0.00" [ref=e246]
                  - cell "finalized" [ref=e247]
                - row [ref=e249]:
                  - rowheader "Mining stake used" [ref=e250]
                  - cell "0.00" [ref=e251]
                  - cell "pending" [ref=e252]
                - row [ref=e254]:
                  - rowheader "Unused reserve returned a return of your own reserve, not profit" [ref=e255]:
                    - text: Unused reserve returned
                    - generic [ref=e256]: a return of your own reserve, not profit
                  - cell "0.00" [ref=e257]
                  - cell "pending" [ref=e258]
                - row [ref=e260]:
                  - rowheader "Official SOL return" [ref=e261]
                  - cell "0.00" [ref=e262]
                  - cell "pending" [ref=e263]
                - row [ref=e265]:
                  - rowheader "Setup retained (ORE accounts)" [ref=e266]
                  - cell "0.00" [ref=e267]
                  - cell "locked rent" [ref=e268]
                - row [ref=e270]:
                  - columnheader "Account rent returned to the payer when the round's accounts close" [ref=e271]:
                    - text: Account rent
                    - generic [ref=e272]: returned to the payer when the round's accounts close
                  - cell [ref=e273]
                  - cell "not itemized" [ref=e274]
                - row [ref=e276]:
                  - columnheader "Network fees paid by your wallet; see the transaction" [ref=e277]:
                    - text: Network fees
                    - generic [ref=e278]: paid by your wallet; see the transaction
                  - cell [ref=e279]
                  - cell "not itemized" [ref=e280]
                - row [ref=e282]:
                  - rowheader "Net SOL (excl. rent and fees)" [ref=e283]
                  - cell "−0.10" [ref=e284]
                  - cell [ref=e285]
                - row [ref=e286]:
                  - rowheader "Net ORE" [ref=e287]
                  - cell "0 ORE" [ref=e288]
                  - cell [ref=e289]
                - row [ref=e290]:
                  - rowheader "ORE raw units" [ref=e291]
                  - cell "0 raw units, 11 decimals" [ref=e292]
            - paragraph [ref=e293]:
              - link "Market payment transaction" [ref=e294] [cursor=pointer]:
                - /url: https://explorer.solana.com/tx/db6RQKuqvjUmNGxMWEAHSv4kpdKjoE8voQJX36WxGPGuaBbLjVUNss6UEmvVjwnX1LsVJN47Vb9K29xSi4fRiiw?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899
        - generic "Connection" [ref=e296]:
          - generic [ref=e297]: stream open
          - generic [ref=e298]: market live
          - generic [ref=e299]: slot 28361
  - contentinfo [ref=e300]:
    - generic [ref=e301]: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
    - generic [ref=e302]:
      - link "Recovery" [ref=e303] [cursor=pointer]:
        - /url: /recovery
      - link "Status" [ref=e304] [cursor=pointer]:
        - /url: /status
      - link "How it works" [ref=e305] [cursor=pointer]:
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
> 84  |   await expect.poll(() => phase(a), { timeout, intervals: [200], message: `${a.name} → ${phases.join("|")}` }).toMatch(new RegExp(`^(${phases.join("|")})$`));
      |                                                                                                                ^ Error: B → results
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
  99  |   if (!(await q.isVisible())) await a.page.getByTestId("queue-btn").click({ timeout: 15_000 });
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
```
# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:198:1

# Error details

```
TimeoutError: locator.tap: Timeout 30000ms exceeded.
Call log:
  - waiting for locator('[data-cell="90"]')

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
      - generic "BcGifvfyu4DKMXYovjsQEaDPqNSCYTqVtNAvThdwVqRS" [ref=e17]: BcGi…VqRS · 19.75673648 Local SOL
      - button "Disconnect" [ref=e18] [cursor=pointer]
  - main [ref=e19]:
    - generic [ref=e20]:
      - generic [ref=e21]:
        - generic [ref=e22]:
          - generic [ref=e23]: Round 58
          - generic [ref=e24]: Settling
        - generic [ref=e25]:
          - generic [ref=e26]: Timer
          - generic [ref=e27]: –
        - generic [ref=e28]:
          - generic [ref=e29]: Seats
          - generic [ref=e30]: 0 waiting
        - generic [ref=e31]:
          - generic [ref=e32]: Verified pot
          - generic [ref=e33]: 0.50 Local SOL
        - generic [ref=e34]:
          - generic [ref=e35]: Pair
          - generic [ref=e36]: BTC → · SOL ↑
      - generic [ref=e37]:
        - generic [ref=e38]:
          - generic "Vertical axis" [ref=e39]:
            - generic [ref=e40]: Asset 2 ↑
            - generic [ref=e41]: –
          - grid "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5." [ref=e43]:
            - row [ref=e44]:
              - gridcell [ref=e45]:
                - 'button "A1: empty" [disabled] [ref=e46]'
              - gridcell [ref=e47]:
                - 'button "A2: empty" [disabled] [ref=e48]'
              - gridcell [ref=e49]:
                - 'button "A3: empty" [disabled] [ref=e50]'
              - gridcell [ref=e51]:
                - 'button "A4: empty" [disabled] [active] [ref=e52]'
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
                - 'button "E5 (centre): empty" [disabled] [ref=e130]'
              - gridcell [ref=e131]:
                - 'button "E6: empty" [disabled] [ref=e132]'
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
          - generic "Horizontal axis" [ref=e215]:
            - generic [ref=e216]: Asset 1 →
            - generic [ref=e217]: –
        - generic [ref=e218]: Waiting for the market
      - complementary "Your action" [ref=e220]:
        - generic [ref=e221]: Settling payments.
        - generic [ref=e223]:
          - heading "Settling" [level=2] [ref=e224]
          - paragraph [ref=e225]: Each seat's transfers are settling. No new debit.
        - generic [ref=e226]:
          - heading "Your receipt" [level=2] [ref=e227]
          - generic [ref=e228]:
            - generic [ref=e229]:
              - generic [ref=e230]:
                - generic [ref=e231]: Gross prize
                - generic [ref=e232]: –
              - generic [ref=e233]:
                - generic [ref=e234]: Your net change
                - generic [ref=e235]: –
            - table [ref=e236]:
              - rowgroup [ref=e237]:
                - row [ref=e238]:
                  - rowheader "Entry" [ref=e239]
                  - cell "–" [ref=e240]
                  - cell "paid" [ref=e241]
                - row [ref=e243]:
                  - rowheader "Market payout" [ref=e244]
                  - cell "–" [ref=e245]
                  - cell "unavailable" [ref=e246]
                - row [ref=e248]:
                  - rowheader "Mining stake used" [ref=e249]
                  - cell "–" [ref=e250]
                  - cell "unavailable" [ref=e251]
                - row [ref=e253]:
                  - rowheader "Unused reserve returned a return of your own reserve, not profit" [ref=e254]:
                    - text: Unused reserve returned
                    - generic [ref=e255]: a return of your own reserve, not profit
                  - cell "–" [ref=e256]
                  - cell "unavailable" [ref=e257]
                - row [ref=e259]:
                  - rowheader "Official SOL return" [ref=e260]
                  - cell "–" [ref=e261]
                  - cell "unavailable" [ref=e262]
                - row [ref=e264]:
                  - rowheader "Setup retained (ORE accounts)" [ref=e265]
                  - cell "–" [ref=e266]
                  - cell "locked rent" [ref=e267]
                - row [ref=e269]:
                  - columnheader "Account rent returned to the payer when the round's accounts close" [ref=e270]:
                    - text: Account rent
                    - generic [ref=e271]: returned to the payer when the round's accounts close
                  - cell [ref=e272]
                  - cell "not itemized" [ref=e273]
                - row [ref=e275]:
                  - columnheader "Network fees paid by your wallet; see the transaction" [ref=e276]:
                    - text: Network fees
                    - generic [ref=e277]: paid by your wallet; see the transaction
                  - cell [ref=e278]
                  - cell "not itemized" [ref=e279]
                - row [ref=e281]:
                  - rowheader "Net SOL (excl. rent and fees)" [ref=e282]
                  - cell "–" [ref=e283]
                  - cell [ref=e284]
                - row [ref=e285]:
                  - rowheader "Net ORE" [ref=e286]
                  - cell "–" [ref=e287]
                  - cell [ref=e288]
        - generic "Connection" [ref=e290]:
          - generic [ref=e291]: stream open
          - generic [ref=e292]: market live
          - generic [ref=e293]: slot 29943
  - contentinfo [ref=e294]:
    - generic [ref=e295]: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
    - generic [ref=e296]:
      - link "Recovery" [ref=e297] [cursor=pointer]:
        - /url: /recovery
      - link "Status" [ref=e298] [cursor=pointer]:
        - /url: /status
      - link "How it works" [ref=e299] [cursor=pointer]:
        - /url: /how-it-works
```

# Test source

```ts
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
> 159 |     else await cell.tap();
      |                     ^ TimeoutError: locator.tap: Timeout 30000ms exceeded.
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
  200 |   // Six wallets the batch does not use, plus an observer. Roles A..E and the
  201 |   // sixth wallet F are assigned from the offers the scheduler actually makes.
  202 |   const W6 = [
  203 |     await actor(browser, "w14", "player14", "desktop"),
  204 |     await actor(browser, "w15", "player15", "phone"),
  205 |     await actor(browser, "w16", "player16", "desktop"),
  206 |     await actor(browser, "w17", "player17", "small"),
  207 |     await actor(browser, "w18", "player18", "desktop"),
  208 |     await actor(browser, "w19", "player19", "phone"),
  209 |   ];
  210 |   const O = await actor(browser, "observer", null, "small");
  211 |   for (const a of W6) {
  212 |     await connect(a);
  213 |     // A ticket or offer left from an earlier run would jump the queue: start clean.
  214 |     const decline = a.page.getByTestId("offer").getByRole("button", { name: "Decline" });
  215 |     if (await decline.isVisible().catch(() => false)) await decline.click();
  216 |     const leave = a.page.getByRole("button", { name: "Leave queue" });
  217 |     if (await leave.isVisible().catch(() => false)) {
  218 |       await leave.click();
  219 |       await expect(a.page.getByTestId("queue-btn")).toBeVisible({ timeout: 20_000 });
  220 |     }
  221 |   }
  222 |   const bal0 = Object.fromEntries(await Promise.all(W6.map(async (a) => [a.key, await balance(a.address!)] as const)));
  223 | 
  224 |   // ---------------------------------------------------- group 1 + 6: entry, sixth player, worker restart
  225 |   // Stop the worker (SIGTERM drill), queue six wallets in order, start it: five
  226 |   // get seats, the sixth keeps waiting and is never debited.
  227 |   const stopOut = stack("stop-worker", "TERM");
  228 |   for (const a of W6) await queue(a);
  229 |   const startOut = stack("start-worker");
  230 |   summary.worker_restart = { stop: stopOut.trim(), start: startOut.trim() };
  231 |   await expect.poll(async () => (await Promise.all(W6.map(phase))).filter((p) => p === "offered").length, { timeout: 240_000, intervals: [300] }).toBe(5);
  232 |   await sleep(3_000); // the window is open: no sixth offer may appear
  233 |   const offered = [] as Actor[];
  234 |   let sixth: Actor | null = null;
  235 |   for (const a of W6) ((await phase(a)) === "offered" ? offered.push(a) : (sixth = a));
  236 |   expect(offered.length, "exactly five seats offered").toBe(5);
  237 |   const seatOf = async (a: Actor) => Number(((await a.page.getByTestId("offer").locator("h2").textContent()) ?? "").replace(/\D+/g, ""));
  238 |   const seats = await Promise.all(offered.map(seatOf));
  239 |   const bySeat = offered.map((a, i) => [seats[i]!, a] as const).sort((x, y) => x[0] - y[0]).map(([, a]) => a);
  240 |   const [A, B, C, D, E] = bySeat as [Actor, Actor, Actor, Actor, Actor];
  241 |   const F = sixth! as Actor;
  242 |   [A, B, C, D, E].forEach((a, i) => (a.name = "ABCDE"[i]!));
  243 |   F.name = "F";
  244 |   const P = [A, B, C, D, E];
  245 |   const all = [...P, F];
  246 |   summary.roles = Object.fromEntries(all.map((a) => [a.name, { key: a.key, viewport: a.vp }]));
  247 |   expect(await phase(F), "sixth wallet is not offered a seat").toBe("waiting");
  248 |   await expect(F.page.getByTestId("queue-state")).toBeVisible();
  249 |   await shot(A, "r1-offered");
  250 |   await shot(B, "r1-offered");
  251 |   await shot(F, "r1-sixth-waiting");
  252 |   B.wallet!.rejectNextTx = true;
  253 | 
  254 |   // Consent: B rejects the first prompt (nothing is sent), then signs.
  255 |   const extras: Record<string, number> = { A: 1, B: 3, C: 0, D: 2, E: 1 };
  256 |   const quotes: Record<string, string> = {};
  257 |   await Promise.all(P.map(async (a) => (quotes[a.name] = await signEntry(a, extras[a.name]!))));
  258 |   await expect(B.page.getByText("You rejected the signature. Nothing was sent.")).toBeVisible({ timeout: 15_000 });
  259 |   await shot(B, "r1-rejected-signature");
```
# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:198:1

# Error details

```
Error: expect(locator).toHaveCount(expected) failed

Locator:  getByLabel('Your selected cells').getByText('saved privately')
Expected: 3
Received: 0
Timeout:  12000ms

Call log:
  - Expect "toHaveCount" getByLabel('Your selected cells').getByText('saved privately') with timeout 12000ms
  - waiting for getByLabel('Your selected cells').getByText('saved privately')
    28 × locator resolved to 0 elements
       - unexpected value "0"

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
      - generic "BcGifvfyu4DKMXYovjsQEaDPqNSCYTqVtNAvThdwVqRS" [ref=e17]: BcGi…VqRS · 19.87806448 Local SOL
      - button "Disconnect" [ref=e18] [cursor=pointer]
  - main [ref=e19]:
    - generic [ref=e20]:
      - generic [ref=e21]:
        - generic [ref=e22]:
          - generic [ref=e23]: Round 53
          - generic [ref=e24]: Locked
        - generic [ref=e25]:
          - generic [ref=e26]: Close in
          - generic [ref=e27]: 3.7 s
        - generic [ref=e28]:
          - generic [ref=e29]: Seats
          - generic [ref=e30]: 5 / 5
        - generic [ref=e31]:
          - generic [ref=e32]: Deposits on chain
          - generic [ref=e33]: 0.50 Local SOL
        - generic [ref=e34]:
          - generic [ref=e35]: Pair
          - generic [ref=e36]: DOGE → · XRP ↑
      - generic [ref=e37]:
        - generic [ref=e38]:
          - 'generic "Vertical axis: XRP, up is positive" [ref=e39]':
            - generic [ref=e40]: XRP ↑
            - generic [ref=e41]: −0.0511%
          - grid "9 by 9 board. Rows A to I from top, columns 1 to 9 from left. Centre is E5." [ref=e43]:
            - row [ref=e44]:
              - gridcell [ref=e45]:
                - 'button "A1: empty" [disabled] [ref=e46]'
              - gridcell [ref=e47]:
                - 'button "A2: empty" [disabled] [ref=e48]'
              - gridcell [ref=e49]:
                - 'button "A3: empty" [disabled] [ref=e50]'
              - gridcell [ref=e51]:
                - 'button "A4: empty" [disabled] [ref=e52]'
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
                - 'button "B4: extra E1, sending" [disabled] [active] [ref=e71]':
                  - img [aria-hidden]:
                    - generic: E1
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
                - 'button "D4: shot 1, sending" [disabled] [ref=e109]':
                  - img [aria-hidden]:
                    - generic: "1"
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
                - 'button "F6: shot 2, sending" [disabled] [ref=e151]':
                  - img [aria-hidden]:
                    - generic: "2"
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
          - 'generic "Horizontal axis: DOGE, right is positive" [ref=e215]':
            - generic [ref=e216]: DOGE →
            - generic [ref=e217]: −0.0427%
        - generic [ref=e218]:
          - generic [ref=e219]: Live · opening confirmed on chain
          - generic [ref=e220]: seq 196 · opening on chain
      - complementary "Your action" [ref=e221]:
        - generic [ref=e222]: Choices are locked.
        - generic [ref=e224]:
          - heading "Locked" [level=2] [ref=e225]
          - paragraph [ref=e226]: Choices are frozen. The orb keeps moving until t18. No winner is shown before the verified close.
        - generic [ref=e227]:
          - heading "Your shots" [level=2] [ref=e228]
          - generic [ref=e229]:
            - paragraph [ref=e230]: 0 of 2 market shots left · 0 of 1 extras left
            - list "Your selected cells" [ref=e231]:
              - listitem [ref=e232]:
                - strong [ref=e233]: Shot 1
                - generic [ref=e234]: D4
                - generic [ref=e235]: sending…
              - listitem [ref=e236]:
                - strong [ref=e237]: Shot 2
                - generic [ref=e238]: F6
                - generic [ref=e239]: sending…
              - listitem [ref=e240]:
                - strong [ref=e241]: Extra 1
                - generic [ref=e242]: B4
                - generic [ref=e243]: sending…
            - alert [ref=e244]: "Not saved: failed to get recent blockhash: TypeError: Failed to fetch (revision 1)"
        - generic "Connection" [ref=e246]:
          - generic [ref=e247]: stream open
          - generic [ref=e248]: market live
          - generic [ref=e249]: slot 24337
  - contentinfo [ref=e250]:
    - generic [ref=e251]: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
    - generic [ref=e252]:
      - link "Recovery" [ref=e253] [cursor=pointer]:
        - /url: /recovery
      - link "Status" [ref=e254] [cursor=pointer]:
        - /url: /status
      - link "How it works" [ref=e255] [cursor=pointer]:
        - /url: /how-it-works
```

# Test source

```ts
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
  200 |   // Six wallets the 100-game batch does not use, plus an observer.
  201 |   const A = await actor(browser, "A", "player14", "desktop");
  202 |   const B = await actor(browser, "B", "player15", "phone", { rejectNextTx: true });
  203 |   const C = await actor(browser, "C", "player16", "desktop");
  204 |   const D = await actor(browser, "D", "player17", "small");
  205 |   const E = await actor(browser, "E", "player18", "desktop");
  206 |   const F = await actor(browser, "F", "player19", "phone");
  207 |   const O = await actor(browser, "observer", null, "small");
  208 |   const P = [A, B, C, D, E];
  209 |   const all = [...P, F];
  210 |   for (const a of all) await connect(a);
  211 |   const bal0 = Object.fromEntries(await Promise.all(all.map(async (a) => [a.name, await balance(a.address!)] as const)));
  212 | 
  213 |   // ---------------------------------------------------- group 1 + 6: entry, sixth player, worker restart
  214 |   // Stop the worker (SIGTERM drill), queue six wallets in order, start it: the
  215 |   // first five get seats, the sixth keeps waiting and is never debited.
  216 |   const stopOut = stack("stop-worker", "TERM");
  217 |   for (const a of all) await queue(a);
  218 |   await shot(F, "queued");
  219 |   const startOut = stack("start-worker");
  220 |   summary.worker_restart = { stop: stopOut.trim(), start: startOut.trim() };
  221 |   await Promise.all(P.map((a) => waitPhase(a, ["offered"], 240_000)));
  222 |   await expect(F.page.getByTestId("queue-state")).toBeVisible();
  223 |   expect(await phase(F), "sixth wallet is not offered a seat").toBe("waiting");
  224 |   await shot(A, "r1-offered");
  225 |   await shot(B, "r1-offered");
  226 |   await shot(F, "r1-sixth-waiting");
  227 | 
  228 |   // Consent: B rejects the first prompt (nothing is sent), then signs.
  229 |   const extras: Record<string, number> = { A: 1, B: 3, C: 0, D: 2, E: 1 };
  230 |   const quotes: Record<string, string> = {};
  231 |   await Promise.all(P.map(async (a) => (quotes[a.name] = await signEntry(a, extras[a.name]!))));
  232 |   await expect(B.page.getByText("You rejected the signature. Nothing was sent.")).toBeVisible({ timeout: 15_000 });
  233 |   await shot(B, "r1-rejected-signature");
  234 |   expect(B.wallet!.log.filter((l) => l.kind === "transaction").map((l) => l.decision)).toEqual(["rejected"]);
  235 |   await B.page.getByTestId("sign-entry").click();
  236 |   await Promise.all(P.map((a) => waitPhase(a, ["confirming", "preparing", "picking"], 60_000)));
  237 |   await shot(A, "r1-preparing");
  238 |   await Promise.all(P.map((a) => waitPhase(a, ["picking"], 180_000)));
  239 |   const r1 = await roundIdOf(A);
  240 |   summary.round1 = { round: r1, extras, quotes };
  241 | 
  242 |   // ---------------------------------------------------- group 2: one pair, one stream
  243 |   await waitPhase(O, ["picking", "locked"], 30_000);
  244 |   await expect(O.page.locator(".play")).toHaveAttribute("data-role", "spectator");
  245 |   const pairs = await Promise.all([...P, O].map(pairOf));
  246 |   expect(new Set(pairs).size, `one pair on every page: ${pairs.join(" | ")}`).toBe(1);
  247 |   expect(pairs[0]).toMatch(/→ · .* ↑/);
  248 |   const seqs = await Promise.all([...P, O].map(seqOf));
  249 |   expect(Math.max(...seqs) - Math.min(...seqs), `same price stream (seq ${seqs.join(",")})`).toBeLessThanOrEqual(25);
  250 |   const roundApi = await api<Record<string, unknown>>(`/v2/rounds/${r1}`);
  251 |   summary.round1_pair = { shown: pairs[0], seqs, api_pair: roundApi.pair ?? null };
  252 | 
  253 |   // ---------------------------------------------------- picks (one wallet prompt was the join; none per edit)
  254 |   const prompts0 = Object.fromEntries(P.map((a) => [a.name, a.wallet!.log.length]));
  255 |   const plan: Record<string, { market: number[]; extra: number[] }> = {
  256 |     A: { market: [30, 50], extra: [12] },
  257 |     B: { market: [40, 41], extra: [1, 2, 3] },
  258 |     C: { market: [33, 66], extra: [] },
  259 |     D: { market: [7, 77], extra: [20, 21] },
  260 |     E: { market: [44, 55], extra: [60] },
  261 |   };
  262 |   await Promise.all(P.map(async (a) => {
  263 |     await tapCells(a, plan[a.name]!.market, "market");
  264 |     if (plan[a.name]!.extra.length) await tapCells(a, plan[a.name]!.extra, "extra");
  265 |   }));
> 266 |   for (const a of P) await expect(a.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2 + plan[a.name]!.extra.length, { timeout: 12_000 });
      |                                                                                                          ^ Error: expect(locator).toHaveCount(expected) failed
  267 |   for (const a of P) await shot(a, "r1-picking");
  268 |   await shot(O, "r1-observer-picking");
  269 |   expect(Object.fromEntries(P.map((a) => [a.name, a.wallet!.log.length - prompts0[a.name]!])), "no wallet prompt per edit").toEqual({ A: 0, B: 0, C: 0, D: 0, E: 0 });
  270 | 
  271 |   // ---------------------------------------------------- group 3: privacy
  272 |   expect(await O.page.locator(".cell .mk").count(), "observer sees no picks").toBe(0);
  273 |   const marksOnB = await B.page.locator(".cell .mk").count();
  274 |   expect(marksOnB, "B sees only its own markers").toBe(2 + plan.B!.extra.length);
  275 |   const entries = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  276 |   expect(entries.every((e) => e.market === null), "API withholds cells before the reveal").toBe(true);
  277 |   const roundPda = pdas.round(BigInt(r1));
  278 |   const shotB = pdas.shot(roundPda, new PublicKey(B.address!));
  279 |   const [tokA, tokB] = await Promise.all([perToken(A.key), perToken(B.key)]);
  280 |   const readByA = await perRead(tokA, shotB);
  281 |   const readByB = await perRead(tokB, shotB);
  282 |   expect(readByA, "another player's PER token cannot read B's shot").toBeNull();
  283 |   expect(readByB, "B's own token reads its shot").not.toBeNull();
  284 |   summary.privacy = { observer_marks: 0, b_marks: marksOnB, api_cells_withheld: true, per_read_other: "denied", per_read_owner: "ok", privacy_mode: "emulated (local PER)" };
  285 | 
  286 |   // ---------------------------------------------------- group 4: t12 lock, verified close
  287 |   await waitPhase(A, ["locked"], 30_000);
  288 |   await shot(A, "r1-locked");
  289 |   await A.page.locator('[data-cell="0"]').click({ force: true });
  290 |   await expect(A.page.locator('[data-cell="0"]')).toHaveAttribute("aria-label", /empty/);
  291 |   await Promise.all(P.map((a) => waitPhase(a, ["verifying", "mining", "settling", "results"], 60_000)));
  292 |   await shot(A, "r1-after-lock");
  293 |   await Promise.all(P.map((a) => waitPhase(a, ["results"], 600_000)));
  294 |   for (const a of P) {
  295 |     await expect(a.page.getByTestId("result")).toBeVisible({ timeout: 30_000 });
  296 |     await expect(a.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
  297 |     await shot(a, "r1-results", true);
  298 |   }
  299 |   await waitPhase(O, ["results", "waiting"], 60_000);
  300 |   await shot(O, "r1-observer-results", true);
  301 |   const result1 = await api<Record<string, unknown>>(`/v2/rounds/${r1}/result`);
  302 |   summary.round1_result = result1;
  303 |   summary.round1_receipts = Object.fromEntries(await Promise.all(P.map(async (a) => [a.name, await a.page.getByTestId("receipt").innerText()] as const)));
  304 |   // Once the round is revealed every cell is public.
  305 |   const revealed = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  306 |   expect(revealed.some((e) => e.market !== null), "cells public after the reveal").toBe(true);
  307 |   expect(await balance(F.address!), "the sixth wallet was never debited").toBe(bal0.F);
  308 | 
  309 |   // ---------------------------------------------------- group 5: Play Again → 2 seats (A + the waiting F)
  310 |   await expect(A.page.getByTestId("queue-btn")).toHaveText("Play again (free, new consent)", { timeout: 60_000 });
  311 |   await shot(A, "r1-play-again");
  312 |   for (const a of [B, C, D, E]) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 2_000 }).catch(() => {});
  313 |   await A.page.getByTestId("queue-btn").click();
  314 |   const extras2 = { A: 2, F: 0 };
  315 |   await Promise.all([signEntry(A, extras2.A), signEntry(F, extras2.F)]);
  316 |   await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  317 |   const r2 = await roundIdOf(A);
  318 |   expect(r2).not.toBe(r1);
  319 |   await tapCells(A, [10, 90], "market");
  320 |   await tapCells(A, [11, 12], "extra");
  321 |   await tapCells(F, [45, 46], "market");
  322 |   await expect(F.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 12_000 });
  323 |   // Refresh during picking: the session key goes with the page; owner read-back restores the accepted state.
  324 |   await F.page.reload();
  325 |   await F.page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  326 |   await F.page.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  327 |   await F.page.getByRole("button", { name: /Sign in/ }).click().catch(() => {});
  328 |   const readback = F.page.getByRole("button", { name: /Show my saved shots/ });
  329 |   const gotReadback = await readback.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  330 |   if (gotReadback) {
  331 |     await readback.click();
  332 |     await expect(F.page.getByLabel("Your selected cells").getByText("saved", { exact: false })).toHaveCount(2, { timeout: 15_000 });
  333 |     await shot(F, "r2-refresh-readback");
  334 |   }
  335 |   summary.round2 = { round: r2, extras: extras2, refresh_readback: gotReadback ? "restored" : "phase ended before read-back" };
  336 |   await Promise.all([waitPhase(A, ["results", "cancelled"], 600_000), waitPhase(F, ["results", "cancelled"], 600_000)]);
  337 |   await expect(A.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
  338 |   await shot(A, "r2-results", true);
  339 |   await shot(F, "r2-results", true);
  340 |   summary.round2_result = await api(`/v2/rounds/${r2}/result`);
  341 |   // Replay: the round and proof pages for both finished rounds.
  342 |   for (const r of [r1, r2]) {
  343 |     await A.page.goto(`/rounds/${r}`);
  344 |     await expect(A.page.locator("main")).toContainText(`Round ${r}`, { timeout: 20_000 });
  345 |     await shot(A, `replay-round-${r}`, true);
  346 |     await A.page.goto(`/rounds/${r}/proof`);
  347 |     const proofOrMissing = A.page.getByTestId("proof").or(A.page.getByTestId("round-missing"));
  348 |     await expect(proofOrMissing.first()).toBeVisible({ timeout: 20_000 });
  349 |     (summary.replay ??= {} as Record<string, string>) as Record<string, string>;
  350 |     (summary.replay as Record<string, string>)[r] = (await A.page.getByTestId("proof").isVisible())
  351 |       ? (await A.page.getByTestId("proof").getByText("match", { exact: true }).isVisible().catch(() => false)) ? "proof served, recomputed = on chain" : "proof served"
  352 |       : "archived (round accounts closed)";
  353 |     await shot(A, `replay-proof-${r}`, true);
  354 |   }
  355 |   await A.page.goto("/play");
  356 |   await connect(A);
  357 | 
  358 |   // ---------------------------------------------------- group 6: PER outage while picking, then a VRF stall
  359 |   await queue(A);
  360 |   await queue(F);
  361 |   await Promise.all([signEntry(A, 0), signEntry(F, 0)]);
  362 |   await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  363 |   const r3 = await roundIdOf(A);
  364 |   await tapCells(A, [22], "market");
  365 |   await expect(A.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(1, { timeout: 12_000 });
  366 |   await fault("per_unavailable", 4_000);
```
# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: combined.spec.ts >> five seats, a sixth player, replay, privacy, lock, payments, faults
- Location: e2e/combined.spec.ts:211:1

# Error details

```
Error: expect(locator).toHaveCount(expected) failed

Locator:  getByLabel('Your selected cells').getByText('saved privately')
Expected: 1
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
      - generic "BcGifvfyu4DKMXYovjsQEaDPqNSCYTqVtNAvThdwVqRS" [ref=f5e17]: BcGi…VqRS · 19.584360027 Local SOL
      - button "Disconnect" [ref=f5e18] [cursor=pointer]
  - main [ref=f5e19]:
    - generic [ref=f5e20]:
      - generic [ref=f5e21]:
        - generic [ref=f5e22]:
          - generic [ref=f5e23]: Round 66
          - generic [ref=f5e24]: Verifying
        - generic [ref=f5e25]:
          - generic [ref=f5e26]: Timer
          - generic [ref=f5e27]: –
        - generic [ref=f5e28]:
          - generic [ref=f5e29]: Seats
          - generic [ref=f5e30]: 2 / 5
        - generic [ref=f5e31]:
          - generic [ref=f5e32]: Deposits on chain
          - generic [ref=f5e33]: 0.20 Local SOL
        - generic [ref=f5e34]:
          - generic [ref=f5e35]: Pair
          - generic [ref=f5e36]: BNB → · BTC ↑
      - generic [ref=f5e37]:
        - generic [ref=f5e38]:
          - 'generic "Vertical axis: BTC, up is positive" [ref=f5e39]':
            - generic [ref=f5e40]: BTC ↑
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
                - 'button "C5: shot 1, sending" [disabled] [active] [ref=f5e92]':
                  - img [aria-hidden]:
                    - generic: "1"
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
          - 'generic "Horizontal axis: BNB, right is positive" [ref=f5e215]':
            - generic [ref=f5e216]: BNB →
            - generic [ref=f5e217]: –
        - generic [ref=f5e218]:
          - generic [ref=f5e219]: Market data unavailable
          - generic [ref=f5e220]: seq 310 · opening on chain
      - complementary "Your action" [ref=f5e221]:
        - generic [ref=f5e222]: Verifying the closing prices.
        - generic [ref=f5e224]:
          - heading "Verifying" [level=2] [ref=f5e301]
          - paragraph [ref=f5e226]: The last observation is shown while the closing prices are verified on chain.
          - link "Proof" [ref=f5e302] [cursor=pointer]:
            - /url: /rounds/66/proof
        - generic [ref=f5e303]:
          - heading "Your shots" [level=2] [ref=f5e304]
          - generic [ref=f5e305]:
            - paragraph [ref=f5e306]: 1 of 2 market shots left
            - list "Your selected cells" [ref=f5e307]:
              - listitem [ref=f5e308]:
                - strong [ref=f5e309]: Shot 1
                - generic [ref=f5e310]: C5
                - generic [ref=f5e311]: sending…
            - alert [ref=f5e312]: "Not saved: WrongPhase (revision 1)"
        - generic "Connection" [ref=f5e291]:
          - generic [ref=f5e292]: stream open
          - generic [ref=f5e293]: market live
          - generic [ref=f5e294]: slot 33207
  - contentinfo [ref=f5e295]:
    - generic [ref=f5e296]: Local test · No monetary value. Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.
    - generic [ref=f5e297]:
      - link "Recovery" [ref=f5e298] [cursor=pointer]:
        - /url: /recovery
      - link "Status" [ref=f5e299] [cursor=pointer]:
        - /url: /status
      - link "How it works" [ref=f5e300] [cursor=pointer]:
        - /url: /how-it-works
```

# Test source

```ts
  304 |   }));
  305 |   for (const a of P) await expect(a.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2 + plan[a.name]!.extra.length, { timeout: 12_000 });
  306 |   for (const a of P) await shot(a, "r1-picking");
  307 |   await shot(O, "r1-observer-picking");
  308 |   expect(Object.fromEntries(P.map((a) => [a.name, a.wallet!.log.length - prompts0[a.name]!])), "no wallet prompt per edit").toEqual({ A: 0, B: 0, C: 0, D: 0, E: 0 });
  309 | 
  310 |   // ---------------------------------------------------- group 3: privacy
  311 |   expect(await O.page.locator(".cell .mk").count(), "observer sees no picks").toBe(0);
  312 |   const marksOnB = await B.page.locator(".cell .mk").count();
  313 |   expect(marksOnB, "B sees only its own markers").toBe(2 + plan.B!.extra.length);
  314 |   const entries = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  315 |   expect(entries.every((e) => e.market === null), "API withholds cells before the reveal").toBe(true);
  316 |   const roundPda = pdas.round(BigInt(r1));
  317 |   const shotB = pdas.shot(roundPda, new PublicKey(B.address!));
  318 |   const [tokA, tokB] = await Promise.all([perToken(A.key), perToken(B.key)]);
  319 |   const readByA = await perRead(tokA, shotB);
  320 |   const readByB = await perRead(tokB, shotB);
  321 |   expect(readByA, "another player's PER token cannot read B's shot").toBeNull();
  322 |   expect(readByB, "B's own token reads its shot").not.toBeNull();
  323 |   summary.privacy = { observer_marks: 0, b_marks: marksOnB, api_cells_withheld: true, per_read_other: "denied", per_read_owner: "ok", privacy_mode: "emulated (local PER)" };
  324 | 
  325 |   // ---------------------------------------------------- group 4: t12 lock, verified close
  326 |   await waitPhase(A, ["locked"], 30_000);
  327 |   await shot(A, "r1-locked");
  328 |   await A.page.locator('[data-cell="0"]').click({ force: true });
  329 |   await expect(A.page.locator('[data-cell="0"]')).toHaveAttribute("aria-label", /empty/);
  330 |   await Promise.all(P.map((a) => waitPhase(a, ["verifying", "mining", "settling", "results"], 60_000)));
  331 |   await shot(A, "r1-after-lock");
  332 |   await Promise.all(P.map((a) => waitPhase(a, ["results"], 600_000)));
  333 |   for (const a of P) {
  334 |     await expect(a.page.getByTestId("result")).toBeVisible({ timeout: 30_000 });
  335 |     await expect(a.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
  336 |     await shot(a, "r1-results", true);
  337 |   }
  338 |   await waitPhase(O, ["results", "waiting"], 60_000);
  339 |   await shot(O, "r1-observer-results", true);
  340 |   const result1 = await api<Record<string, unknown>>(`/v2/rounds/${r1}/result`);
  341 |   summary.round1_result = result1;
  342 |   summary.round1_receipts = Object.fromEntries(await Promise.all(P.map(async (a) => [a.name, await a.page.getByTestId("receipt").innerText()] as const)));
  343 |   // Once the round is revealed every cell is public.
  344 |   const revealed = await api<{ market: unknown }[]>(`/v2/rounds/${r1}/entries`);
  345 |   expect(revealed.some((e) => e.market !== null), "cells public after the reveal").toBe(true);
  346 |   expect(await balance(F.address!), "the sixth wallet was never debited").toBe(bal0[F.key]);
  347 | 
  348 |   // ---------------------------------------------------- group 5: Play Again → 2 seats (A + the waiting F)
  349 |   await expect(A.page.getByTestId("queue-btn")).toHaveText("Play again (free, new consent)", { timeout: 60_000 });
  350 |   await shot(A, "r1-play-again");
  351 |   for (const a of [B, C, D, E]) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 2_000 }).catch(() => {});
  352 |   await A.page.getByTestId("queue-btn").click();
  353 |   const extras2 = { A: 2, F: 0 };
  354 |   await Promise.all([signEntry(A, extras2.A), signEntry(F, extras2.F)]);
  355 |   await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  356 |   const r2 = await roundIdOf(A);
  357 |   expect(r2).not.toBe(r1);
  358 |   await tapCells(A, [10, 80], "market");
  359 |   await tapCells(A, [11, 12], "extra");
  360 |   await tapCells(F, [45, 46], "market");
  361 |   await expect(F.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 12_000 });
  362 |   // Refresh during picking: the session key goes with the page; owner read-back restores the accepted state.
  363 |   await F.page.reload();
  364 |   await F.page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  365 |   await F.page.getByRole("dialog").getByRole("button", { name: /Orbshot Test Wallet/ }).click();
  366 |   await F.page.getByRole("button", { name: /Sign in/ }).click().catch(() => {});
  367 |   const readback = F.page.getByRole("button", { name: /Show my saved shots/ });
  368 |   const gotReadback = await readback.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  369 |   if (gotReadback) {
  370 |     await readback.click();
  371 |     await expect(F.page.getByLabel("Your selected cells").getByText("saved", { exact: false })).toHaveCount(2, { timeout: 15_000 });
  372 |     await shot(F, "r2-refresh-readback");
  373 |   }
  374 |   summary.round2 = { round: r2, extras: extras2, refresh_readback: gotReadback ? "restored" : "phase ended before read-back" };
  375 |   await Promise.all([waitPhase(A, ["results", "cancelled"], 600_000), waitPhase(F, ["results", "cancelled"], 600_000)]);
  376 |   await expect(A.page.getByTestId("receipt")).toContainText(/finalized|paid/, { timeout: 180_000 });
  377 |   await shot(A, "r2-results", true);
  378 |   await shot(F, "r2-results", true);
  379 |   summary.round2_result = await api(`/v2/rounds/${r2}/result`);
  380 |   // Replay: the round and proof pages for both finished rounds.
  381 |   for (const r of [r1, r2]) {
  382 |     await A.page.goto(`/rounds/${r}`);
  383 |     await expect(A.page.locator("main")).toContainText(`Round ${r}`, { timeout: 20_000 });
  384 |     await shot(A, `replay-round-${r}`, true);
  385 |     await A.page.goto(`/rounds/${r}/proof`);
  386 |     const proofOrMissing = A.page.getByTestId("proof").or(A.page.getByTestId("round-missing"));
  387 |     await expect(proofOrMissing.first()).toBeVisible({ timeout: 20_000 });
  388 |     (summary.replay ??= {} as Record<string, string>) as Record<string, string>;
  389 |     (summary.replay as Record<string, string>)[r] = (await A.page.getByTestId("proof").isVisible())
  390 |       ? (await A.page.getByTestId("proof").getByText("match", { exact: true }).isVisible().catch(() => false)) ? "proof served, recomputed = on chain" : "proof served"
  391 |       : "archived (round accounts closed)";
  392 |     await shot(A, `replay-proof-${r}`, true);
  393 |   }
  394 |   await A.page.goto("/play");
  395 |   await connect(A);
  396 | 
  397 |   // ---------------------------------------------------- group 6: PER outage while picking, then a VRF stall
  398 |   await queue(A);
  399 |   await queue(F);
  400 |   await Promise.all([signEntry(A, 0), signEntry(F, 0)]);
  401 |   await Promise.all([waitPhase(A, ["picking"], 240_000), waitPhase(F, ["picking"], 240_000)]);
  402 |   const r3 = await roundIdOf(A);
  403 |   await tapCells(A, [22], "market");
> 404 |   await expect(A.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(1, { timeout: 12_000 });
      |                                                                                       ^ Error: expect(locator).toHaveCount(expected) failed
  405 |   await fault("per_unavailable", 4_000);
  406 |   await tapCells(A, [23], "market");
  407 |   await sleep(1_500);
  408 |   await shot(A, "r3-per-outage");
  409 |   const duringOutage = await A.page.getByLabel("Your selected cells").innerText();
  410 |   await sleep(4_000);
  411 |   await tapCells(F, [70, 71], "market");
  412 |   // After the outage the edit path recovers (the app retries or the next edit lands).
  413 |   await expect(F.page.getByLabel("Your selected cells").getByText("saved privately")).toHaveCount(2, { timeout: 12_000 });
  414 |   const afterOutage = await A.page.getByLabel("Your selected cells").innerText();
  415 |   summary.round3 = { round: r3, per_outage_ms: 4000, a_during: duringOutage, a_after: afterOutage, lost_edit_shown: await A.page.getByTestId("lost-edit").isVisible().catch(() => false), edits: (await telemetry(A.page)).snap };
  416 |   await Promise.all([waitPhase(A, ["results", "cancelled"], 600_000), waitPhase(F, ["results", "cancelled"], 600_000)]);
  417 |   await shot(A, "r3-results", true);
  418 |   summary.round3_result = await api(`/v2/rounds/${r3}/result`);
  419 | 
  420 |   // VRF stall: the pair never arrives, preparation expires, the round cancels and refunds.
  421 |   await queue(A);
  422 |   await queue(F);
  423 |   const balBefore4 = { A: await balance(A.address!), F: await balance(F.address!) };
  424 |   await Promise.all([waitPhase(A, ["offered"], 240_000), waitPhase(F, ["offered"], 240_000)]);
  425 |   await fault("vrf_stall", 180_000);
  426 |   await Promise.all([signEntry(A, 1), signEntry(F, 0)]);
  427 |   await Promise.all([waitPhase(A, ["preparing", "picking"], 120_000), waitPhase(F, ["preparing", "picking"], 120_000)]);
  428 |   const r4 = await roundIdOf(A);
  429 |   await Promise.all([waitPhase(A, ["cancelled", "waiting"], 400_000), waitPhase(F, ["cancelled", "waiting"], 400_000)]);
  430 |   await shot(A, "r4-vrf-stall-cancelled", true);
  431 |   await fault("vrf_stall", 0);
  432 |   const res4 = await api<{ kind?: string }>(`/v2/rounds/${r4}/result`);
  433 |   await sleep(20_000); // cleanup returns entry rent to the wallets
  434 |   const balAfter4 = { A: await balance(A.address!), F: await balance(F.address!) };
  435 |   summary.round4 = { round: r4, fault: "vrf_stall", result: res4, cancel_text: await A.page.locator(".rail").innerText().catch(() => null), balance_delta: { A: (balAfter4.A - balBefore4.A).toString(), F: (balAfter4.F - balBefore4.F).toString() } };
  436 | 
  437 |   for (const a of all) await a.page.getByRole("button", { name: "Leave queue" }).click({ timeout: 2_000 }).catch(() => {});
  438 |   summary.wallets = Object.fromEntries(await Promise.all(all.map(async (a) => [a.name, { key: a.key, wallet: a.address, viewport: a.vp, before: bal0[a.key]!.toString(), after: (await balance(a.address!)).toString(), prompts: a.wallet!.log }] as const)));
  439 |   summary.rounds = [r1, r2, r3, r4];
  440 |   for (const a of [...all, O]) await a.ctx.close();
  441 | });
  442 | 
  443 | test.afterEach(async ({}, info) => {
  444 |   if (info.status === info.expectedStatus) return;
  445 |   const dump: Record<string, unknown> = {};
  446 |   for (const a of actors) dump[a.name] = await telemetry(a.page).catch((e) => String(e));
  447 |   writeFileSync(join(OUT, `combined-failure-telemetry-${Date.now()}.json`), JSON.stringify(dump, null, 1));
  448 | });
  449 | 
  450 | test.afterAll(() => {
  451 |   summary.finished = new Date().toISOString();
  452 |   writeFileSync(join(OUT, "combined-summary.json"), JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
  453 | });
  454 | 
```
# ORB-UX-001 v2.0 (step 02): player web app, verification report

| | |
|---|---|
| Code commit | `b1af13a73baf` (branch `m00-baseline-prototypes`, local, not pushed) |
| App | `apps/web`: React 19, TypeScript 5.9, Vite 8, React Router 8 (pnpm workspace) |
| Profile tested | `devnet-lab` (Devnet · Test SOL · Market only); program `5BZGA4YS…PLig`, genesis `EtWTRABZ…ZBG` |
| Services | Local lab API, gateway and worker (`scripts/lab/lab-local.sh`), MagicBlock devnet PER, Pyth Pro |
| Live runs | 2026-12-17, rounds 92–112 on devnet; final passing run rounds **111** and **112** |
| Funds | Devnet test SOL only. Isolated harness keys; 0.6 test SOL moved from the devnet CLI wallet to three of them. No mainnet transaction, no push |

Fixture screenshots are labelled `FIXTURE · <scenario>` on the image itself. Live screenshots are real devnet state.

## Verdict

| # | Requirement (02 §7 and the interaction contract) | Evidence | Result |
|---|---|---|---|
| 1 | Running frontend code in the existing workspace, browser-safe SDK use, no service signer, Pyth key or Node worker in the bundle | `tests/build.log`; bundle scan: 0 hits for API keys, harness keys, fastify, fixtures, test wallet | **PASS** |
| 2 | Separate wallet, data, reducer, rendering and screen layers; no production mock switch | `src/wallet`, `src/data`, `src/state`, `src/components`, `src/routes`. Fixtures load only from the test page `e2e/fixtures/`, never from `index.html` | **PASS** |
| 3 | Route tests: deep links and refresh on all routes at 3 viewports | live test 1: 9 routes × 3 viewports, all 200, the same heading after reload, 0 overflow | **PASS** |
| 4 | Screenshots 1440×900, 390×844, 320×700: idle, picking, lock, stale, combined settlement, results, cancellation | `screenshots/fixtures` (25 states × 3 viewports, FIXTURE-labelled), `screenshots/live` (47 real devnet captures) | **PASS** (the combined settlement states are fixtures only, see 12) |
| 5 | Accessibility checks | axe (WCAG 2.0/2.1 A and AA) on 72 fixture page states: **0 violations** at any severity (`tests/a11y-fixtures.json`) | **PASS** |
| 6 | Keyboard-only flow | Tab into the grid, arrows, Enter or Space to place, explicit select-and-move, refused third shot, remove from the list; Escape closes the wallet dialog and focus returns to the opener | **PASS** |
| 7 | Dual wallets plus an observer | Rounds 111 and 112: two browser wallets, one desktop and one phone, plus an observer at 320 px. The observer never sees a marker, and `/entries` returns `market: null` during picking | **PASS** |
| 8 | Refresh | Round 112: player A reloads mid-picking. The page shows that the session key is gone and offers the owner read-back (one message signature), which restores both shots (C3, G7). A wallet-signed edit is then saved (one prompt) | **PASS** |
| 9 | Expiry | Round 112: a third wallet never answers the transaction prompt. The offer expires, the UI leaves "offered", and the balance change is **0** lamports | **PASS** |
| 10 | Rejected signature | Round 112: player B rejects the first prompt, sees "Nothing was sent", then signs and is seated | **PASS** |
| 11 | Pending transaction | "Confirming" shows the signature and explorer link and never signs again. An uncertain outcome is resolved by RPC and API status. Captured live (`desktop…confirming-or-preparing.png`) | **PASS** |
| 12 | Wrong network | A build pinned to `mainnet-preview` against the devnet API shows "Wrong network" with the genesis mismatch, and Connect is disabled (live test 2) | **PASS** |
| 13 | Paint marker and instrumentation for 03 | `performance.mark("orbshot:paint")`, `data-painted-seq`, `window.__orbshot` (first tick, first paint, edits, joins, stale, fps, API errors), with no keys, tokens or cells | **PASS** |
| 14 | Combined (local) game screens: extras, setup, mining wait, full combined receipt | Fixture screens and tests only. A live local combined stack is step 03 | **NOT RUN live** (fixtures PASS) |
| 15 | Mainnet private preview | Profile exists, read only, and signing is locked by the pin. There is no mainnet data source in this task | **NOT RUN** (by scope) |
| 16 | Round history and proof for finished rounds | The proof was served while the round existed and the recomputed coordinate equals the chain value (round 111). After the idle rent sweep closes a round (about 1 min), the service serves nothing, and the UI says so explicitly | **BLOCKED** (backend, finding 1) |

## Measurements (live, final run, rounds 111 and 112)

| Measure | Value |
|---|---|
| First painted coordinate after t0 (provisional, signed opening) | 243 ms (A, desktop), 243 ms (B, phone), 251 ms (observer, 320 px); round 112: 227 ms (B). A was 4.95 s in round 112 because of the deliberate reload |
| Private edit, PER acknowledgement | A p50 304 / p95 316 ms; B p50 320 / p95 700 ms (round 111), p50 682 / p95 700 ms (round 112). n is small (2–3 edits per player per round), so the p95 for B is above the 500 ms target in this sample |
| Owner-signed edit after refresh | 423 ms (one wallet prompt) |
| Offer: time left when the page saw it (via the `queue.me` stream) | 10.6 s and 10.9 s (round 111), 11.3 s (round 112) of the 15 s window |
| Quote | 2.5–3.4 s; up to 5.6 s in a slow devnet minute (round 108, see finding 2) |
| Offer seen → join confirmed | 5.0 s (A), 5.3 s (B), 7.6 s (B, round 112) |
| Wallet prompts per entry | Exactly one transaction. Sign-in and owner read are separate message signatures (`live-summary.json` → `round1_prompts`) |
| Frame rate (headless Chrome, four pages on one machine) | 43–44 fps during play, 25–26 fps in round 2 with five pages |
| Bundle | 705.5 kB JS (218.8 kB gzip), 14.4 kB CSS |
| Balances (test SOL) | A 0.509748 → 0.307338, B 0.534942 → 0.732532 (B won both two-player rounds; the difference is network fees and locked entry rent) |

## Tests

| Suite | Result |
|---|---|
| `apps/web` unit (vitest): board geometry (4 corners, centre, outer corners, 1-micro precision, off-board), pick rules, phase machine and guards, exact amounts, pinning, market view and watchdog, join review (byte-identical template; tampered debit, round, package, nonce, deadline, rules, session key, admission signer and fee payer all refused) | **40/40** |
| Fixture browser tests (`e2e:fixtures`) | **82/82** |
| Live browser tests (`e2e:live`) | **3/3** (final run, 6.0 min) |
| Workspace (`pnpm -r test`) | **238/238** (contracts 10, sdk 69, scripts 10, cli 9, web 40, gateway 19, api 30, worker 51) |
| `pnpm -r typecheck` | clean |

Earlier live attempts failed and led to fixes in this commit; each is listed under fixes below. The final run passed without retries in the app; the test signs the next offer if one expires.

## Product defects found by the live runs and fixed in `b1af13a`

1. A wallet offered a seat in a round that already existed on chain was shown as a spectator. The offer took priority only after the round branch. Rounds 93–96 were cancelled because no one could sign (no debit).
2. A queue ticket restored from an earlier page kept "waiting" but never renewed its presence, so the scheduler skipped it. The page now sends a heartbeat immediately.
3. A ticket left in "offered" after its offer expired showed neither a join button nor a queue state.
4. Spectators who were signed in had no queue status.
5. The result panel never loaded if the first fetch after finalization failed. Separately, the idle rent sweep closes the round about a minute after results and the page then dropped the result it had shown. The final view is now kept in memory.
6. Shots tapped while the private session was starting stayed "sending…". Errors that mean "not live on the PER yet" (`WrongPhase`, `InvalidExecutionLane`, `InvalidDelegation`) are now retried until the lock instead of 3 s.
7. A signature that arrives after the offer deadline is now discarded unsent.
8. Offers are taken from the private `queue.me` stream (`seat.offered`) and quoted at once. Before this, the 2.5 s poll wasted part of the 15 s window.

## Remaining findings (not fixed here)

1. **Finished rounds disappear from the API (backend).** `/v2/rounds/:id`, `/result`, `/entries`, `/market` and `/proof` read only from chain. The worker's idle rent sweep (`4923e69`) closes finished rounds within about a minute, so `/rounds/:id` and the proof page cannot show them afterwards. Receipts survive because they come from `settlement_components`. Recommendation: serve finalized rounds from the database (`round_results` and the proof archive) after closure. Until then the UI shows an explicit "record not available" page.
2. **The offer window is tight on devnet.** The page sees the offer with about 10.5–11.3 s left. Quoting takes 2.5–3.4 s, and 5.6 s in a slow minute; the user must then review and sign. In round 108 both players' joins were refused with `OFFER_EXPIRED` (nothing debited) and the next offer succeeded. This matches lab finding 5. Recommendations: quote at offer creation server-side, or start the 15 s window when the offer is delivered.
3. **Private record not live on the PER for a whole round.** In earlier run round 107, all 21 of B's edits were refused with `InvalidDelegation` until the lock, so the round was cancelled with two refunds (`tests/earlier-run-105-107-telemetry.json`). The UI showed the unsaved state truthfully. This is lab finding 4 in a worse form, and it needs a delegation-readiness gate before t0 in the worker.
4. **Edit acknowledgement p95** for the phone context was 700 ms in this small sample, against the 500 ms target. In the lab run (2,514 edits) it was 405 ms. The difference is not resolved here; step 03 should measure with volume.
5. **Rent sweep and receipts:** account rent and network fees are labelled "not itemized" on the receipt because the service does not report them per wallet.
6. **Bundle size** is 219 kB gzip in one chunk, mostly `@solana/web3.js`; route-level splitting is possible later.
7. **Grid cell size on phones** is about 36 px at 390 px width, below the 48 px control guideline. Alternatives exist (the move and remove list, keyboard), and one tap places exactly one shot (tested).

## Reproduce

```sh
scripts/lab/lab-local.sh start                       # devnet lab services (chain-pinned)
pnpm install
pnpm --filter @orbshot/web test                      # 40 unit tests
pnpm --filter @orbshot/web typecheck
pnpm --filter @orbshot/web build
ORB_WEB_EVIDENCE=/tmp/web-ev pnpm --filter @orbshot/web e2e:fixtures   # 82 tests, FIXTURE screenshots
ORB_WEB_EVIDENCE=/tmp/web-ev pnpm --filter @orbshot/web e2e:live       # needs funded, allowlisted keys/harness/player{0,1,3}.json
pnpm --filter @orbshot/web dev                       # http://127.0.0.1:5173
```

## Files here

* `screenshots/fixtures/*__viewport.png`: every fixture state at three viewports, plus `__fullpage` desktop receipts and the keyboard state.
* `screenshots/live/*.png`: the final live run (routes, wrong network, queued, offered, confirming, picking, locked, verifying, results, proof, activity, rejected signature, refresh with read-back, offer expired, observer).
* `live-summary.json`: rounds, results as displayed, prompts per wallet, telemetry per page, expiry balance, balances.
* `tests/`: Playwright JSON (fixtures and live), axe and layout JSON, vitest, build, typecheck and workspace test logs, and the earlier run's telemetry (rounds 105–107).

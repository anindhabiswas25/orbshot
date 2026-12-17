# ORB-LAB-001 Phase 1: Devnet Orb Lab, verification report

| | |
|---|---|
| Code commit | `4923e69c61046396ef169d9c13dcd9346091a707` (branch `m00-baseline-prototypes`, local only, not pushed) |
| Cluster | Solana devnet, genesis `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |
| Program | `5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig`, isolated privacy-harness build, ELF sha256 `4bf966a842eeb3d28991c8337e65567d738c63f9440f7f2224a9e40139d1c32f` (130,616 B), reused, not redeployed |
| Private rollup | MagicBlock PER `https://devnet-tee.magicblock.app` |
| Market source | Pyth Pro (Lazer) `fixed_rate@200ms`, signed Solana-format messages |
| Runs | 2026-12-17 03:38 to 05:52 UTC, local services against devnet, no public URL |
| Funds | Devnet test SOL only. No mainnet transaction, no real funds, no push, no production key touched |

## Verdict

| Gate | Requirement | Result | Verdict |
|---|---|---|---|
| L1 | Browser shows a verified-opening point, p95 ≤ 1,000 ms from t0; receipt, render, chain acceptance separate | Paint p95 **626 ms** desktop, 642 ms mobile (worst run); receipt p95 623 ms; the point is a signature-verified Pyth t0 message labelled *provisional*. The same baseline accepted on chain: p50 5.9 s, p95 **9.1 s** | **PASS** for the verified (provisional) point. The chain-accepted point does not meet 1 s (see L1 notes) |
| L2 | Real coordinate change; every point recomputed; players and observer identical per sequence | 403,532 points recomputed, **0 mismatches**; 31,503 sequences seen by two or more clients, **0 differ**; browser display 8,114 checks, 0 mismatches; movement in every live round | **PASS** |
| L3 | Private edit → PER confirmation p95 ≤ 500 ms; paint and read-back separate; lock at t12; privacy | PER acceptance p50 239 ms, p95 **405 ms** (2,514 edits); owner read-back p50 116 ms, p95 154 ms; lock probes 37/37 rejected `PicksLocked` at t_lock; 350 privacy reads, **0 leaks** | **PASS** (optimistic paint: not measurable, no player UI in this phase) |
| L4 | Orientation, verified close, scores, split, refunds, receipts, next offer, two consecutive games | 47/47 finalized rounds: position, scores, winners and payouts recomputed and equal to receipts; 3 ties split; 4/4 cancelled rounds fully refunded; next offer p50 29 s; consecutive finalized games in every run | **PASS** |
| L5 | Faults, source loss, stale, reconnect, expired consent, privacy denial, cleanup, health | All exercised live (table below); five product defects found by the runs and fixed; rent cleanup added and running | **PASS with open findings** (see Remaining blockers and findings) |
| Volume | ≥ 30 completed live windows, ≥ 500 accepted private edits | **51** completed live windows (47 finalized, 4 cancelled with refunds), **2,514** accepted private edits | **PASS** |

`first_pick_readback_ms` (the old 993 ms metric: owner read-back of the first accepted pick) is now **p50 115 ms, p95 160 ms** over 103 player-rounds. It is preserved as its own metric and is not used for L1.

## Measurements (pooled over the six acceptance runs)

Source: [`summary.json`](summary.json) (pooled, plus one row per round), and `metrics.json` per run.

| Measure | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| First point, browser paint after t0 (desktop) | 44 | 293 ms | 626 ms | 659 ms | 672 ms |
| First point, observer receipt after t0 | 51 | 285 ms | 623 ms | 656 ms | 672 ms |
| First point with chain-accepted baseline, observer | 43 | 5,913 ms | 9,105 ms | 9,512 ms | 9,686 ms |
| Private edit, send (session-signed, to PER) | 2,514 | 121 ms | 209 ms | 537 ms | 695 ms |
| Private edit, PER acceptance (send → confirmed) | 2,514 | 239 ms | 405 ms | 668 ms | 1,056 ms |
| Owner read-back of the first pick (`first_pick_readback_ms`) | 103 | 115 ms | 160 ms | | 235 ms |
| Owner read-back, all samples | 655 | 116 ms | 154 ms | | 625 ms |
| Quote `POST /v2/rounds/:id/quote` | 117 | 2,822 ms | 3,007 ms | | 3,954 ms |
| Join `join_round` signed once and confirmed | 117 | 2,721 ms | 3,122 ms | | 5,259 ms |

Per run:

| Run | Windows (live) | Finalized / cancelled | Accepted edits | Edit p95 | Paint p95 desktop / mobile | Chain-accepted p95 |
|---|---|---|---|---|---|---|
| `main` | 40 (35) | 32 / 3 | 1,574 | 389 ms | 627 / 626 ms | 9.2 s |
| `faults` | 6 (5) | 4 / 1 | 294 | 407 ms | 617 / 618 ms | 9.7 s |
| `confirm` | 5 (5) | 5 / 0 | 346 | 432 ms | 642 / 642 ms | 8.1 s |
| `degraded` | 3 (3) | 3 / 0 | 147 | 447 ms | 255 / 262 ms | 6.0 s |
| `mobilefix` | 1 (1) | 1 / 0 | 51 | 297 ms | 236 / 236 ms | 6.7 s |
| `restarts` | 2 (2) | 2 / 0 | 102 | 309 ms | see note | see note |
| `http-baseline` (earlier gateway, separate record) | 3 (3) | 3 / 0 | 142 | 417 ms | – / 3,002 ms | 6.0 s |

Non-live windows in `main` (no round reached t0, recorded, not counted): window 4 (round 33, `PrepExpired` after a dropped `schedule_round`), windows 5 and 6 (harness token expiry), windows 7 and 32 (harness queued the five-seat roster one by one and the worker correctly opened a two-seat round). The `faults` run's window 1 (round 70) is likewise non-live. In `restarts` the mobile tab captured nothing (harness), and the desktop view did.

Clock ([`clock.json`](clock.json)): host NTP synchronised. Devnet block time is −1,481 ms relative to the host clock (±808 ms), PER −472 ms (±620 ms). Block times have 1 s resolution. All latencies above are measured on one host clock (`performance.timeOrigin + now()`) against the round's `t0` second, so these offsets do not enter them. The lock probe uses the PER clock itself.

## L1 notes

* The first point is computed from the signed Pyth Pro message whose timestamp is exactly t0, taken from the stream (`baseline.status = provisional`). The gateway verifies its signature against the Pyth signer before use. It arrives about 280 ms after t0, and the HTTP boundary request is only a fallback at t0 + 700 ms. Ticks before it say `BASELINE_PENDING` with no coordinate.
* When the keeper's `submit_snapshot` lands, the gateway compares the on-chain payload hash with the provisional one. All **55 of 55** live rounds matched byte for byte, and there were **0** `baseline_mismatch` incidents. A mismatch would mark the baseline `mismatch`, open an incident and fail readiness, which stops new offers.
* The chain-accepted point (p95 9.1 s) is bound by devnet: the snapshot can be submitted only after t0, and base-layer confirmation takes 2 to 6 s. Counting only chain-accepted points, L1 would fail. The report treats L1 as met by the cryptographically verified point because §B allows "early cryptographic verification … identified as provisional, with separate latency". The decision is left to the reviewer.
* Earlier record, kept separately: with an HTTP-only boundary fetch (run `http-baseline`, rounds 26 to 28), first receipt was p50 1.8 s, p95 3.0 s. This failed L1 and led to the stream boundary.

## L2 notes

* Every tick of every client (observer, six players, two browser views) was recomputed from its integer prices with `coordinateMicro`: (price − open) × 10⁹ × 10⁶ / (open × step_ppb), truncated toward zero.
* Clients were compared at identical `(round, epoch, sequence)`.
* Movement: 51/51 live rounds show real coordinate change (no flat round). Changes smaller than a cell appear as fractional micro-cells. No drift or interpolation is added.
* Observer before any edit ([`observer-before-edit.json`](observer-before-edit.json), confirmation run): in all 5 rounds the read-only observer received live, moving points before the first PER-accepted private edit. For example, in round 81 the first point arrived at t0 + 389 ms and 28 points (15 distinct coordinates) arrived before the first accepted edit at t0 + 3.39 s.
* 23 of the 30 ordered asset pairs occurred live. All 30 are covered by the deterministic test `packages/sdk/test/v2.market.test.ts`. The 15 stored coordinate vectors are reproduced on this revision (same file).

## L3 notes

* An edit is a `replace_selection` transaction signed by the session key and sent directly to the PER, not through the API. There is 0 wallet prompt per edit. Each entry costs exactly 1 wallet transaction signature (74/74 entries in `main`).
* The read-back uses a PER token signed by the owner wallet, because the session key may write but cannot read. It is reported separately from acceptance.
* Optimistic paint is not measured. Phase 1 has no player UI: the lab page is read-only by design. This belongs to Phase 02.
* Lock: 37 probes, sent once the PER clock reached t_lock, were all rejected with `PicksLocked` in the t_lock second.
* Privacy, checked inside [t0, t_lock) on a live private record: the owner wallet could read (positive control, 34/34 in `main`). The owner's session key, the opponent's wallet and session, the observer, the operator (keeper) and an anonymous reader could not (350 reads, 0 leaks). After t_end the sealed record returns to the base layer and is public by design.
* Rejected edits that were not counted. All come from the record not yet being live on the PER at t0:
  * `InvalidExecutionLane` means the delegated record is not armed on the PER yet: 2 edits in round 46 at t0, and 25 in round 68, where one delegation never landed and the round was cancelled `NotReady` with refunds.
  * `InvalidDelegation` means the permission is not created yet: 32 edits, within t0 to t0 + 2.3 s, in 8 rounds.

## L4 notes

* Orientation is X right and Y up, with the centre cell 40 at (0, 0). Cell centres are ((c mod 9) − 4, 4 − ⌊c/9⌋) × 10⁶ micro-cells. Score is the Manhattan distance to the nearest selected cell, unclipped.
* For 47/47 finalized rounds, the analysis recomputed the following from the on-chain open and close prices and compared them with the program's values and the `/v2/rounds/:id/receipt` components:

  | Recomputed value | Rounds matching |
  |---|---|
  | Close position | 47/47 |
  | Every seat's score | 47/47 |
  | Winner mask | 47/47 |
  | Payouts | 47/47 |

* `VERIFIED_CLOSE` is published only after the on-chain close evidence. Before it, from t_end, the ticks show `VERIFYING_RESULT` frozen at the last observation.
* Ties:
  * Round 31: 2 winners, 0.1 SOL each.
  * Round 51: 2 winners.
  * Round 69: five players, 2 winners, 0.25 SOL each.
* Refunds:
  * Round 34, three seats, one without a shot: the no-shot seat was refunded 0.1 SOL inside a finalized round.
  * Round 35, two seats, one without a shot: cancelled `InsufficientValid`, both refunded.
  * Rounds 32 and 68 (`NotReady`) and round 80 (settle deadline): fully refunded.
  * Round 33 (`PrepExpired`, non-live window): both entries refunded, net cost 0.0012 SOL each (entry rent and fee; the rent is returned by `close_entry`).
* Next offer after a result: p50 29 s, p95 73 to 95 s, including harness rebalance transfers.
* Every multi-window run contains consecutive finalized games (28 consecutive pairs in `main`), and wallets replay through `/v2/arena/replay`.

## Scenarios

| Scenario | Evidence |
|---|---|
| Two-player first round | Round 29 (`main` window 0): finalized, the winner was paid 0.2 SOL, matching the receipt |
| Five-player round | Rounds 69, 81 and 82: five seats, prepared in one keeper step (23 transactions), finalized |
| Sixth waiting wallet | Rounds 69 and 81 (player5) and 82 (player2): queued free, balance change 0. The wallet that waited is seated first next round: round 82 seated player5 and kept player2 waiting |
| No-shot refund | Rounds 34 and 35 (above) |
| Tie | Rounds 31, 51 and 69 |
| Connection loss | Round 38: a player's market stream was dropped at t0 + 4 s and the observer's at t0 + 5 s. Both reconnected with snapshot, sequences identical, round finalized |
| API restart | Round 90: API restarted at t0 + 3 s (2.0 s). The browser went `STALE` → `UNAVAILABLE` → live again (screenshots). 51 edits (PER path independent of the API). Finalized. Round 39 is the earlier attempt, where the harness blocked its own event loop during a 20 s restart: harness artefact, fixed (`c43b2c8`) |
| Replay | Every multi-window run: `replay=true` tickets, consecutive rounds |
| Observer-only sessions | Observer `MarketStreamClient` in every run (no wallet, no token), browser desktop and mobile, CLI `orbshot watch-market` (216 ticks, 0 reconnects, first point 284 ms) |
| Expired consent | Round 40: player5 ignored its offer. No debit, round ran with the other two. Round 70: five real offers expired unused (harness), no debit, cancelled at seal |
| Readiness gating | Round 77: gateway stopped while two wallets queued. Worker reported `MARKET_NOT_READY: gateway status stale`, then `feeds_cold`. No offer during 26 s. Offered after the feeds warmed, finalized |
| Feed stop (gateway running) | Round 86, through the lab relay: pause at t0 + 3.0 s, then `STALE` (`receipt_stale`) at +4.1 s, `UNAVAILABLE` (`feed_timeout`, coordinate withdrawn) at +8.1 s, `LIVE` again at +10.1 s. Phase and clock continued. Finalized, close verified |
| Gateway / source loss | Rounds 78, 87 and 91: the gateway restarted against an unreachable stream. Clients got no tick, and the page watchdog went `STALE` at 1.5 s and `UNAVAILABLE` at 5 s. Then epoch reset, `UNAVAILABLE axis_missing`, `BASELINE_PENDING`, live, close verified |
| Natural stale | Round 89: a real 1.7 s Pyth Pro delivery gap shown as `STALE`, recovered by itself |

## Defects found by the live runs (all fixed, tested and committed)

| Round(s) | Defect | Fix |
|---|---|---|
| 27 | Gateway re-followed a dropped round and published a coordinate from post-boundary prices | Dropped rounds are never re-followed; following after t_end freezes without a coordinate (`3c6e905`) |
| 25 and earlier smoke runs | `init_permission` ran after slower actions, so edits were rejected `InvalidDelegation` | Permission right after delegation, re-step of the preparation chain (`a561089`, `7c72c16`) |
| 32 | A 15 s lease expired during `create_round`. The retry hit a duplicate `arena_rounds` key and wedged the arena; then expired rows collided with live offers | Abandoned row reuse, latest-offer reconcile, 60 s lease released on stop, delayed abandonment (`7c72c16`) |
| 32 | Five-seat delegation split over two batches, and the second missed t0 | Executor concurrency 8 (`7c72c16`) |
| 33 | A dropped `schedule_round` waited out its blockhash (33 s), causing `PrepExpired` | Identical bytes re-sent every 2 s while pending (`7c72c16`) |
| 68 | Preflight `Blockhash not found` (lagging RPC node) was retried only after a backoff, past t0 | Immediate rebuild or identical re-send (`1637e1a`) |
| 80 | A hung RPC status request stalled the worker 2.5 min. The close snapshot had landed, but settlement passed its deadline: cancelled and refunded | 10 s deadline on every worker RPC request (`1ab4e32`) |
| all | Finished rounds were never stepped through their planned close actions, so rent stayed locked (about 0.017 SOL of keeper rent per round) | Idle-time rent sweeper (`4923e69`). Live on devnet 05:56 to 06:16 UTC: 75 rounds (17 to 91) stepped, 540 close transactions, 0 failures. All 75 round accounts verified gone on chain. Keeper 0.211 → 0.750 SOL; entry rent back to the players (lab keys 1.108 → 1.813 SOL) |
| (page) | Mobile 390 px layout overflowed; no client-side indication when ticks stopped | `minmax(0,1fr)`; watchdog plus running clock (`63832ec`) |

Harness defects, which affected only the test driver, were fixed in the lab tooling commits and are listed in the timeline below.

## Remaining blockers and findings

1. **No official ORE on devnet (blocked by design).**
   * Phase 1 runs the market-only harness. There is no mining, no ORE binding and no extras, so `official_round` is the binding high-water mark + 1.
   * Mainnet behaviour (waiting for ORE even when nobody mines) is covered by tests and configuration checks only.
2. **L1 interpretation.** As described above, the chain-accepted baseline is about 6 s at p50 and 9 s at p95 on devnet. If the gate requires chain acceptance within 1 s, it is not achievable on devnet with a post-t0 snapshot.
3. **Expired offers re-queue a present wallet.**
   * This is the designed behaviour in `expireOffers` ("return to the queue at their original place"). A client that keeps its heartbeat but never joins is re-offered every round.
   * Rounds 71 to 75 each created and cancelled a round with five expired offers. That costs keeper transactions but takes no player debit.
   * Recommendation (product decision, not changed here): drop the ticket, or back it off, after one expired offer.
4. **The private record can go live on the PER after t0.** Up to 2.3 s of the 12 s edit window was lost in 9 of 51 rounds (`InvalidExecutionLane`, then `InvalidDelegation`). More preparation slack (`startLead` is 8 s) or delegating earlier would remove it.
5. **Quote latency.** `POST /v2/rounds/:id/quote` takes 2.8 s at p50, and join confirmation another 2.7 s. That is about 6 s of the 15 s offer window before the wallet prompt is answered. The UI should start quoting the moment the offer arrives.
6. **Optimistic paint (L3)** is not measurable until the Phase 02 player UI exists.
7. **Untracked rounds.** Rounds 37 and 63 were played by queued wallets while the harness was between windows. Both finalized with correct payouts, but their windows have no harness record.
8. **Devnet keeper SOL.**
   * The keeper was funded with 0.96 test SOL for this phase. It held 0.21 SOL before the rent sweep and 0.75 SOL after it.
   * The default CLI devnet wallet still holds about 5.3 test SOL.
   * No further funding is needed for review.
9. **`init_permission` retries.** The worker's permission check reports `false` for a just-created permission, so `per:init_permission` is retried in the next pass. This is harmless (idempotent) but wasteful.

## Timeline of code during the runs

All code changes were made locally and committed. The live services were restarted to pick them up, and every restart is logged as a `fault` line in the run's `log.jsonl`.

| UTC | Event |
|---|---|
| 03:38 | `http-baseline` run (rounds 26 to 28, HTTP-only boundary). Stopped |
| 03:45 | `main` starts (36-window plan) with the stream boundary and the permission fixes |
| 03:48 | Gateway restart: drop and late-follow fix |
| 03:54, 03:57, 03:59, 04:03 | Worker restarts: arena row reuse, roster reconcile, concurrency 8 and lease release, re-broadcast |
| 04:01 | Driver restarted at window 5 (token re-login), `--start-index` |
| 05:03 | `main` ends (window 37). Commits `a561089` to `e330ba6`, then the blockhash retry `1637e1a` |
| 05:06 to 05:22 | `faults` run (five-seat, gating, source loss). Then the RPC deadline `1ab4e32` and harness `12cb7dd` |
| 05:24 to 05:35 | `confirm` run on the final product code (except the sweeper) |
| 05:35 to 05:44 | `degraded` (feed stop through the relay, source loss) and `mobilefix` runs, page commit `63832ec`, harness `6a72f89` |
| 05:48 to 05:52 | `restarts` run with asynchronous restarts (`c43b2c8`) |
| 05:56 to 06:16 | Rent sweeper `4923e69` deployed; rounds 17 to 91 closed, rent returned |

## Artifacts

| Item | Location |
|---|---|
| Hashes, schema versions, deployment pin | [`artifacts.json`](artifacts.json) |

Wire format: `market.tick`, schema `orbshot.market.v2` version 1, topic `market:<round_id>`, OpenAPI `2.0.0`, migration `0009_market_v2.sql`.

Signature index:

| File | Contents |
|---|---|
| [`signatures/keeper-and-per.csv`](signatures/keeper-and-per.csv) | Every keeper and PER action of rounds 29 to 91, with status and error |
| [`signatures/joins-and-rebalance.csv`](signatures/joins-and-rebalance.csv) | Wallet `join_round` and harness transfers |
| `<run>/edits.csv` | Every private edit (signature, timing, result; never the selection) |

Traces, sanitized (public market data only):

| Trace | Location |
|---|---|
| Compact observer and browser ticks | `<run>/traces/*.jsonl.gz` |
| Observer before any edit | [`observer-before-edit.json`](observer-before-edit.json) |
| Browser watchdog transitions | `degraded/watchdog-*.json`, `restarts/watchdog-desktop.json` |

Screenshots: [`screenshots/`](screenshots), desktop 1440×900 and mobile 390×844 at dpr 3, headless Chrome 158.

| Screenshot kind | Run |
|---|---|
| Live and verified close | every run |
| `tick-STALE` / `tick-UNAVAILABLE` (feed stop) | `degraded`, round 86 |
| `watchdog-STALE` / `watchdog-UNAVAILABLE` (gateway loss) | `degraded`, round 87 |
| API restart | `restarts`, round 90 |
| Mobile before the layout fix | `main-mobile-*` |
| Mobile after the layout fix | `mobilefix-mobile-*` |

Test report: [`tests/summary.txt`](tests/summary.txt):

* 198 tests in 7 packages, 0 failures, typecheck clean.
* Worker tests: 51, including the new sweep, re-send, blockhash and RPC-deadline tests.
* Production exclusion:
  * [`tests/production-exclusion-docker.log`](tests/production-exclusion-docker.log): the production image prunes lab code, exports and identifiers, and `ORB_PROFILE=lab` alone fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
  * `scripts/test/production-exclusion.test.ts`.

SDK contract for Phase 02: [`sdk-contract.md`](sdk-contract.md).

## Reproduce

The runbook is [`docs/orb-lab-runbook.md`](../../../orb-lab-runbook.md): pins, start (local or Compose `infra/compose/lab.yml`), observe, fund, run, relay, shut down, finish a round, clean up.

```sh
scripts/lab/lab-local.sh start
cd scripts
RUN=../var/lab/runs/main-$(date -u +%Y%m%dT%H%M%SZ)
./node_modules/.bin/tsx src/lab/browser.ts --out $RUN/browser --minutes 150 &
./node_modules/.bin/tsx --env-file=../.env src/lab/run.ts --out $RUN \
  --plan two,two,tie,five6,noshot2,noshot3,drop,apirestart,expire,gating,sourceloss,two,...
./node_modules/.bin/tsx --env-file=../.env src/lab/clock.ts > $RUN/clock.json
./node_modules/.bin/tsx src/lab/analyze.ts --run $RUN --out ../docs/verification/orb-lab/<sha>/main
```

Each run executed here was analysed with the last command into the directory of the same name: `main`, `faults`, `confirm`, `degraded`, `mobilefix`, `restarts` and `http-baseline`. Raw run directories stay in `var/lab/runs/` (gitignored, about 1 GB).

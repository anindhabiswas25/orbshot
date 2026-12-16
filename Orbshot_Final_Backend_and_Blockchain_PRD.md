# Orbshot | Backend services and blockchain PRD

**ORB-ENG-004 · v2.0 · 16 December 2026 · Engineering handoff**  
**Scope** — Solana program, MagicBlock, Pyth, official ORE, backend, data, SDK, CLI, testing and operations.  
**Delivery order** — Finish and prove the system headlessly. Freeze its interfaces. Then start the frontend.  
**Reviewed baseline** — [main at 52a0b0818e5437cbee3007a39aef4761041e4cd5](https://github.com/anindhabiswas25/orbshot/tree/52a0b0818e5437cbee3007a39aef4761041e4cd5).  
**Release status** — Implementation specification. No approval to deploy to mainnet, spend real SOL, move authorities or accept customer funds.

## 1. What the team must deliver

Three to twenty people share one persistent arena. Each buys one round for exactly 0.1 SOL. Two live market returns move an orb on a 9×9 grid. The closest prediction wins the valid entry pool. A player can also authorize a separate mining budget. Their market picks and optional extra cells can map to official ORE tiles. The group sees one final result only after the bound ORE round resolves and all player payments settle. Every replay requires fresh consent.

**What ends a game** — The market closes at 18 seconds. Everyone stays in the same round through the official mining outcome and settlement. The last verified payment or zero-due record completes the financial work. Only then can the arena publish its combined result and offer Play Again. This applies to every seat, including players who chose zero mining. A player can disconnect without losing a payout.

**What blocks delivery** — The combined production program must fit strictly below US$15 of peak deployment funding, including one-time initialization. Cost proof belongs in the backend acceptance package. The existing prototype measurements cannot establish a pass.

A developer must be able to complete this loop, inspect every balance change, recover interrupted rounds and replay the proof using the SDK and CLI alone. No web app, design system, frontend work, fabricated prices, generated players in live rooms, simulated live rewards, new token, sponsor prize pool, asset purchases or trading engine belong in this release.

**Priority order** — Protect funds and private picks, preserve scoring, prove deadlines, then optimize latency and cost. A missed mining opportunity is preferable to exposing funds to the wrong round.

### 1.1 Decisions and defaults

This document supersedes conflicting product behavior in earlier Orbshot PRDs. Retain the existing security, evidence and mainnet safeguards. Treat the following distinction as part of change control.

| Area | Launch rule | Basis |
|---|---|---|
| Arena | One global arena, one active paid round, one waiting queue. A spectator never occupies a seat. | Owner direction |
| Entry | 100,000,000 lamports per seat, zero Orbshot fee. No alternate stakes or second arena. | Owner direction and existing rules |
| Players | 3–20 funded wallets, at least 3 valid market participants to settle competitively. | Existing program |
| Grid | 81 cells, 1–2 distinct market shots included. Up to 3 additional mining-only picks. | Existing rules plus updated design |
| Market clock | 12 seconds for all picks and 6 seconds locked. The 18-second window sits inside the longer official cycle. | Existing market rules retained |
| Replay | Wait for official ORE resolution and full payment reconciliation across the roster. Then offer Play Again and a fresh 15-second signing window when safe. | Owner direction, upper end of 10–15 seconds |
| Queue | Prefer up to 15 returning seats and guarantee up to 5 waiting seats when full. | Proposed launch default. Requires owner confirmation before rules freeze. |
| Mining | Optional. Reserve 0.01 SOL per extra pick and divide that budget over the funded set described in §4. No extras means no mining. | Proposed pricing, replacing prototype slot caps. Confirm before rules freeze. |
| Implementation | Native Rust and Pinocchio for the candidate. Preserve existing Anchor deployment independently. | M00 decision |
| Capital | Strictly below US$15 peak for the complete initial contract deployment and mandatory setup. | Hard constraint at Gate F and Gate M, see §10 |

Defaults above are executable requirements for development. Do not claim owner approval of the proposed pricing, queue, failure policies or numerical test thresholds. Confirm these before locking a release. Any change affecting payouts, time, eligibility or randomness requires a new rule hash, regression vectors and a fresh signing quote.

### 1.2 Repository findings and work remaining

This was a targeted read-only source and artifact review. The public repository was inspected through GitHub. Local Git transport failed certificate validation. No build, audit, live timing run, deployment or transaction was performed for this document. Recheck HEAD and record the diff before implementation.

| Observed location | What exists | Required change |
|---|---|---|
| [Anchor entrypoint](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/programs/orbshot/src/lib.rs) and [math](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/programs/orbshot/src/math.rs) | 26 market/admin handlers, integer scoring, 20-seat bitmap, deterministic dust | Port behavior and tests, retain vector parity. Add separate mining lifecycle. |
| [Rules](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/programs/orbshot/src/rules.rs) | Configurable entry, feeds, steps, timing, hash | Enforce the single launch profile on-chain. Version new encoding separately. |
| [Pinocchio prototype](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/prototypes/pino-proto/src/lib.rs) | Reserves per_tile × slots plus setup, caps to lowest official tile IDs, accepts edits until t_end | Replace all three behaviors. Delegate only private shot state. Keep settlement independent. |
| [API](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/services/api/src/app.ts) | Fastify v1, wallet authentication, market transaction builders, stream, proof endpoints. Join takes round and rules hash. | Add queue, bound quotes, mining, recovery and v2 events. Preserve v1 for old devnet. |
| [Keeper](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/services/worker/src/plan.ts) | Rebuilds actions from chain phase, bitmaps and clocks | Extend planner for ORE, seat windows, recovery, close jobs and reveal barrier. |
| [Orb](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/services/market-gateway/src/orb.ts) | Pyth LIVE, ER INDICATIVE, waits for base opening | Improve opening latency with cryptographically verified evidence. Keep display separate from settlement. |
| [Database](https://github.com/anindhabiswas25/orbshot/tree/52a0b0818e5437cbee3007a39aef4761041e4cd5/migrations) | 0001_init, 0002_api, 0003_rebroadcast | Add forward migrations, indexes, queue, obligations, durable events. |
| [CI run 49639846895](https://github.com/anindhabiswas25/orbshot/actions/runs/49639846895) | GitHub showed the merged main run successful | Preserve it. Add candidate and ORE suites to required checks. This run does not prove the future binary. |

The [M00 report](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/docs/m00-report.md) records 52 Rust tests, 8 mapping tests, 10/10 local harness runs and 95 previous TypeScript tests. It used controlled VRF and entropy inputs in tests. A compiled prototype is separate from production. The [compatibility matrix](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/artifacts/compatibility.json) leaves live VRF fulfillment, private permissions and commit/undelegate open. The [ORE report](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/artifacts/ore-feasibility-report.json) supports a per-wallet program-derived authority locally. The tested source and deployed ORE binaries differ. Pin and monitor the approved deployed version.

## 2. One arena, two clocks and one queue

### 2.1 Scheduling policy

**The 18 seconds measure the prediction game. The time between games depends on ORE.** Read the official board, config, current slot and actual round ID. The repository snapshot observed 300 mining slots and 60 intermission slots. At an illustrative 400 ms/slot this gives about 120 + 24 seconds before reset is eligible. The first deployment can start the clock. A board with an unset end slot has no reliable countdown. Wait for an active, finite window before any paid admission. A reset transaction, entropy availability, confirmation and checkpoints can add time. Never hard-code a 144-second settlement promise.

Use one OfficialRoundBinding per eligible ORE round. Enforce uniqueness in the program and DB. Never silently move a signed position into a later ORE round. Under sustained mining the upper planning rate is roughly 25 cycles/hour and 500 seats/hour at full capacity, before missed windows, transaction delays or interruptions. Five new seats per cycle means about 125 admissions/hour under full replay demand. Thirty people ahead can mean more than 14 minutes of waiting.

**Proposed timing strategy** — Keep waiting and readiness collection free. Begin paid admission late enough in the official cycle to shorten the wait after the market closes. Leave enough measured time for the slowest valid path. Starting later moves idle time to the free queue. It cannot increase ORE throughput.

| Stage | Service behavior | On-chain requirement |
|---|---|---|
| Waiting | Watch demand, provider health, ORE window and readiness. Precompute accounts, warm feeds. | No deposit or speculative paid round. |
| Signing | Offer ready seats together for 15 s. Show exact maximum debit and expiry. | Accept only valid seat authorization, correct rules, matching round and unexpired chain time. |
| Preparation | Seal roster, obtain pair VRF, initialize shot records, delegate, grant and verify access. | If funded count <3, prep expires, or readiness fails, cancel and refund. |
| [t0,t0+12) | Allow owner or tightly scoped session to replace picks. Stream signed market data. | Enforce private execution clock and revision ordering. |
| [t0+12,t0+18) | Freeze all picks. Continue live orb. | Reject changes at exactly t12. No public reveal. |
| t18 onward | Verify close, seal and return records, request mapping once after immutable cutoff. | Validate signed market outcome and official binding before deploy. |
| Before ORE end | Submit independent funded positions with bounded concurrency. | Read latest board inside every deployment. Stop at safety cutoff. |
| After ORE end | Wait through intermission, verify official reset for the bound ID and checkpoint every deployed miner. | Record the official outcome, including a supported empty outcome. No timer or operator can declare a winner. |
| Settling | Deliver market payouts, refunds, releases, mining SOL and net ORE. Some transfers can finish earlier. | Verify each seat and record one terminal receipt. Unknown or outstanding amounts block advancement. |
| Results | Publish a single combined summary after finalized evidence. Enable Play Again for everyone together. | Consume completion exactly once. No rollover. A new signature is mandatory. |

Compute the admission budget in slots. Use a conservative observed fast slot duration, measured p99 stage times under 20-wallet load, a retry allowance, and a separately configured guard. Recalculate at offer, seal, schedule, map and deploy.

```text
post_close_seconds = max(p99_market_finalize, p99_mapping_ready)
                   + p99_deploy_entire_20_wallet_batch + retry_allowance
required_slots = ceil((15 + p99_preparation + 18 + post_close_seconds)
                      / fast_slot_seconds) + guard_slots
admit only if end_slot - observed_slot >= required_slots
deploy only if current_slot < end_slot - guard_slots
```

The max assumes independently runnable paths measured together. Include any serial prerequisites in both estimates or use the measured combined path. Include signing confirmation and clock uncertainty. Measure writable-account contention. Use actual remaining work after each stage. Block new paid admission when evidence is missing, the board is stale or the bound round changes. Readiness checks must include Pyth, VRF, PER, RPC consensus, archive, fee payer and keeper health.

**Worked example, no SLA** — On a 120-second mining window, open signing at second 50, close at 65, spend 10 seconds preparing and start at 75. Lock at 87 and close at 93. There are 27 seconds left before ORE ends, including any guard. Earliest nominal reset is at 144. The wait after market close is about 51 seconds plus processing. This example is valid only if measured budgets fit. A 15-second signing window does not imply 15 seconds between games.

**Worked timeline continued** — If reset lands at second 148 and the last payment finalizes at 156, results open at 156. That is 106 seconds from the signing offer and 81 seconds from t0 in this example. A later reset or slower claim moves the result later. If the next board has insufficient time, retain free interest until the next eligible board. Never cut the 15-second offer, shorten the market, overlap paid rounds or bind two games to one ORE ID.

### 2.1.1 What players can do during the wait

| Moment | Observable progress | Financial meaning |
|---|---|---|
| Pick | Follow two live returns. Choose one or two predictions and any authorized extras by t12. Replace a choice through the session. | No extra debit for editing. No advantage in market scoring from buying extras. |
| Lock | Watch the last six seconds. Compare the verified endpoint with the closest shot once scoring is complete. | Display the market share separately as owed or paid. No more picks or top-ups. |
| Mining reveal | Show the 25 mapped cells, each personal match, submitted and landed masks, and remaining official slots. | A match qualifies for deployment. Only accepted stakes are exposed. Show released SOL separately. |
| Official outcome | Show the winning tile when verified, then the checkpoint and transfer counts. | A winning tile alone cannot establish a wallet reward. Zero miners see the public result with zero stake. |
| Combined result | Show distance, tie count, pot share, mining stake used, unused funds returned, net SOL change, net ORE and proof links. | Only settled amounts appear in the final receipt. Play Again starts a new choice, with mining reset to zero. |

All progress comes from chain or authenticated service events. When estimates are unreliable, publish the pending step and last verified slot. Never offer paid retries, accelerated settlement, a fabricated countdown or a bonus for increasing the next stake.

### 2.2 Queue and replay

1. One authenticated ticket per wallet per cluster and arena. Order by database-assigned sequence, with a renewable presence lease. Queueing, spectating and indicating replay interest cost zero. A wallet represents a seat, no claim of unique human identity.
2. Under contention reserve five seats for the oldest ready waiting wallets. Rotate out the longest consecutive returning players first, resolving ties by oldest prior admission then stable wallet bytes. Move displaced replayers who request another turn to the tail. If fewer than five are queued, fill remaining places with ready replayers. Return any surplus to FIFO.
3. At the result, allow replay interest and mining preference changes immediately. Issue spendable quotes only when a safe next window exists. Preserve place through system outages. Show queue position, last refresh, next window estimate and reason for delay. A disconnected player can resume the same ticket with wallet proof.
4. A signed, wallet-bound admission grant or verified roster commitment is mandatory on-chain so direct joins cannot skip the queue. Bind cluster, program, arena, round, wallet, seat, grant nonce, expiry, rules hash and maximum debit. An unaccepted offer expires. Never issue concurrent grants for the same seat. A replacement gets a full signing window only if there is time. Otherwise run short-handed with ≥3 or cancel.
5. A confirmed on-chain entry wins over a late API update. Reconcile before reallocating. No deposit for an expired transaction rejected on-chain. Network fees may still apply. If already accepted and round subsequently cancelled, create refundable entitlements. No full lobby may admit a 21st wallet.
6. With fewer than three ready wallets or no safe official window, wait without funding. When nobody opts in, skip mining transactions and still observe the bound ORE outcome. Preserve withdrawal and payment rights across disconnects. No early exit converts a funded entry into a refund.

## 3. Market specification

Launch registry starts from the six previously certified devnet profiles BTC, ETH, SOL, DOGE, XRP and BNB. Reverify channel, feed IDs, exponents, confidence, update intervals, market access and cell steps for the target cluster. Publish immutable profiles for the next rules version. Never substitute a missing feed in an active round.

- Select two distinct ordered assets with the existing pair algorithm and a dedicated MagicBlock VRF request after the roster is sealed. No operator choice or redraw. Bind request, callback identity, queue, round and purpose. Public Solana account data can expose the pair before t0. Promise secrecy only through roster close unless a separate private reveal path is proven.
- Use exact signed Pyth Pro opening and closing payloads at the canonical boundaries, existing fixed-rate channel and exponent checks. Verify authorized signer and instruction offsets, feed identity, timestamp, confidence, freshness, positive price and magnitude bounds on-chain. Persist accepted payload hashes, proof transactions and rules. No nearby-price substitution or server-selected fallback.
- The gateway may display an independently signature-verified exact t0 payload while chain confirmation is pending under a distinct VERIFIED_STREAM_PENDING_CHAIN status. Compare bytes against on-chain opening. Mismatch triggers pause, alert and proof investigation. Until supported, keep BASELINE_PENDING with no invented coordinate. Mark source age, uncertainty, LIVE, INDICATIVE, STALE, VERIFYING_RESULT and VERIFIED_CLOSE. Never combine sources in one point.
- Use 0-based cells 0–80, center cell 40. For each axis compute truncation toward zero using checked i128 intermediates. Retain original price cap 10^15, absolute return ≤100%, step 5,000–2,000,000 ppb and all original rejection paths. Never clip coordinates for scoring.

```text
axis = trunc((close - open) × 1,000,000,000 × 1,000,000 / (open × step_ppb))
center(c) = ((c % 9 - 4) × 1,000,000, (4 - floor(c/9)) × 1,000,000)
score(wallet) = min over market picks of abs(x - cx) + abs(y - cy)
pool = valid_wallet_count × 100,000,000 lamports
```

Market picks are unique and sorted separately from extras. No sorting across groups. All choices in a wallet are distinct. Different wallets can select the same cells. A valid single shot is sufficient. Lowest score wins. One entitlement per wallet. Divide the pool equally among tied winners and allocate one remaining lamport to each of the earliest winning seat indices until exhausted. A no-shot wallet receives its entry back. If fewer than three valid wallets remain, refund every entry. Missing unreturned private records are unresolved evidence, never automatically a no-shot. Complete recovery or cancel on the immutable settlement deadline. No entry can both win and be refunded.

## 4. Money and ORE integration

### 4.1 Proposed package authorization

One market entry and one optional mining budget are approved afresh per round. The original two shots are included in the entry. When the player opts in, mining on those cells is funded from the same separate budget as the extras. No mining capital is taken from the prize pool. Explain that the two shots have no separate prediction charge and can still consume mining funds.

| Authorized extras k | Maximum distinct cells N | Mining cap B | Allocation per eligible cell | Entry + cap, excluding setup, rent and fees |
|---:|---:|---:|---:|---:|
| 0 | 2 | 0 | 0 | 0.10 SOL |
| 1 | 3 | 10,000,000 lamports | 3,333,333 lamports | 0.11 SOL |
| 2 | 4 | 20,000,000 lamports | 5,000,000 lamports | 0.12 SOL |
| 3 | 5 | 30,000,000 lamports | 6,000,000 lamports | 0.13 SOL |

For k>0, set N=2+k and unit=floor(B/N). Freeze N at signing. A missing pick leaves its share unused. This proposed rule avoids increasing exposure on the remaining picks when a user removes a cell. Return integer dust, including the one lamport for k=1. Test a separate reserve account or wallet payout for dust so the system-owned authority never ends below its rent minimum. Reject extras beyond k. Require both market shots before accepting extras. A player can retain only one market shot, automatically clearing extras in the same revision. No valid shot means release the mining cap. At k=0 no ORE authority funding or setup is allowed.

**Worked receipt** — A first-time player buys two extras, authorizes 0.020 SOL of mining and a separate 0.002276 SOL setup ceiling observed in M00. With 0.1 SOL entry the subtotal is 0.122276 SOL before network fees and any wallet-paid account deposits. Two of four cells map and deploy at 0.005 SOL each. Unused mining principal is 0.010 SOL. If both tiles lose and the observed 89.1% formula applies, the official SOL return is 0.008910 SOL. Total mining-side SOL paid back is 0.018910 SOL. The mining loss is 0.001090 SOL plus actual setup and fees. The market result is independent. If no cell deploys and no miner is created, release the whole 0.020 SOL and unused setup ceiling.

**Three-player example** — A chooses three extras, B chooses two and C chooses none. With three valid entries the pot is 0.3 SOL. If A and C tie for closest, each gets 0.15 SOL, a market gain of 0.05 each before costs. B gets zero from the pot. Suppose only the same single cell maps for A and B. A deploys 0.006 and receives 0.024 unused SOL. B deploys 0.005 and receives 0.015 unused SOL. C risks zero mining SOL even if C selected that cell. Across all players, 0.050 reserved equals 0.039 released plus 0.011 deployed. If the tile wins, use §4.3 for each miner. Neither an equal split nor an ORE award to both is guaranteed. If it loses, record actual recoveries. No market prize funds a mining shortfall.

### 4.2 Account balances and receipts

Quote every amount in integer lamports. Use decimal strings for u64/u128 API values and raw token units with mint decimals. Deduct no undisclosed fees. The one-time setup figure from M00 comprises 2,266,000 lamports of miner-account rent and a 10,000 lamport checkpoint provision. Treat the miner as nonclosable for budgeting until verified otherwise. Re-read miner existence, checkpoint reserve, rent schedule, minimum deployment and token-account requirements per quote. Charge only actual authorized costs. If costs rise above the ceiling, stop before funding or skip deployment and return unused funds. Explain any later replenishment. Record sponsor-funded rent separately with payer identity. A sponsor is optional and receives only their own account deposits.

```text
M = total market entries received
M = prizes paid + refunds paid + outstanding market entitlements
B + setup_cap = unused principal and setup + actual deployment D + actual setup S
mining SOL due = unused principal and setup + actual official SOL recovered X
mining SOL due = wallet mining payments + outstanding mining SOL
net wallet SOL = market paid + mining paid - entry - B - setup_cap
                 - actual wallet fees - wallet rent funded + wallet rent returned
ORE paid = actual net token-account delta after protocol deductions
```

Apply the market identity at resolution. Include escrowed unresolved amounts before resolution. Account for unrelated incoming donations separately and exclude them from prize and return calculations. Treasury access to player balances is prohibited. Each entitlement has a unique claim flag and immutable destination. Reconcile by observed pre/post balance and official position deltas, including automatic SOL return at checkpoint. Do not count a later zero ClaimSOL as a second return. Store gross and net ORE independently from SOL, never as a fabricated SOL profit. Never pre-credit a forecast.

### 4.3 Mapping, deployment and outcomes

1. After t18, bind the sealed selection set and official round to one distinct mapping VRF request. The immutable roster, revisions and sealed selection commitment must be fixed before the draw can influence any choice. Reject stale, substituted and duplicate callbacks. No operator reroll, fallback seed or discretionary tile choice.
2. Promote the existing `prototypes/ore-map` implementation with its independent Python golden vectors. Freeze the exact seed encoding, domain, counter, byte order, unbiased sampling, sentinel and version in the shared specification. Generate one map for everyone with 25 distinct Orbshot cells mapped one-to-one onto IDs 0–24 and 56 unmapped. Publish the proof after cutoff. Every mapping hash must match Rust, CLI, SDK and independent verifier.
3. Calculate the full mask from both groups of authorized picks. Remove prototype lowest-ID truncation. Every mapped pick receives exactly its unit. Unmapped picks and missing cells receive no deployment. Track requested mask, executed mask and actual principal. A mapping hit only creates eligibility.
4. **Proposed cancellation policy** — Wait for valid market finalization before spending mining capital. Mapping may proceed concurrently after seal. If finalization or mapping misses the cutoff, release all undeployed reserves. Never roll to another board. If a transaction outcome is unknown, reconcile before release. A failed or partially completed batch cannot cancel other wallets' confirmed deposits. Never promise a refund of funds already deployed.
5. Use a distinct system-owned authority derived from the player's wallet and the canonical ORE Miner per wallet. Maintain one open mining obligation per wallet across rounds. Enforce this with explicit state and the official checkpoint status. Reconcile unsolicited lamports independently. A nonzero account balance alone cannot establish ownership of a position. Do not pool players under one miner.
6. Require exact ORE board, config, treasury, round, miner, mint, entropy, token and system accounts for the pinned deployment. Validate program data and authority assumptions. Derive masks on-chain. Require the same official round, authorized setup cap and adequate remaining slots. A completed deploy is one-shot. Reject unexpected position, tile or amount changes atomically. A retry after an unknown result must inspect confirmed state first.
7. Return unused principal promptly in a separate idempotent release when final deployment accounting is known. Retain only required position balances. If no deployment was attempted, atomically mark the entry terminal for deployment before releasing. If evidence is ambiguous, wait for board progression and reconciliation. Verify every residual account is zero or rent-exempt.
8. Observe official reset, then checkpoint and reconcile each wallet. Confirmed reset identifies the winning tile. A split tile divides rewards among eligible miners including outsiders. A solo tile can pay one miner. Two Orbshot wallets on the same winning tile can receive different results. Use official values for SOL, ORE, bonus and refining deductions. The observed 99%, 89.1% and 10% rates are regression examples only.
9. Track unrefined balances before and after checkpoint. Prevent claim attribution from absorbing a prior round's unclaimed rewards. If the adapter can only claim aggregate balances, reconcile and clear the prior obligation first or block new mining for that wallet. Credit only the canonical wallet token account. Keep the round receipt available after claims.
10. Run a primary and independent backup checkpoint worker immediately after reset. Read the real closes_at slot. Page on stalled progress and at estimated 6 h, 1 h and 15 min remaining, using actual slot thresholds. An expired checkpoint can forfeit the entire position. Record actual loss, preserve receipts and escalate. Never post a fictitious refund.

### 4.4 Settlement required before replay

A verified market result can be shown and paid immediately. The official reset can be shown when verified. Neither event ends the game. Use one program-enforced completion check for the whole roster. Require a finalized observation of the completion transaction before issuing replay invitations or new grants.

```text
seat_clear = market_paid_or_zero AND unused_and_setup_returned_or_zero
             AND deployment_known AND no_pending_transfer
             AND (proved_no_deploy OR
                  (checkpoint_verified AND mining_sol_paid_or_zero
                   AND net_ore_delivered_or_zero))
normal_complete = market_finalized AND bound_official_outcome_verified
                  AND cleared_bitmap == immutable_funded_bitmap
                  AND outstanding_player_liabilities == 0
                  AND unknown_effects == 0
```

Maintain separate bounded per-seat masks for market, release, deployment resolution, checkpoint, SOL and ORE. A verified instruction marks each bit exactly once. Derive cleared seats from these records. Never let the worker submit a trusted Boolean. Check the full funded roster including refunded seats. Validate the official round PDA, owner, ID and terminal data, retaining proof before source accounts can expire. A later board number alone cannot prove the outcome. Require the same outcome check when no wallet deployed. If the program cannot verify the necessary evidence, block release.

Permissionless keepers execute authorized payments to fixed wallet destinations, including token account creation under an approved cost cap. No user has to be online to complete settlement. CLAIMABLE, SUBMITTED and PAYMENT_PENDING remain open. Confirm actual transfer effects and net token delivery. Zero requires reason and proof. Account housekeeping with no player liability may follow results. A deposit that must remain locked for an external miner must appear as a disclosed setup cost with payer and recovery rights.

**Exception handling** — If no one opts in, all cells miss or all authorized deployments safely skip, mark NO_DEPLOYMENT, return unused funds and still wait for the official result. A stalled reset, a disputed transaction, a failed payment, an unsupported external state or a missing proof moves the arena to RECOVERY. Keep claims, proofs, queue presence and rescue jobs available. Page operations. No paid admission, manual skip, synthetic outcome or timeout-based success. A missed checkpoint with actual loss is an incident requiring documented remediation and reconciliation before resumption.

**Cancellation** — Before any mining deployment, objective cancellation under the signed rules requires proof of no deployment and no uncertain submissions. Refund every entry and all unspent reserves and reconcile all liabilities. Publish CANCELLED only after refunds finalize. This path needs no external outcome and cannot be invoked merely to shorten a wait or undo a valid market. Once any deployment lands, preserve the market decision and finish recovery against the original board. Never refund deployed principal from another player's funds.

## 5. On-chain implementation

### 5.1 Boundaries and ownership

```text
Wallet / headless client → authenticated API → quote and unsigned transaction
Wallet → Solana base → config, arena, roster, escrow, proof, claims
Session signer → MagicBlock private rollup → private selection record only
Pyth signed payloads → gateway for display and base verifier for settlement
MagicBlock VRF → pair callback and independent mapping callback
Worker → permissionless transactions → Orbshot → official ORE via CPI
Chain reader → PostgreSQL projections and outbox → REST, WebSocket, CLI
Proof archive → independent replay and balance reconciliation
```

Only the wallet may authorize funding. Only the approved program rules may direct escrow. The backend can submit permissionless work but has no withdrawal destination discretion. Preserve independent base-only claims even when PER, queue or API is down.

### 5.2 Files and accounts

Introduce `crates/orbshot-spec` as a no_std library for math, versioned rules, pair sampling, map, package terms and accounting. Add `programs/orbshot-core` for the production candidate with `src/lib.rs`, `src/validate.rs`, `src/state/`, `src/ix/`, `src/cpi/`, `idl/` and `tests/`. Keep existing `programs/orbshot` operational on devnet. Treat the prototypes as reference code. Do not deploy them.

Use versioned fixed layouts, checked conversions, explicit tags, reserved bytes and canonical bumps. Freeze seed bytes and account ordering in the IDL and parity vectors. The following logical keys are proposed, scoped by program ID. Use u64 little-endian round IDs, wallet public keys and explicit version constants.

| State / logical seeds | Authoritative fields and lifetime |
|---|---|
| Config / config | Governance, pause flags, admission signer, active rules, next monotonic round ID, allowed external programs. Persistent. |
| Arena / arena + 0 | Active round, binding high-water mark, funded and settlement masks, outstanding totals, official proof reference, result pointer, replay eligibility. Atomic compare-and-set on create and clear. |
| Rules / rules + hash | Immutable profile, policy versions, timing and fees, hashes of registry and adapters. Keep while referenced. |
| Round / round + id | Rules hash, stage, deadlines, ordered assets, VRF request IDs, counts, bitmaps, best score, result, cancellation reason. |
| Vault / vault + round | Market-only lamports, outstanding obligations, recorded rent payer and donation policy. Never delegated. |
| Entry / entry + round + wallet | Seat, wallet, cap, authorized extras, session binding, result, paid flags, rent payer. Unique per wallet. |
| Shot / shot + entry | Private market[2], extra[3], counts, revision, slot/time, authorization and sealed flag. Only this record may be delegated. |
| Evidence / evidence + round + boundary | Verified feed payload digest, normalized values, timestamps, validity metadata and archive link by hash. |
| MiningRound / mining + round | Bound ORE ID, cutoff, request, seed, mapping, digest, deployment and outcome bitmaps. |
| MiningEntry / mine + entry | Budget, setup cap, actual amounts, masks, checkpoint, returned SOL, gross/net tokens, release and claim flags. Never delegated. |
| WalletMiner / wallet-miner + wallet | Open position reference, checkpoint fence, unclaimed token accounting and close eligibility. |
| Authority / ore-auth + wallet | System-owned zero-data signing PDA, separate from market custody. Canonical ORE Miner owned by ORE. |

Preserve separation between different clusters through program IDs, genesis hashes, configs, databases, signing domains and secrets. Never migrate devnet funds or use a devnet identifier as a production authority. Prevent recreation of retired rounds using the monotonic sequence. A receipt must remain recoverable even if an ephemeral account closes.

### 5.3 Instruction contract

Keep all existing handlers or document one-to-one replacements and parity tests for all 26. The names below are logical operations. Freeze numeric discriminators, exact account metas, errors, signer rules and limits in the generated Codama schema before SDK release.

| Operation | Caller and invariant | Required effect |
|---|---|---|
| initialize_config, publish_rules, propose/accept_admin, set_pause, check_rules | Authorized initializer or governance, prospective changes only | Validate profile, retain active-round terms, split pause controls for admissions and new deployments. |
| create_round, join_round, seal_lobby | Valid grant and wallet signature for join, immutable deadlines | Check arena pointer, capacity, quote hash, consent, uniqueness and official binding. Atomic entry, separate reserve, rent and session binding or full rollback. |
| request_pair, consume_vrf, schedule_round | Authorized VRF callback, one request per purpose | Record pair, t0, t_lock, t_end, settlement deadline. Never shift a running game. |
| init_shot, delegate_shot, init_permission, mark_ready | Authorized record path and approved PER | Verify delegation, ACL, wallet/session binding and actual readiness before t0. A mere delegation bitmap is insufficient. |
| replace_selection | Owner or scoped session on PER only | Validate group sizes, expiry, revision = previous+1, distinct cells and half-open time window. Atomic replace. |
| seal_and_return_shot, register_reveal | Keeper or authorized recovery path after t18 | One immutable revision per funded seat. Authenticate returned record and round before registration. |
| submit_snapshot, score_entry, finalize_round | Permissionless, signed oracle proof required | Accept each boundary once. Fold each valid seat once. Seal result, pool, refunds and claim bitmap. |
| cancel_timeout, claim_for | Permissionless after exact state conditions | Cancel by reason and deadline, pay only recorded wallet. Replays never double pay. |
| request_mapping, consume_mapping | After t18 and immutable selections, authenticated callback | Derive the only valid map, bind ORE ID and refuse subsequent draws. |
| deploy_ore, release_unused | Permissionless with validated accounts | Enforce §4 cap and deadline. Record actual deltas. Release only provably unused funds. |
| checkpoint, settle_mining_sol, claim_ore | Direct official checkpoint allowed, wallet-only beneficiary | Recognize pre-existing checkpoint and auto-return. Credit verified deltas once. |
| record_ore_outcome, reconcile_seat | Permissionless with canonical evidence | Authenticate bound result, verify components in §4.4 and update masks, counters and receipt hash once. |
| publish_result, advance_arena | Permissionless on complete proof | Enforce §4.4 or the fully refunded cancellation branch. Retain immutable result pointer and consumed binding. Never clear an unsettled round. |
| close_shot, close_entry, close_vault, close_evidence, close_mining, close_round | Permissionless after dependencies cleared | No open obligations, complete proof data retained, rent to recorded payer. Never require an admin to unlock user funds. |

Every boundary checks ownership, signer, writable flag, account length, version, tag, canonical address, stored bump, parent key, cluster, timing and non-aliasing as applicable. Validate every CPI program and derived account. Reject arbitrary remaining accounts, duplicate seats or masks, unchecked arithmetic, repeated initialization and stale callbacks. Use stable typed errors. Test every financial transition twice and in reordered batches.

**Session rule** — Store the exact session public key or token binding per entry. Require the expected owner, target program, token version, expiry no later than t_end and round-scoped binding. Handle t0 being scheduled after signing by using a fixed proposed schedule in the grant or an entry-bound session with an earlier effective cutoff. If the integration cannot create the approved token within one approval, expose the measured signing sequence before accepting funds. A session may replace private picks only. It cannot join, raise a cap, move SOL, change recipients or replay. Revocation must be tested on the actual PER path.

### 5.4 Independent state machines

- Arena progresses WAITING → OFFERING → PREPARING → PLAYING → LOCKED → VERIFYING → AWAITING_ORE → SETTLING → RESULTS → WAITING. Cancellation uses REFUNDING → CANCELLED → WAITING. PAUSED and RECOVERY preserve the underlying stage, round ID and outstanding work.
- Market progresses OPEN → PREPARING → SCHEDULED → SETTLING → FINALIZED or CANCELLED. Use clock comparisons for phase boundaries even if the worker stops. No transition out of a terminal result.
- Mining progresses DISABLED or RESERVED → MAPPED → SUBMITTED_OFFCHAIN → DEPLOYED → RESET_OBSERVED → CHECKPOINTED → SOL_SETTLED and TOKEN_CLAIMABLE/CLAIMED. Submission is a worker status only. Track release, SOL and token obligations independently. SKIPPED, RELEASED, EXPIRED and RECONCILIATION_REQUIRED require immutable reasons.
- A cancelled or abandoned round can always accept authorized recovery, checkpoint, release and payout instructions. Closing an account cannot erase a claim. All financial obligations must clear before the next paid round.

## 6. Service delivery plan

### 6.1 Worker and indexer

Extend `services/worker/src/plan.ts`, `coordinator.ts`, `actions.ts`, `jobs.ts`, `per.ts`, `evidence.ts`, `tx.ts`, `indexer.ts`, `reconciler.ts`, `archive.ts` and `verify-archive.ts`. Introduce focused queue and mining modules instead of a second scheduler.

| Component | Work and correctness criteria |
|---|---|
| Arena scheduler | Single active leader with DB lease and fencing epoch. Demand-driven rounds, standby roster, offer expiry, idempotent admission, board safety checks, and result barrier. A second worker cannot create a second active round. |
| Evidence keeper | Preconnect to Pyth, fetch at the exact boundary, verify and archive raw accepted bytes, retry identical evidence, detect publication gaps. Never backdate a new price. |
| PER keeper | Reconcile shot location, ACL and readiness, monitor PER/base skew, seal after t18 and return every seat. Never record raw private cells in service logs. |
| Mining planner | Read official board/config/program hash and slots, bind window, map, schedule bounded deployment batches, measure *last* confirmed inclusion. Halt new deployments on incompatible changes. |
| Settlement keeper | Follow reset, checkpoint all wallet positions, release, pay, reclaim rent and reconcile token accounts. Verify every §4.4 component, publish the aggregate result and wait for finality. Independent rescue process reads chain directly and survives DB/API failure. |
| Transaction engine | Key each action by cluster, program, round, operation, seat or batch, revision and official round where applicable. Store signed bytes securely only while needed. Re-broadcast identical bytes until expiry, reconcile signature and state before rebuilding. Never regenerate a wallet signature. |
| Indexer | Persist slot, commitment, signature, instruction index, event index and block identity. Deduplicate, detect gaps, roll back unrooted projections and rebuild from finalized state. Backfill after websocket or RPC loss. |
| Archive | Content-addressed evidence and manifest, independently replicated, hash-checked and restore-tested. Preserve proofs before cleanup. A failed archive must never prevent payout. |

Use bounded exponential backoff with jitter, deadline-aware priorities and dead-letter alerts. Prefer payout recovery and imminent checkpoints over new admissions. Record attempt count, last block height, latest observed effect, error class and next eligible retry. A successful RPC send is not proof of execution.

### 6.2 API and market gateway

Keep `services/api/src/{app,auth,chain,db,stream,views,metrics}.ts` and `services/market-gateway/src/{main,clock,db,orb,publish,pyth,metrics}.ts` as ownership boundaries. Reuse challenge verification with one-use nonce, wallet, origin, chain, expiry and replay protection. Persist idempotency and throttles across replicas. Configure trusted proxy addresses explicitly and ignore untrusted forwarded headers. Limit message sizes, validation cost, concurrent subscriptions and per-wallet/IP operations. Test two clients behind the real TLS proxy.

Stream sequence numbers, server clock, anchor slot, validity, feed time, rules hash and proof references. Detect out-of-order data, source change and publisher outages. Public material excludes private selections and session secrets. Require authenticated, owner-only access for private receipts. Do not send market picks through a general API, public mempool, analytics pipeline or public socket before reveal. Check redistribution rights before enabling spectator price streaming.

### 6.3 Persistence

Extend PostgreSQL with forward-only migrations after 0003. Use NUMERIC(20,0) with explicit unsigned bounds for u64 money and IDs, or bounded BIGINT when the type is proven sufficient. Use time-zone-aware timestamps for operations and chain slots/time for adjudication.

| Proposed migration | Essential constraints |
|---|---|
| 0004_indexes.sql | Index entries(wallet, round_pubkey), existing event round expression and ordered slot lookups. Replace per-row RPC/SQL fetches with batch reads. Capture EXPLAIN ANALYZE. |
| 0005_arena.sql | arena_state with fencing epoch, queue_tickets with active-wallet partial unique key, offers with one active seat per round, quote digests and expiry. Transactionally allocate by sequence. |
| 0006_mining.sql | Unique cluster/program/official round binding, positions keyed by entry, unique active wallet, cap and delta checks, immutable returns, checkpoint deadlines, hashes and receipt references. |
| 0007_reliability.sql | Idempotency records keyed by wallet/operation/key and request digest, leased jobs, transactional outbox, event cursors, proof references, audit events and recovery status. Reuse existing equivalents. |

Forward migrate an anonymized baseline, backfill in batches, compare row counts and ledger totals, then switch readers. Roll back application code via compatible views and feature flags. No destructive rollback of funds history. Rebuild chain projections from RPC and proofs. Restore off-chain queue priority from backed-up sequence and offer journal. Never promote a restored stale offer to a funded seat.

Persist settlement_components keyed by cluster, program, round, wallet and component with amount_due, amount_paid, raw units, reason, evidence slot, transaction and finality. Store the public outcome once per binding, plus a versioned completion snapshot and outbox record. Derive results from finalized state after restart. Replaying a job or chain event cannot reissue money or an invitation.

## 7. Interface freeze for the future frontend

Keep v1 behavior for the separate legacy devnet. Publish a versioned v2 OpenAPI 3.1 contract, JSON Schemas, WebSocket examples, typed SDK and CLI in `packages/contracts`, `packages/sdk` and `packages/cli`. The following are target interfaces. They describe work to implement. No frontend component is in scope.

### 7.1 Required v2 operations

All paths below are under `/v2`. Preserve `/health/live` and `/health/ready`. GETs must document consistency and pagination. Authenticate all personal operations. Request mutation idempotency keys and reject reuse with different input. A quote cannot reserve money.

| Method and path | Required payload or response |
|---|---|
| POST /auth/challenge, /auth/verify, /auth/logout | Existing wallet auth with domain binding, short TTL and revocation. |
| GET /config, /arena | Network and program identity, rules, arena phase, current and next eligibility, server time, deadlines, seat/queue totals, estimated window, mining availability, bound ID, remaining slots, reset evidence, funded/cleared counts, open component counts, settlement phase, replay_allowed, next_offer_at (nullable) and blocking reason. |
| POST /queue, DELETE /queue/me, GET /queue/me | Fund-free join, cancel, ticket rank, presence expiry, offer status, admission reason and estimate confidence. |
| POST /arena/replay, POST /queue/heartbeat | Reject replay until finalized RESULTS or fully refunded CANCELLED. Replay interest for the previous participant and presence refresh. Neither transfers SOL. |
| POST /rounds/{id}/quote | Offer, wallet, extras count, rules hash. Return bound amounts, validity, risk disclosures, source slot and quote hash. |
| POST /tx/join | Quote hash, offer, wallet, session public key and expected rules. Return fully decoded unsigned transaction or disclosed signing bundle, required signatures, expiry and blockhash. |
| GET /transactions/{signature}, GET /rounds/{id}/me | Confirmation state, entry, authorized choices count, current revision and recovery actions. Retrieve private cells directly via owner-authorized SDK/PER read. |
| GET /rounds, /rounds/current, /rounds/{id}, /rounds/{id}/entries | Cursor history, public phase, roster and confirmed totals. Separate deposited total and valid prize pool. |
| GET /rounds/{id}/market, /result, /proof, /mining | Use the same round prefix for all four. Feed quality, scores and ties, complete proof manifest, official ID, release state and outcome. Withhold mapping and shots before reveal. |
| GET /wallets/{wallet}/entries, /rounds/{id}/receipt | Wallet-authenticated history and ledger, including pending obligations and signatures. |
| POST /tx/claim, /tx/cancel-timeout, /tx/checkpoint, /tx/release, /tx/settle-sol, /tx/claim-ore | Build permissionless instructions with immutable user destination. Return already-resolved result on idempotent repeats. CLI also supports these directly. |
| GET /stream | WebSocket subscriptions arena, round, market, queue.me and wallet.me with authenticated private topics, sequence resume and snapshot fallback. |

Example quote excerpt for a first mining activation. Fields in angle brackets are typed placeholders. Validate the complete returned object in contract tests. Cost ceilings are examples and must be populated from cluster reads.

```json
{
  "round_id": "42",
  "official_round_id": "509207",
  "wallet": "<base58>",
  "rules_hash": "<sha256>",
  "offer_id": "<uuid>",
  "quote_hash": "<sha256>",
  "market_entry_lamports": "100000000",
  "extra_picks": 2,
  "max_mining_cells": 4,
  "mining_cap_lamports": "20000000",
  "unit_lamports": "5000000",
  "setup_cap_lamports": "2276000",
  "orbshot_fee_lamports": "0",
  "subtotal_lamports": "122276000",
  "wallet_rent_cap_lamports": "<u64>",
  "wallet_network_fee_cap_lamports": "<u64>",
  "max_wallet_debit_lamports": "<u64>",
  "expires_at_unix_s": "<u64>",
  "deploy_before_slot": "<u64>",
  "mining_policy": "shared-budget-v1"
}
```

The complete quote must additionally bind network genesis, program ID, grant nonce, session scope, seat, fee payer, rent beneficiary and refund policy. Include any session funding as a distinct capped line in the maximum debit. Hash the canonical encoded fields excluding the hash and signatures. Wallet software must compare the decoded transaction with the quote. A changed debit, fee limit, slot binding or recipient invalidates it. Use checked integers, never JS Number for money. A cancelled wallet prompt has no admission effect. Bind the 12/18-second boundaries, 15-second admission period, settlement policy version, official round ID and no-rollover rule in the signed terms.

### 7.2 Event and error behavior

Every durable event carries schema_version, event_id, topic, sequence, round_id, server_time_ms, stage, commitment, source_slot, optional signature and payload. Sequence is monotonically increasing per topic. Retain replayable durable events through reconnect. Coalesce price ticks separately with latest-state recovery. Consumers deduplicate by event_id, detect gaps and request a snapshot. Retract or correct provisional states after fork reconciliation. Emit financial finality only from finalized balances.

- Lifecycle events include queue.updated, seat.offered, seat.expired, entry.confirmed, round.scheduled, market.opened, picks.locked, market.verifying, market.finalized, round.cancelled, arena.results and replay.available. Emit arena.awaiting_ore, arena.settling and settlement.progress before arena.results. Finalized arena.results precedes replay.available. Emit seat.offered only after new eligibility checks. Reject early attempts with SETTLEMENT_PENDING and expose the outstanding step. Preserve free queue access.
- Mining events include ore.bound, mapping.published, mining.deployed, mining.skipped, reserve.released, ore.reset, mining.checkpointed, mining.sol_paid, ore.claimable, ore.paid and recovery.required. Each user-specific event includes immutable paid and outstanding amounts and a reason code.
- SDK returns private selection acknowledgement only after authorized record read confirms the expected revision and exact cell groups. Never broadcast private acknowledgements globally. A timeout means UNKNOWN. Read before submitting a newer revision.
- Stable errors include INVALID_SELECTION, WRONG_NETWORK, QUOTE_CHANGED, OFFER_EXPIRED, LOBBY_FULL, ALREADY_JOINED, SESSION_INVALID, REVISION_CONFLICT, PICKS_LOCKED, BASELINE_PENDING, ORE_WINDOW_UNSAFE, ORE_POSITION_OPEN, PROVIDER_CHANGED, TX_UNKNOWN, PROOF_INCOMPLETE and ALREADY_SETTLED. Map malformed input to 400/422, authentication to 401/403, state conflicts to 409, rate limits to 429 and temporary dependencies to 503. Supply retryability, request ID and recovery action. Never expose internal secrets.
- Headless SDK functions must cover loadArena, queue, quote, verifyJoin, signAndSend, create/revokeSession, replaceSelection, readPrivateRevision, resume, verifyProof, reconcileReceipt, claim and recover. Generate instruction parity fixtures against the candidate. Retain the old SDK entry point for existing devnet clients.

## 8. Failure and recovery obligations

| Scenario | Required behavior | Evidence |
|---|---|---|
| Too few funded seats, invalid readiness or missing pair | Cancel by deadline, return market entry and unspent mining reserve. | Full ledger and cancellation signature |
| Invalid open/close, incomplete reveal or insufficient valid players | Retry permitted proof until deadline, then cancel under declared rules. No initial mining spend on invalid market. | Signed boundary failure, reason, balances |
| No shots by one player | Refund market entry, release unused mining, exclude from valid pot. | Per-entry status and proof |
| VRF late, ORE window changed, hash drift or deployment disabled | Final market outcome remains. Irrevocably skip affected deployments and release unused allocations. Keep recovery enabled. | Board snapshots, refusal reason and refund |
| RPC disconnect or unknown inclusion | Suspend new attempts until signature, account state and expiry reconcile. Never assume a transfer failed. | Retry ledger, one economic effect |
| Some wallet deployments succeed, others miss | Settle confirmed positions individually, return only unspent reserves of others. Publish per-wallet reasons. | Complete set of executed masks |
| Backend crashes after reset | Independent keeper or any caller checkpoints and pays only the recorded wallet. | RPC-only recovery and signatures |
| Pending ORE claim or disconnected owner | Keeper completes delivery without a wallet prompt. Block replay until finalized. No compounding. | Outstanding balance, retry state and delivery transaction |
| External program changed after funding | Stop admissions and unsafe CPI. Preserve existing entitlements, use independently verified recovery route, escalate changes before resuming. | Incident log and compatibility revalidation |
| No checkpoint before expiry | Report actual protocol loss. Pause affected operations and investigate. No fictional compensation. | Official round state and incident report |
| Duplicate join, callback, deployment, claim or close | Reject or return previous result with zero additional money movement. | Before/after balances |
| Queue or database lost | Freeze offers, rebuild funded seats from chain and restore queue journal. Do not reopen paid admission on uncertain state. | Restore drill |
| Donation or low remaining balance | Separate unsolicited funds. Return residual dust safely, never use it as prize or user authorization. | Rent and liability statements |

CLI recovery must support discover, inspect, finish-round, cancel-timeout, register-reveal, score, finalize, claim, release, checkpoint, settle-sol, claim-ore, verify-proof and close-eligible. Provide an RPC-only path where base data suffices and documented direct PER access for records still delegated. Recovery must work with API, DB and ordinary worker stopped. No operator-controlled change of recipient. Preserve signed instruction receipts and transaction links by cluster.

## 9. Reliability, monitoring and security

Measure separately the time from signing to t0, lock to close, close to last deploy, end to reset, reset to last checkpoint, checkpoint to wallet credit, result to next offer and full start-to-start duration. Publish p50/p95/p99, sample counts and missed windows. Page on any early replay, payment mismatch or stalled component. Run an independent chain watcher for the arena pointer and open liabilities. A service outage must never clear the completion check.

- Store ephemeral session secrets only in the player-controlled execution environment. Never collect seed phrases. Use separate scheduler, grant issuer, keeper, sponsor and governance identities. Cap operational balances and alert before fee exhaustion. Never grant the backend program upgrade rights.
- Require independent review of manual Pinocchio checks and external program assumptions. Validate binary hash, deployed slot, program account owner, config version, mint and official layouts. Recheck using redundant RPC reads. A hash watcher has a race with upstream upgrades. Document residual risk and fail closed on drift.
- Bind cluster and program across all data. Separate development, test, candidate devnet and future production secrets and RPC providers. Pin dependencies, lockfiles, toolchain and build flags. CI checks secret scanning, reproducibility, source-to-IDL compatibility, client schema changes and negative cases.
- Expose readiness by capability, including join, verified pricing, private writes, ORE admission, recovery and proof service. Reject paid joins when critical dependencies are unavailable. A price stream failure may degrade display only if signed settlement and fair participation remain intact.
- Monitor queue age and churn, fill ratio, signing expiry, skipped mining windows, time to first coordinate, last accepted revision, clock skew, oracle mismatch, VRF latency, per-seat and full-batch inclusion, confirmations, checkpoint headroom, paid vs owed totals, late refunds, leftover rent, hash drift and archive replication.
- Page immediately on accounting discrepancy, duplicate economic effect, privacy leakage, hash change, missed checkpoint, wrong recipient or proof mismatch. Pause new admissions, preserve logs and proofs, keep verified recovery running, reconcile every affected wallet and require a recorded release decision before resumption.
- Use UTC structured logs correlated by request, cluster, round and signature. Redact private picks, wallet authentication, signed transaction bytes, Pyth credentials and session material. Apply explicit retention and deletion schedules after launch-market review. Test restore from encrypted backups to an isolated DB and proof store.
- Resolve Pyth redistribution rights, MagicBlock availability and regional restrictions, ORE integration terms, real-value contest and consumer-protection obligations in intended launch markets. Do not assume permission or legal clearance from a successful CPI. If a provider blocks a participant, handle the resulting no-shot or cancellation under the published rules.

## 10. Hard deployment ceiling and operating costs

The [M00 cost model](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/artifacts/mainnet-cost-report.json) measured 735,592 bytes for the market-only Anchor program, 418,712 bytes for the Anchor prototype and 56,400 bytes for the Pinocchio prototype. Its 120,000–200,000 byte complete Pinocchio figure is a forecast. Do not budget using a prototype.

- Use 150,000 bytes as an initial optimization milestone. Investigate builds above 180,000 bytes. Keep G2 below 300 KiB and ≤50% of baseline. Reduce further wherever the actual budget requires it. Size alone cannot pass the dollar test.
- Measure the release .so, allocated ProgramData capacity, Program account, temporary buffer, actual transaction count, priority fees, retries and any setup accounts. No unreviewed excess capacity. Record the exact CLI and loader. Query getMinimumBalanceForRentExemption for the actual cluster and byte lengths, including headers. Do not add the RPC's internal account overhead twice.
- Reproduce a fresh deployment on a disposable test environment using the intended loader. Trace sequential balance movements. Loader-v3 can return buffer capital before funding ProgramData. A sum of both full balances is a conservative upper estimate. Record actual minimum starting balance, recoverable capital, outstanding locked rent and nonrefundable fees separately.
- At Gate F, prove the exact production build fits on a disposable environment using current mainnet rent and fee inputs. At Gate M, repeat immediately before any separately authorized spending. Quote SOL in USD at the executable purchase cost. For a USDC route include its USD conversion, fees, slippage and quote expiry. Reject missing, stale or unsupported inputs. Never assume a cheaper future price.
- Include every required new program, buffer, ProgramData allocation, mandatory initialization, signature, priority fee, capped retry, conversion and one-time setup across all payers. Count existing SOL at replacement cost. Splitting programs, paying through a sponsor or planning a later rent refund cannot bypass the ceiling. Exclude customer deposits, game stakes, ongoing infrastructure and independent audit invoices from deployment capital.
- In a separate operating budget report, measure per-round signatures, RPC, VRF, data service charges, checkpoint sponsorship, account creation, keeper costs and residual deposits. Zero platform fees require an identified operating budget. Do not take these costs from escrow. The observed baseline leak is 20,798,275 lamports per full round. Target zero unexplained unreclaimed temporary rent, identify external exceptions with payer and rationale.

### 10.1 Reproducible pass or fail

For each deploy step, record the maximum simultaneous capital needed, including minimum balances and in-transaction ordering. Credit only funds demonstrably reusable by the next step. Track nonrecoverable spending from failed attempts. Do not count the same recovered buffer twice or assume a refund before it arrives. If ordering is uncertain use a conservative upper bound.

```text
peak_lamports = max over steps of (prior unrecovered outflows
                 + additional lamports required at this step)
peak_usd = round_up_to_microdollars(peak_lamports × upper_usd_per_sol / 1e9
                                    + external_usd_costs_not_already_included)
PASS = evidence_complete AND quote_valid AND peak_usd < 15.000000
```

Use integer or exact decimal arithmetic. Example only, at a hypothetical $60/SOL and $0.60 of separate costs, 0.239 SOL needs $14.94 and passes the numerical test. 0.240 SOL needs exactly $15 and fails. Neither example estimates the Orbshot binary. Derive the maximum feasible allocated bytes by searching actual rent quotes and rerunning the deployment trace under the cap. Report the shortfall in bytes and USD.

The release job reads artifacts/mainnet-cost-report.json with candidate SHA, ELF hashes, toolchain and loader versions, payer roles, byte allocations, RPC slots and rent replies, fee limits, transaction trace, prior attempts, conversion source and expiry, gross funding, recoverable rent, net spend, peak USD, remaining headroom and verdict. Missing data yields BLOCKED. Before each retry recheck the full remaining plan plus costs already incurred. Stop if the bound cannot be proven. Never trade away account validation, settlement enforcement, signature checks, independent verification or recovery. Reduce binary and allocation overhead, then rerun parity, timing and cost checks. A passing report alone grants no authority to spend.

## 11. Verification and release gates

### 11.1 Mandatory acceptance matrix

The following are test requirements. Existing evidence may be reused as a comparison only. Publish exact commit, binary hash, configuration hash, cluster, environment, counts, errors, logs and reproducible commands for each run. No test is a pass until evidence exists.

| ID | Exercise | Pass condition |
|---|---|---|
| A01 | 50 ready wallets, simultaneous requests and duplicate tabs | One arena, ≤20 accepted, remaining users queued and uncharged. At least five waiters admitted per full replay cycle when ready, with the proposed policy. |
| A02 | 0, 1, 2, 3, 19, 20 and 21 attempted entrants, late signatures, expiry, leader failover | No double funding. Under-minimum refunds. No 21st seat. Zero paid rounds during 10 min with no demand. |
| A03 | Owner and session edit at t0−1, t0, t12−1, t12, t18 and after return | Only [t0,t12) accepted. Cross-round tokens, wrong owner, extra count, stale revision and duplicate cells rejected. Private state unavailable to observers. |
| A04 | Existing scoring_vectors.json, negative truncation, overflow, tie, no-shot, player permutation | Rust, independent reference and TS agree. All tied, two winners and one valid shot included. |
| A05 | 5 paid, 1 no-shot, 3 winners | 100,000,000 refunded. Prizes 133,333,334 / 133,333,333 / 133,333,333 lamports by winning seat order. Total 500,000,000. |
| A06 | k=0..3, missing picks, no mappings, all map, setup already paid, residual lamport | Exact caps, no unexpected setup, integer dust released, no changes to market score or odds from extras. |
| A07 | Independent Rust/Python/TS mapping, golden vectors and ≥10,000 generated cases | Exactly 25 distinct targets, 56 misses, deterministic masks, conservation of every lamport. |
| A08 | Two wallets share a winning tile, split and solo outcomes, outsider position | Official attribution respected, no double credits. Verify gross reward, refining deduction, net wallet and independent SOL return. |
| A09 | All 20 miners, real-time VRF completion, shared ORE accounts, background chain load | All valid deployments fit measured cutoff under admitted conditions. Failure paths release all provably unused principal. Record first and last landing slot. |
| A10 | Delayed reset, out-of-window deploy, partial deploy, early external checkpoint, auto-return, late expiry | No duplicate SOL claim. Correct result, waiting, recovery or incident status. Checkpoint bypasses backend outage. |
| A11 | Stop API, DB and worker mid-round | CLI plus chain/PER can finish a 3-wallet round, settle or refund each account and verify proofs without application services. |
| A12 | Pyth invalid signature, wrong feed/time, stalled stream, stale ER feed, late reveal | No unverified payout or invented coordinate, deterministic cancel and refund at timeout. |
| A13 | Replay WebSocket from stale cursor, duplicate delivery, chain fork and restore | Finalized balances match canonical chain. No lost durable result or leaked private data. |
| A14 | 30 consecutive market windows, 20-wallet bursts, 100 concurrent spectator connections, proxy test | Proposed targets p95 first verified coordinate ≤1 s, p95 authenticated shot ack ≤500 ms, wallet history p95 ≤100 ms over 10k event rows. Report clock source and regional results. |
| A15 | All final and cancellation paths, including donation, unpaid claims and previous round still open | Protected claims survive cleanup. Zero unexplained balance delta, and zero avoidable leftover rent. |
| A16 | New version, pause, rollback, upstream hash change, two independent RPC endpoints disagree | No new unsafe exposure, verified claims remain available. Operator runbook works. |
| A17 | Full candidate build plus deployment rehearsal | Record ELF, rent, CU and serialized transaction bytes per path, active cluster limits, wallet prompt count, peak and net capital. Budget result explicit. |
| A18 | End-to-end CLI sequence with replay and changed package | One round without mining, one with two extras, one with three extras. One consent per round, no signature for individual moves, no carry-over debit. |
| A19 | Official result known, 19 of 20 wallets paid, last token transfer pending, player disconnected | No results or spendable replay. Keeper finishes delivery. One finalized result and one invitation per eligible wallet, even after restart. |
| A20 | Nobody opts in, all miss, or all deployments safely skipped | Zero unauthorized spend. Full unused returns. Every valid game waits for its bound public result. No fictitious miner or token award. |
| A21 | Delayed reset across several nominal windows, stale RPC, uncertain checkpoint or blocked recipient | One active arena in recovery, no overlapping grants. Rescue resumes original obligations. Clock expiry alone never advances. |
| A22 | Insufficient players before deployment versus partial successful deployment | First path fully refunds before reopening. Second path cannot cancel deployed stakes and must settle against the original official ID. |
| A23 | $14.94, $15.00, overrun, missing quote, expired quote, retry overrun and extra program | Only a fully evidenced combined peak strictly below $15 passes. Gate F and Gate M enforce the same threshold. |
| A24 | Premature direct advance, forged result, duplicate seat credit, replay from old board and stale leader | Program rejects all. Free queue survives. Next valid offer has a fresh nonce, full 15 seconds, no carry-over mining and explicit authorization. |

Measure 30 consecutive eligible cycles with mixed mining packages and a separate no-miner series. Record missed windows and every wait component in §9. Report observed throughput and queue time. Reject any improvement obtained by skipping settlement or charging the next roster early.

### 11.2 Execution order

| Milestone | Engineering work | Exit artifact |
|---|---|---|
| M00 refresh | Reconcile current HEAD, existing audit, rules, artifacts and CI. Review pending product defaults. | Baseline manifest and explicit accepted deviations |
| M01 | Shared spec, dry-run ledger, account loaders, new IDL, CPI adapters and direct MagicBlock proofs on isolated devnet | Compatibility matrix with signatures for VRF, session, PER ACL, delegation, return and Pyth |
| M02 | Port all existing program paths, new group validation, escrow, cancellations, claims and cleanup | Full parity suite, deployment cost and rent report |
| M03 | Implement mining contract paths, independent ledgers and shared completion check, scheduler and recovery. Test both official binaries and current fork. | ORE proof, timing histogram, checkpoint rescue, 20-wallet ledger |
| M04 | API v2, gateway, queue, database, durable stream, SDK/CLI, archive, telemetry and incident drills | Headless end-to-end results, restore evidence and frozen schemas |
| M05 | Repeat validation on the exact release candidate and clear the backend handoff checklist | Signed engineering handoff, known blockers and evidence bundle |
| M06 | Independent audit, governance, verified build, budget sign-off, compliance and authorized launch rehearsal | Separate mainnet decision record |

Run existing commands from a clean checkout with the pinned toolchain and project prerequisites. Inspect the repository scripts for the current TS build commands and record exactly what executes.

```sh
git rev-parse HEAD
cargo test -p orbshot
(cd prototypes && cargo test -p ore-map)
python3 prototypes/reference/mapping_reference.py
N=5 prototypes/scripts/m00-run.sh
python3 prototypes/scripts/m00-artifacts.py
```

These reproduce baseline suites only. Add candidate build, full workspace tests, schema compatibility, migration and headless integration targets to CI. Never overwrite historical baselines silently. Use separate artifact directories per SHA, include checksums and prevent test binaries, deterministic entropy, unverified signatures or source fixtures being used in production.

### 11.3 Gate F — backend complete, frontend may begin

Require all boxes checked against the same candidate. A17 and A23 must demonstrate peak deployment funding strictly below US$15. Missing proof or a failed cap keeps Gate F closed. Gate M repeats the check using fresh inputs.

- [ ] Product rules, queue, timing, charge and cancellation policy are signed off. All program handlers implemented and program/SDK/CLI interfaces frozen.
- [ ] Program logic and services pass A01–A24 including synchronized settlement and the deployment ceiling. All critical correctness failures closed. Baseline and candidate CI checks green.
- [ ] Real devnet proof for MagicBlock VRF callback, private permission and commit/undelegate, Pyth verification, deposits, no-shot, tie, payout and recovery. No production dependency on a fixture.
- [ ] Complete ORE path validated with official code and deployed binary in an isolated environment, using measured timing and a fork for deadline behavior. Record where a live dependency cannot be reproduced. No unverified public devnet ORE claim. Missing timing proof keeps this gate open.
- [ ] Execute the complete headless replay journey under one network-compatible test configuration. Document the boundary between live devnet and fork tests. A fork with controlled entropy establishes deterministic cases only. Never describe that as live production settlement. Include the last payout signature, finalized arena result, first subsequent grant and fresh consent in chronological order.
- [ ] Versioned OpenAPI, WebSocket schemas, IDL, SDK, CLI quickstart, canonical receipts, clock semantics, error catalogue and recovery commands checked in. Contract tests consume them from an empty client project.
- [ ] Monitoring, restore, independent recovery, incident and rollback drills complete. All participants and rent payers reconcile. No known blocker to custody, privacy or settlement remains.

**Required output** — `docs/backend-handoff.md`, `docs/mainnet-runbook.md`, `docs/verification/closure-matrix.md`, plus SHA-scoped `compatibility.json`, `mainnet-cost-report.json`, `ore-feasibility-report.json`, `performance-baseline.json`, `round-ledgers.jsonl`, `timing.json`, `recovery.md`, `test-results.md` and file-level diff summary. Every row records PASS, FAIL or BLOCKED, owner, environment, commit and proof. A skipped test is BLOCKED.

### 11.4 Gate M — real-value launch

Gate F authorizes frontend engineering only. Preserve all ten [existing mainnet gates](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/docs/mainnet-runbook.md). G1 complete program and tests, G2 size, G3 live provider paths on candidate devnet, G4 measured ORE timing, G5 ORE change monitor, G6 independent audit and remediation, G7 multisig plus timelock, G8 verifiable build, G9 written launch-market compliance clearance, G10 independent recovery drills. Add a fresh strict sub-$15 deployment check under §10, data distribution rights and bounded operating capital. Rehearse governance on fresh isolated accounts without changing existing authorities.

If any condition fails, keep live funds disabled and the current devnet separate. No public market-only fallback for this combined launch without owner approval. Require explicit written authorization for mainnet deployment, spending and authority changes. After authorization use a capped trial with published exposure limits and pause criteria. Rollback stops new funding first, retains recovery and proof access, reconciles all obligations and never rewrites completed results.

### 11.5 Required engineering sign-off record

| Decision | Responsible role | Required record |
|---|---|---|
| Exact package pricing, no-pick policy, queue rotation and timeout handling | Product owner | Accepted policy version and immutable rules hash |
| Escrow, ORE accounting and account closure | Program lead | Signed balance report and complete instruction parity list |
| Deadline, checkpoint and recovery coverage | Service lead | Timing results, on-call ownership and recovery drill |
| Client interface freeze | SDK and QA leads | Versioned interface checksums and headless journey log |
| Final settlement and replay | Program and service leads | All-seat receipt reconciliation, official proof, stalled-payment drill and event order |
| Deployment ceiling | Release owner | Candidate-specific peak below $15 with unexpired inputs at both gates |
| Frontend start | Engineering and product owners | Explicit Gate F decision with date and candidate SHA |
| Live release | Owner, independent reviewer and operations | Separate Gate M record with all approvals |

## 12. Primary references and traceability

Read together with the pinned source links above. Verify external interfaces again at release. A moving upstream branch cannot substitute for a recorded deployed hash.

- [Repository audit](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/docs/audit/2026-12-15-engineering-audit.md) and [known limitations](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/docs/KNOWN_LIMITATIONS.md) — latency, account closure, access control, recovery and service operations.
- [Prototype harness](https://github.com/anindhabiswas25/orbshot/blob/52a0b0818e5437cbee3007a39aef4761041e4cd5/prototypes/harness/tests/m00.rs) and [mapping library](https://github.com/anindhabiswas25/orbshot/tree/52a0b0818e5437cbee3007a39aef4761041e4cd5/prototypes/ore-map) — reference tests and exact map behavior.
- [MagicBlock documentation index](https://docs.magicblock.gg/llms.txt), [session keys](https://docs.magicblock.gg/pages/tools/session-keys/introduction.md) and [prediction market architecture](https://docs.magicblock.gg/pages/solutions/prediction-markets.md) — check the pinned SDK, network support and scoped permissions against live proofs.
- [Pyth Pro on Solana](https://docs.pyth.network/pro/use-prices-on-blockchain/solana) — authenticated price verification and instructions.
- [Official ORE rules](https://ore.com/learn/how-mining-works), [claiming rewards](https://ore.com/learn/rewards), [ORE source at benchmark revision](https://github.com/regolith-labs/ore/tree/0dcb5c73efff8aecffccbcdfbc04d59faafb671c), [deploy](https://github.com/regolith-labs/ore/blob/master/program/src/deploy.rs), [reset](https://github.com/regolith-labs/ore/blob/master/program/src/reset.rs) and [checkpoint](https://github.com/regolith-labs/ore/blob/master/program/src/checkpoint.rs) — compare current on-chain configuration and executable.
- [Solana program deployment](https://solana.com/developers/docs/core/programs/program-deployment), [rent RPC](https://solana.com/docs/rpc/http/getminimumbalanceforrentexemption) and [Agave loader](https://github.com/anza-xyz/agave/blob/master/programs/bpf_loader/src/lib.rs) — verify funding sequence, account allocation and transaction costs.

# Orbshot engineering audit, 2026-12-15

**Scope:** ORBshot_PRD.md, Orbshot_Money_Flow_and_Architecture_PRD.md, Orbshot_Backend_Blockchain_Completion_PRD.md (ORB-ENG-002). Orb Mining, ORE, paid blocks, token rewards, hackathon prep and frontend are out of scope.
**Commit audited:** `8891e10e4747c6eea94d9b74f8e5696b37eeb43c` (`main`, clean tree). `docs/verification/current-baseline.json` is pinned to the parent, `14ae851`. The only later change is that file.
**Method:** I read every program instruction, every service module and every migration. I ran the full Rust and TypeScript suites, compared the deployed devnet bytes with the local build, queried the read-model database for real round timings and spot-checked recorded devnet signatures. No code was modified. Live devnet gameplay scripts were **not** re-run: they spend devnet SOL and need the operator's keys and Pyth entitlement. Their numbers below come from the recorded evidence files and are labelled as such.

**Status legend.**
- **COMPLETE:** implemented, tested and exercised on devnet.
- **PARTIAL:** some of implementation, testing or runtime evidence is missing (named).
- **MISSING:** not implemented.
- **NOT TESTED:** implemented, but no test or runtime evidence.

---

## 1. Executive technical assessment

The protocol core is strong. The Anchor program holds native SOL per round and settles from signed Pyth evidence with exact timestamps. Scoring is integer-only and identical in Rust, TypeScript and Python. Ties split equally, with the lamport remainder assigned by seat. Every non-terminal state has a permissionless timeout exit. I found **no exploitable vulnerability in the program** on this pass. The deployed binary is byte-identical to the local build of the current source: SHA-256 `3b77bba8…9428`, which I verified by dumping the program from devnet.

The test suites pass: 51/51 Rust tests (LiteSVM against the release SBF build) and 95/95 TypeScript tests with 0 skipped (with Postgres). The workspace typecheck is clean and the Python vectors match. MagicBlock VRF, the private ER (PER) and session keys, and Pyth exact-time evidence all ran on real devnet on 2026-12-15.

The gaps are in **product operation**, not money safety.

1. **The round lifecycle is not continuous.** Each 18 s round sits inside a cycle of about 125–130 s: a 60 s lobby, a fixed 30 s start lead, 18 s of play and 7–13 s of settlement. A new lobby opens only after the previous round finalizes. Play is therefore about 14% of wall time. Empty lobbies are created and cancelled every ~63 s.
2. **The orb is not visible from second zero.** The first verified coordinate arrives **4.2 s after t0**, so about 35% of the 12 s prediction window has no orb. Removing the provisional baseline fixed a correctness problem but created this UX gap.
3. **Rent leaks.** Round, Entry, Evidence and ER permission accounts are never closed. The API's join template makes the **player** pay the Entry rent (0.000785 SOL, about 0.8% of the entry), which is never returned. With empty-lobby churn, the sponsor loses about 0.0031 SOL per round, roughly 4.3 SOL/day if run continuously.
4. **Centralized key.** One key (`EEbBPM1Z…`) is both the program upgrade authority and the config admin. There is no multisig. That key can replace the program and drain every vault.
5. **Not production-deployable as-is.** No service is running persistently; only Postgres is up locally. The API is unsafe behind the TLS proxy it requires: `trustProxy=false` makes every client share one IP for rate limits and WebSocket caps. There is no RPC failover (`SOLANA_RPC_FALLBACK_URL` is declared but unused), no alert delivery (no Alertmanager), and backups are manual and kept on the same host.
6. **Evidence gaps.**
   - The latest CI on `main` is **red**: a gitleaks false positive on a SHA-256 in `current-baseline.json`.
   - Ties, all-tie and dust splits have never been paid with real devnet transfers.
   - The 30-round soak has not run.
   - The failure-recovery drills (rounds 35–37) ran on 2026-12-14 against the **previous** program binary and rules v2.

**Verdict:** the protocol is ready for controlled devnet sessions run by an operator. It is **not yet** a continuously operating, professional real-time product. The P0 backlog in §9 is about eight focused work items. None requires rebuilding a component that works.

---

## 2. PRD compliance matrix

### 2.1 Blockchain and financial architecture

| Requirement | Status | Implementation (file → function) | Test / runtime evidence | Remaining problem → recommendation |
|---|---|---|---|---|
| Native SOL deposit, escrow, settlement, payout, refund | COMPLETE | `lobby.rs` `join_round_handler` (System CPI into vault PDA); `claim.rs` `claim_for_handler` (direct lamport debit); `settle.rs` `finalize_round_handler`; `lobby.rs` `cancel` | LiteSVM `escrow.rs` (12 tests), `step5.rs` `full_round_with_split_pot_and_no_shot_refund`. Devnet: finalized rounds 44, 51, 53, 57, 61, 64, 66; refunds in rounds 35/36/37. Spot-checked `3G1xKjYV…` (cancel) and `ZiY8W2og…` (refund, +99,995,000 lamports): both finalized. | — |
| Min 3 participants, max configurable | COMPLETE | `rules.rs` `validate` (`MIN_PLAYERS=3`, `max_players ≤ MAX_SEATS=20`); `seal_lobby_handler`; `finalize_round_handler` (`valid_count < min_players` → cancel) | `full_lobby_seals_early_and_rejects_the_21st`, `fewer_than_three_valid_seats_cancels_with_refunds`. Devnet: 3-wallet and 20-wallet rounds. | Max is hard-capped at 20 by the `[Pubkey;20]` roster and `u32` bitmaps. Raising it needs a layout change. |
| Round-specific vault isolation | COMPLETE (sequential) | Vault PDA `[vault, round]`, `has_one = round` on every money path | `claim_refuses_an_alternate_vault_and_a_live_round` | Concurrent-round isolation cannot be tested: only one round can be active (`Config.active_round`). |
| Deterministic accuracy | COMPLETE | `math.rs` `coordinate`, `cell_score`, `entry_score` (i128, truncation toward zero) | `vectors.rs`, `properties.rs`; 1,562-line shared vectors; devnet `orbshot verify` on finalized rounds | — |
| Equal split between tied winners | PARTIAL | `math.rs` `finalized_entitlement` (q, r, ascending-seat remainder) | Vectors and LiteSVM split-pot test | **No real devnet tie, all-tie or dust payout yet.** Run operator-controlled 4-wallet tie, all-tie and 5/1/3 dust rounds and reconcile balances. |
| Integer lamport accounting and rounding | COMPLETE | `u64` checked math; entitlements derived from immutable fields, never the vault balance | `entitlements_conserve_deposits` property; reconciler `vaultInvariant` | — |
| Duplicate deposit and double-claim prevention | COMPLETE | `entry.version == 0` check (init_if_needed); `entry.claimed` flag | `join_guards`, double-claim LiteSVM test | — |
| Permissionless refunds and claims | PARTIAL | On-chain: no signer constraint on `claim_for` or `cancel_timeout`; SDK `buildClaimFor`, `buildCancelTimeout` | T17 devnet recovery used the SDK directly | **The shipped CLI's `claim` and `cancel-timeout` call the API** (`packages/cli/src/main.ts:260-276`), and the API needs the indexer's `entries` row. Add an `--rpc-only` path that builds from chain accounts. |
| Recovery with all backend services down | PARTIAL | Timeout cancel and claims are permissionless | `step8/recovery.json` (round 35): the API and worker were killed and the refund went through base RPC only | (a) Ran on the **previous binary and rules v2**; re-run on the current one. (b) Without the keeper, a round that *would have had a winner* can only be refunded: there are no SDK/CLI builders for `seal_and_return_shot`, `register_reveal`, `score_entry` or `finalize_round`. Add them so anyone can finish a round. |
| Rent, fees, outstanding liabilities | PARTIAL | Vault rent returned by `close_vault`; shot rent by `close_shot`; liabilities `gross − claimed` | Reconciler checks vault ≥ rent + outstanding | **Never reclaimed:** Round (1,081 B → 0.003113 SOL), 2 × Evidence (0.000989 SOL each), Entry (0.000785 SOL, **paid by the player**: `buildJoinRound` defaults `payer = wallet`), ER permission accounts. See §6, F-2 and F-3. |
| Upgrade authority and admin security | PARTIAL | `initialize_config` gated by the upgrade authority; two-step admin rotation; admin can only pause and publish future rules | `two_step_admin_rotation`; `scripts/src/upgrade-check.ts` | **Upgrade authority = config admin = `EEbBPM1Z…`**, a single hot key with no multisig. ORB-ENG-002 §8 asks for separate admin and upgrade keys. |
| Deployed binary equals current source | COMPLETE | — | `solana program dump` SHA-256 equals `target/deploy/orbshot.so`, `3b77bba8…9428`. No source file is newer than the build. | The build is not verifiable (no `solana-verify` or docker-reproducible build). Add a verifiable build. |

### 2.2 MagicBlock integration

| Requirement | Status | Evidence | Remaining |
|---|---|---|---|
| Real VRF asset selection | COMPLETE | `pair.rs` `request_pair_handler` (once per round, pinned queue, caller seed bound to round+rules), `consume_vrf_handler` (`#[vrf_callback]` identity, late callback ignored), rejection-sampled `select_pair` covering all 15 pairs. Live pairs ETH/XRP, BTC/BNB, SOL/BNB, ETH/SOL, ETH/BNB. | — |
| Private ERs for confidential predictions | COMPLETE (TEE trust) | `shots.rs` `delegate_shot` (pinned TEE validator, periodic commits off), `init_permission` (private, owner-only member), `replace_shots` requires a private permission. Step 5 privacy suite: opponent, TEE spectator and no-token client could not read. 0 shot fields across 22,100 + 273 stream messages. | The Step 5 suite ran on the pre-12-15 binary. Re-run it on the current one. |
| Permissions and unauthorized-access prevention | COMPLETE | `require_private`; `init_permission_is_idempotent_only_for_a_real_private_permission`; `hand_built_undelegation_cannot_forge_a_returned_record` | The direct commit/undelegate probe is recorded as partial in KNOWN_LIMITATIONS. |
| Session keys: authorization, round scope, expiry, revocation | PARTIAL | `authorize_owner_or_session`: PDA, authority, target program, signer, `valid_until ≤ now+300` and `≤ t_end`. Live (round 64): outliving token refused (`UnauthorizedSession`), scoped token accepted (`2rx2TrD4…`), revoked token refused (3012). | (a) The round scope is **time-based**. It holds only because play windows never overlap. Pipelining the lobby keeps it safe as long as `t0(N+1) ≥ t_end(N)`, but concurrent rooms with overlapping windows would let a round-N token write another round's record. Bind tokens to the round, e.g. require `valid_until ≤ shot.t_end` **and** `valid_until > shot.t0`, or carry a round-specific signer. (b) The SDK has **no create/revoke session helper**; the scripts hand-roll discriminators (`devnet-step8.ts:470-505`). |
| Delegation, commit, undelegation lifecycle | COMPLETE | `mark_ready` checks the delegation record on base (owner, TEE authority, commit frequency, armed snapshot, schedule); `seal_and_return_shot` (≥ t_end, commit+undelegate); `close_shot` | — |
| No early prediction disclosure | COMPLETE (TEE trust) | Records armed only at delegation, never written on base. `register_reveal` copies only sealed records after t_end. The indexer stores cells only when `entry.revealed`. | Residual risk: a compromised TEE or validator. |
| Authoritative deadline enforcement | COMPLETE | PER clock `t0 ≤ now < t_lock` in `replace_shots`. `register_reveal` re-checks `last_accepted_at`. Live: write after t_lock refused with `InputClosed`. | One-second Clock granularity. The PER–base clock skew is exported as a metric but there is no published distribution. |
| Ack latency p50/p95/p99 | PARTIAL | Recorded load (round 66, n=80): **p50 281, p95 296, max 316 ms**. Live (round 64, n=5): 262–280 ms warm, **527 ms** for the first (cold) owner write. | p99 is not reported separately (with n=80 it equals the max). Measured from one host only. The measurement starts at `sendRawTransaction`, so it excludes building, signing and session-token creation. |
| Improved over the previous 886 ms p95? | YES (warm path) | 886 → 296 ms p95 | The cold first write is still above 500 ms. Pre-warm the TEE connection and auth token before t0. |
| All MagicBlock integrations operational on devnet | COMPLETE as of 2026-12-15 15:59Z | VRF, PER, permission and session all exercised in rounds 53–66 | Nothing is running now (no worker; round 67 is sitting Open). There is no continuous-operation evidence. |

### 2.3 Oracle and market engine

| Requirement | Status | Evidence | Remaining |
|---|---|---|---|
| Configured and certified assets | COMPLETE | Rules v3 (`deployments/rules-v3.devnet.json`, on-chain hash `70055152…`): BTC, ETH, SOL, DOGE, XRP, BNB. `docs/verification/assets.json` lists all 6 certified, 3 verifier transactions (2 feeds each) and a tampered payload rejected. | Negative certification covers only the tampered payload; wrong-feed and wrong-exponent are covered generically in LiteSVM. |
| Coverage beyond BTC/ETH/SOL | COMPLETE | 6 assets, 15 VRF pairs | — |
| Volatility calibration on real data | COMPLETE | `manifest-v2-pyth.json`: 7 days of Pyth Pro settlement feeds, 6,200/6,200 windows per asset, 70/30 chronological split, 7/9/11 alternatives | Manifest `status` still says "PROPOSED" although v3 is live (documentation drift). Holdout combined overflow of 3.4–5.0% sits below the 5–15% band (reported, not tuned). |
| Adaptive 9×9 arena accuracy | COMPLETE (static per rules version) | Steps of 207,000–242,000 ppb, so the arena spans about ±0.1% price move per axis | "Adaptive" means offline recalibration into a new rules version, by design. |
| Authenticated opening/closing prices | COMPLETE | `oracle.rs` `submit_snapshot_handler`: official verifier CPI, pinned storage, channel, exact `timestamp_us`, exactly 2 feeds, exponent, confidence ≤ 100 bps, staleness ≤ 1 s, write-once with conflict event | `forged_and_malformed_proofs_are_rejected`, `snapshots_are_write_once` |
| Exact timestamp settlement | COMPLETE | `data.timestamp_us == boundary × 1e6` | Live in every round |
| Live orb consistent with settlement | COMPLETE | Same Lazer feeds and channel, shared `liveCoordinate`. Round 64 `verified_close` equals chain x/y (1,259,794 / 1,049,294). | The gap between the **last displayed live coordinate and the verified close** is not measured (ORB-ENG-002 §6.4). |
| Provisional opening baseline issue | RESOLVED, with regression | `orb.ts`: BASELINE_PENDING until the on-chain opening. 0 coordinates before the verified baseline. | The orb appears **4.2 s after t0**, so "orb from second zero" is not met. See P0-3. |
| Stale data, async feeds, spikes, outages | PARTIAL | STALE, INDICATIVE and UNAVAILABLE states; pair skew; API marks STALE after 2 s of silence; watchdog resubscribe; `max_abs_return_ppb` cancels | The outage test only removed the API key (auth path). Pyth 5xx, timeouts, a single-feed outage and network partition are **NOT TESTED**. The 100% return bound is very loose and catches only gross errors. |
| Publisher vs receipt timestamps | COMPLETE | `source_age_ms` from `feedUpdateTimestamp`; ER source time is null and labelled INDICATIVE. Live source age p50 128 ms, p95 176–190 ms. | — |
| Overflow beyond the arena | COMPLETE | No clipping; continuous coordinate; vectors include out-of-grid cases | — |
| No simulated runtime data | COMPLETE | Grep: `Math.random` appears only in backoff jitter and test harnesses. T23 scans for mock verifiers. | — |

### 2.4 Real-time gameplay and lifecycle

| Requirement | Status | Evidence | Remaining |
|---|---|---|---|
| 18 s round, 12 s input, 6 s lock | COMPLETE | `schedule_round_handler`; DB shows `t_end − t0 = 18` for all rounds | — |
| Orb moves from second zero | **NOT MET** | First proven tick t0 + 4,231 ms (round 64) | P0-3 |
| Max two distinct blocks, both scored | COMPLETE | `validate_cells` (sorted, distinct, < 81); `entry_score` takes the min | — |
| On-chain late-prediction rejection | COMPLETE | `InputClosed` live | — |
| Prediction revision handling | COMPLETE | `revision == prev+1`; SDK `sendShotAndAck` reports conflict or unknown | — |
| Disconnect/reconnect | PARTIAL | WebSocket: 100 spectators reconnected across an API restart. SDK `getMyShot` reads the owner record. | A **player** reconnecting mid-window (re-auth TEE, read revision, continue) has no end-to-end test. |
| Deposit but no shot | COMPLETE | No-shot seat refunded; < 3 valid cancels all | Griefing cost is fees plus Entry rent only (§6). |
| Concurrent rounds and isolation | MISSING (by design) | `Config.active_round` singleton | P1, needs a protocol revision |
| Overlapping preparation of the next round | MISSING | `create_round` requires `active_round == default` | P0-1 |
| Actual durations (DB, rounds 44–66) | measured | Lobby 62–63 s (< 20 players) or 26–31 s (20 fill). Seal → t0 34–38 s (30 s is fixed lead, real prep work 4–8 s). Play 18 s. Finalized 7–13 s after t_end. | Cycle ≈ 125–130 s. |
| 20 concurrent players | PARTIAL | Round 66 passed (20 wallets + 100 spectators, 2 workers, restarts). Round 44 finalized. **Round 42 (20 players, rules v2) cancelled `NotReady`.** | 2 of 3 twenty-player attempts succeeded, and the 30-round soak has not run. |

**Lifecycle suitability:** not suitable for continuous operation as-is. Players wait about 107 s per 18 s round. When nobody is waiting, rounds are created and cancelled every ~63 s, burning non-reclaimable Round rent. There is no next-round lobby during play. See P0-1 and P0-2.

### 2.5 Backend and services

| Component | Status | Strengths | Defects / debt |
|---|---|---|---|
| API gateway (`services/api`) | PARTIAL | All ORB-ENG-002 §10 routes; OpenAPI 3.1 generated; SIWS one-use challenges; HS256 tokens with revocation; decimal-string integers; admission separated from recovery | **F-4:** `trustProxy:false` breaks per-IP limits behind TLS. In-memory `Limiter` clears **all** buckets at 50k keys (`app.ts:62-71`). The idempotency map is per process. `buildJoinRound` defaults to player-paid rent. Wallet history does N+1 `eventSignatures` with a `data->>'roundId'` full scan and has no `entries(wallet)` index. |
| Market gateway | COMPLETE (single instance) | Pyth Pro stream (LIVE) with ER fallback (INDICATIVE); 10 Hz cap; NOTIFY fan-out; watchdog | No HA; the 4.2 s baseline gap; Pyth redistribution licence unconfirmed |
| Round coordinator / keeper | COMPLETE | Pure chain-derived planner; durable jobs `(round, action, seat)`; leases with `SKIP LOCKED`; signature persisted before send; verbatim rebroadcast; two workers without duplicates (153 transactions) | **No RPC failover** (env var unused). `getProgramAccounts` over **all** Round accounts every ~60 s, plus full projection every 5 min: O(total rounds), unbounded because rounds are never closed. |
| Oracle evidence worker | COMPLETE | Prefetch at the wall-clock boundary; bounded retries; content-addressed archive; `verify-archive` | Archive is a local volume only (no object storage or replication). |
| Indexer | PARTIAL | Idempotent `(cluster, sig, idx)`; finality promotion and rollback; account-based projection guarded by `last_slot` | `backfill` caps at 20 pages; if more than 20k signatures are behind, the older ones are silently skipped. A transaction `getTransaction` cannot return yet (`null`) is skipped **and the cursor advances**, so its events are lost. Claim signatures and history come from events, so they would be missing. `entries.claim_sig` is never written. |
| Reconciler | COMPLETE | vault ≥ rent + gross − claimed; entitlement sum equals outstanding; past-deadline and stuck-delegation alerts; pauses admission on shortfall | Alerts land in a DB table and Prometheus, **with no delivery channel**. |
| WebSocket gateway | COMPLETE | Per-round seq/epoch; replay buffer; tick coalescing; slow-consumer close; heartbeats | Lifecycle events lag by indexer cadence (3 s) plus poll (0.5 s). The `channels` map is never pruned. Seq is per instance, so multiple API replicas force snapshots. |
| PostgreSQL | PARTIAL | numeric(20,0); unique keys; migration job | Missing indexes: `entries(wallet)`, `chain_events((data->>'roundId'))`. No retention or pruning for `jobs`, `tx_attempts`, `chain_events`. |
| TypeScript SDK | PARTIAL | Join, claim, cancel, close_shot and replace builders; template inspection; ack-by-record-read | Missing: session create/revoke, permissionless settlement builders, chain-only "my outstanding claims" discovery. Heavy `as any`. |
| CLI | PARTIAL | Full player loop; `verify` recomputes from the proof bundle | Recovery commands depend on the API. |
| Containers and deployment | PARTIAL | Pinned multi-stage, non-root, read-only filesystem, limits, health checks, migrate job, file secrets | Runs TypeScript through `tsx` (no compiled build). No TLS or ingress. No hosted environment. No secret manager. |
| Observability | PARTIAL | Prometheus metrics in all three services; 13 alert rules; redacted JSON logs | No Alertmanager or pager; no tracing; no dashboards in the repo. |
| Backup and DR | PARTIAL | `backup.sh`, `restore.sh`, one restore drill (7 tables matched) | Not scheduled; same-host storage; no offsite copy; no recovery point or recovery time objectives. |
| CI | **FAILING** | Rust, SBF v3, TS with Postgres, images, compose, promtool | Last `main` run 49585423106 **failed in gitleaks**: `generic-api-key` on the `openapi` SHA-256 in `docs/verification/current-baseline.json` (commit 14ae851). This is a false positive, but the gate is red. |

---

## 3. Confirmed completed functionality

Each item below is implemented, tested and exercised on devnet:

- Native SOL escrow per round, atomic join, roster seat, and exact entry amount checked against the rules hash.
- Lobby seal and cancel; prep, readiness and settlement timeouts. Timeout wins at deadline equality.
- One-shot MagicBlock VRF pair selection from 6 certified assets, with no reroll and late callbacks ignored.
- Private shot records delegated to the pinned TEE validator. Readiness is verified on base from the delegation record. Writes need an owner-only private permission. Sealed return after t_end.
- Round-scoped session tokens, live-tested.
- Pyth Pro exact-time signed evidence at t0 and t_end through the official verifier CPI, write-once, with conflict detection.
- Integer scoring identical in Rust, TypeScript and Python; finalization; claims only to the original wallet; no-shot refunds; under-3-valid cancellation.
- Deployed program equals the current build.
- Keeper with durable jobs, leases and safe resend; two-worker idempotency.
- Market stream LIVE at 5.1 Hz with real source ages.
- 20 players and 100 spectators completed one round, including service restarts; terminal state 7 s after t_end.

---

## 4. Remaining blockchain development

1. **Lifecycle pipelining (P0-1).** Let the next round's lobby open while the current round plays. Smallest safe change: replace the `active_round` singleton with "at most one round in `Scheduled`/`Settling`" and a separate "current lobby" slot. Lobby N+1 can then fill during round N, and N+1 is scheduled no earlier than `t_end(N)`. Because play windows still never overlap, the time-based session scope stays valid. Item 3 becomes mandatory only for concurrent rooms.
2. **Rent reclamation (P0-2).**
   - `close_entry`, permissionless after the round is terminal and the entry is claimed or has zero entitlement; rent goes to `entry.rent_payer`.
   - `close_round` once the vault is closed and all entries are closed, emitting a tombstone event. Round IDs are monotonic (`create_round` requires `expected_round_id == next_round_id`), so closing cannot enable replay.
   - Close Evidence with the round.
   - Use lazy creation: the first joiner creates and joins in one transaction (`create_round` is already permissionless), or the keeper creates a round only on demand. This stops empty-lobby churn.
3. **Round-bound session authorization** (required before concurrent rooms, P1). Tighten `authorize_owner_or_session` so a token is only valid within `[shot.t0, shot.t_end]`, i.e. also `valid_until > t0`. Better, require one session signer per round (a fresh ephemeral key, already the SDK pattern) and record `session_signer` in the ShotRecord on its first accepted write, refusing a different signer afterwards.
4. **Faster verified baseline (P0-3, off-chain first).** See §8.
5. **Key separation (P0-5).** Transfer the upgrade authority to a Squads multisig, or at least a cold key distinct from `config.admin`. Document the freeze policy. Optionally make the program immutable for a fixed demo.
6. **Verifiable build.** Use `solana-verify` (docker-reproducible) and record the hash in the baseline.

## 5. Remaining backend and service development

1. Permissionless settlement tooling: SDK builders and CLI commands for `seal_and_return_shot` (with TEE auth), `register_reveal`, `score_entry` and `finalize_round`. Add a CLI `--rpc-only` mode for claim, cancel and history that reads Entry accounts with `getProgramAccounts` and a memcmp on `wallet`.
2. SDK `createRoundSession({round, wallet})` and `revokeSession()`, computing `valid_until = min(now+300, t_end)`. Add a pre-warm helper for the TEE connection.
3. API production hardening: configurable `trustProxy`; rate limits and idempotency in Postgres or Redis; sponsor-paid join (`payer = sponsor`, partially signed by the API) or a reclaimable Entry; missing indexes; batch `eventSignatures`.
4. Indexer: never advance the cursor past an unresolved transaction (retry `null` results); page until `until` instead of a 20-page cap; populate `claim_sig`.
5. RPC: implement `SOLANA_RPC_FALLBACK_URL` with genesis-hash validation, a provider-aware rate limiter, and replace the periodic `getProgramAccounts` with event-driven tracking plus an incremental rescan of non-terminal rounds.
6. Operations: Alertmanager with a real receiver; scheduled offsite backups (object storage) of the DB **and** proof archive, with a stated recovery point and time; object-storage replication for proofs; compiled JS images; a TLS ingress and one hosted deployment with a running keeper.
7. CI: allowlist the baseline hash in `.gitleaks.toml` (path plus regex) and get `main` green. Bump actions off Node 20.

## 6. Security and financial risks

**No critical or exploitable program vulnerability was found.** Findings fall into three groups.

**Confirmed defects (not fund theft):**
- **F-1 Centralized upgrade/admin key.** `EEbBPM1Z…` is both upgrade authority and config admin (`current-baseline.json` and `solana program show`). A compromise allows an arbitrary upgrade that drains all vaults. Severity high (trust); P0-5.
- **F-2 Player-paid, non-reclaimable Entry rent.** `buildJoinRound` sets `payer = a.payer ?? a.wallet` and the API passes no payer (`app.ts` `/v1/tx/join`). Entry is never closed, so each player loses 785,375 lamports per round. This contradicts "sponsor pays reserves separately". P0-2.
- **F-3 Permanent sponsor rent burn.** Round (3,113,175 lamports) and 2 × Evidence (988,800 each) per round, plus ER permission accounts. Empty-lobby rounds burn about 3.1M lamports every ~63 s. P0-2.
- **F-4 API behind a proxy.** With `trustProxy:false`, all clients share the proxy IP, so one 600-requests-per-minute bucket and a 20-WebSocket cap apply to everyone. The `Limiter` also resets all buckets at 50k keys, which makes a distributed bypass trivial. P0-6.
- **F-5 CLI recovery depends on the API**, contrary to PRD §8 and E05. P0-4.

**Theoretical risks (by design or dependent on external trust):**
- TEE or validator compromise could reveal shots early (payouts unaffected).
- A validator-forced unsealed return blocks finalization; the round times out and refunds everyone.
- Sybil or no-shot griefing: two colluding wallets that never shoot can cancel a 4-wallet round at the cost of fees plus Entry rent. Disclosed; monitor.
- Session scope relies on play windows not overlapping. It stays safe under lobby pipelining with `t0(N+1) ≥ t_end(N)`, and becomes a **real** cross-round risk only with concurrent rooms (§4.3).
- Rent sysvar increase: `claim_for` requires vault ≥ current rent minimum + outstanding. A rent increase would block claims until someone tops up (anyone can transfer to the vault). Alert exists.
- Pyth signer trust; the 100% return bound is loose.
- `schedule_round` is permissionless, so a caller picks t0 to 1 s granularity within the prep window. Negligible because future prices are unknown.
- `create_round` is permissionless (harmless).

**Checked and found sound:** account substitution (canonical PDA seeds and `has_one` everywhere; `mark_ready` re-derives the record and delegation PDAs); unauthorized signers; replay (write-once evidence, monotonic round IDs, one-use SIWS nonce); VRF reroll; deadline bypass (PER clock plus base re-check of `last_accepted_at`); integer overflow (checked u64 and i128; `valid_count += 1` is bounded by 20); duplicate settlement (status guard); finalize/timeout race (strict `<` vs `>=`); escrow insolvency (claim checks vault ≥ rent + outstanding; reconciler); admin abuse (admin cannot move funds, change a live round or pick winners); locked principal (every state has a permissionless exit).

**Untested assumptions:**
- A direct magic-program commit or undelegate of a ShotRecord that bypasses `seal_and_return` (probe recorded as partial).
- Pyth signer rotation or expiry mid-round.
- Behaviour when the TEE is reachable but its clock drifts more than 1 s from base.
- Keeper key compromise (low impact: the key has no authority).

## 7. Performance and bottlenecks

| Metric | Target | Measured (source) | Result |
|---|---|---|---|
| PER ack p95 | ≤ 500 ms | 296 ms, n=80, warm, one host (`load.json`); cold first write 527 ms (`live.json`) | Met warm; cold path above target; p99 not reported |
| Live stream frequency | ≥ 5 Hz | 5.07–5.18 Hz | Met, at the channel's 200 ms ceiling |
| Source (publisher) age p95 | ≤ 1 s | 176–190 ms | Met |
| WebSocket tick delivery age | — | p50 50 ms, p95 94 ms (100 spectators) | Good |
| WebSocket lifecycle event latency | — | Not measured; bounded by indexer 3 s + poll 0.5 s | **NOT TESTED** |
| Opening baseline (orb visible) | ≤ 1 s from t0 | 4.2 s | **Not met** |
| Round preparation | 90 s timeout | Real work 4–8 s + fixed 30 s lead | Lead dominates |
| Settlement (terminal after t_end) | p95 ≤ 15 s | 7–13 s across rounds 44–66 | Met |
| Full cycle | — | ≈ 125–130 s per 18 s of play | Product bottleneck |
| Concurrent players | 20 | One passing round (66); round 42 failed `NotReady` | Partial |
| Spectators | 100 | 100 reconnected, 0 schema errors | Met for 1 round |
| 30-round soak | required | Not run | **NOT RUN** |
| Resource use (CPU/RAM/DB) | — | Not profiled | **NOT TESTED** |

Bottlenecks, in order of impact:
1. The sequential lifecycle with a fixed 30 s start lead and a 60 s lobby.
2. The baseline wait: devnet Clock lag of 1.5–2.4 s, plus Pyth exact-time availability of 1.1–2.3 s, plus confirmation.
3. `getProgramAccounts` over an ever-growing set of Round accounts.
4. Unindexed `chain_events` jsonb scans in history and proof routes.
5. A single API process with in-memory state; a single gateway.
6. The 3 s indexer cadence on lifecycle events.

## 8. Architectural improvements (keep everything that works)

- **Show the orb at t0 + ~0.2 s without weakening settlement.**
  1. The gateway already streams the *same* `fixed_rate@200ms` channel and feed IDs that settlement uses. The stream update stamped exactly `t0×1e6` *is* the opening aggregate.
  2. Subscribe with the signed `solana` format as well and verify the Ed25519 signature and trusted signer off-chain in the gateway.
  3. Publish coordinates with `baseline_source: "signed_stream_t0"`, `coordinate_status: "indicative"`, at once.
  4. When the on-chain Evidence lands, assert that its payload hash or prices equal the stream baseline. On mismatch, raise an alert and re-baseline visibly. Do not hide it.
  - This keeps "no unverified baseline" (the signature is verified) and leaves the contract unchanged.
- **Pipeline the lobby (P0-1).** Lobby N+1 accepts joins during round N, and `schedule_round` for N+1 requires `t0(N+1) ≥ t_end(N) + small gap`. Cut `start_lead_s` from 30 s to about 15 s (the master PRD value): measured prep work is 4–8 s and delegation plus `mark_ready` fit inside it. Result: a round roughly every 25–35 s when players are waiting.
- **Demand-driven round creation** instead of a fixed 60 s empty-lobby loop.
- **Event-driven keeper:** subscribe to program logs and account changes for tracked rounds; rescan only non-terminal rounds incrementally.
- **Stateless API replicas:** move rate limits, idempotency and WebSocket sequencing to Postgres or Redis; push lifecycle events from the indexer through NOTIFY (as market ticks already do) instead of 500 ms polling.

## 9. Prioritized backlog

**P0: blocks a continuously operating devnet product**

| ID | Item | Acceptance criteria |
|---|---|---|
| P0-1 | Pipelined lifecycle (lobby N+1 during round N, `t0(N+1) ≥ t_end(N)`) and `start_lead_s` ≈ 15 s | On devnet with ≥ 3 players continuously waiting: median t0-to-t0 interval ≤ 40 s over 30 consecutive rounds. Zero cross-round writes in an adversarial test where a round-N session token targets round N+1. A program test proves `t0(N+1) < t_end(N)` is rejected. All LiteSVM lifecycle tests pass plus new overlap tests. |
| P0-2 | Rent reclamation: `close_entry`, `close_round`/Evidence close, sponsor-paid join, demand-driven creation | Per finalized round, non-reclaimed rent = 0 lamports except ER permission accounts (documented). Player balance delta = exactly −entry + entitlement − tx fees (verified on 3 devnet rounds). Zero rounds created while there are zero joiners for 10 minutes. |
| P0-3 | Orb at t0 via the signed stream baseline | Over 30 rounds: p95 first coordinate ≤ 1,000 ms after t0. 100% of rounds have the stream baseline equal to the on-chain opening, or an alert fires. 0 coordinates published from an unverified signature. |
| P0-4 | Permissionless completion and API-free recovery: SDK/CLI `seal`, `register`, `score`, `finalize`; `--rpc-only` claim, cancel and history | With API, worker and DB stopped, a 3-wallet round is **finalized** (not just refunded) and all claims paid using only CLI + base RPC + TEE. Signatures recorded. |
| P0-5 | Key separation: upgrade authority to a multisig or a cold key distinct from admin; verifiable build | `solana program show` authority ≠ `config.admin`, and it is a multisig or documented cold key. `solana-verify` hash equals the deployed hash and is recorded in the baseline. |
| P0-6 | API production hardening: `trustProxy`, shared rate-limit and idempotency store, indexes, N+1 fix | Behind a TLS proxy, two clients from different IPs have independent limits (test). 10k-row `chain_events`: `/v1/wallets/{w}/entries` p95 ≤ 100 ms. `EXPLAIN` shows index scans. |
| P0-7 | Green CI | Gitleaks allowlist for the baseline hash; latest `main` run all green. |
| P0-8 | Re-run all recorded evidence on the **current** binary | Recovery (T17), prep-death, oracle-outage and Step 5 privacy suites re-run on program slot 533382321 or later and rules v3. Real devnet tie (2 winners), all-tie (4), dust (5 joined / 1 no-shot / 3 tied → 133,333,334 / 133,333,333 / 133,333,333) and no-shot rounds, with balance deltas reconciled to 0 unexplained lamports. |

**P1: resilience and scale**

| ID | Item | Acceptance criteria |
|---|---|---|
| P1-1 | 30-round soak, 20 wallets + 100 spectators, 2 workers, restarts, from ≥ 2 regions | 30/30 rounds terminal, ≥ 29/30 finalized. Ack p50/p95/p99 per region with failure rate. Unexplained lamports = 0. |
| P1-2 | RPC failover and rate-limit handling | Kill the primary RPC mid-round: the round still finalizes, the fallback genesis is verified, and no wrong-cluster send. |
| P1-3 | Indexer correctness (no cursor skip, no page cap, `claim_sig`) | Fault test that returns `null` for one transaction: event eventually ingested; backlog of 25k signatures fully ingested. |
| P1-4 | Alert delivery and dashboards | Alertmanager routes `vault_shortfall` and `liability_mismatch` to a receiver within 60 s in a drill. |
| P1-5 | Scheduled offsite backups and archive replication | Daily job; restore drill from offsite copy; RPO ≤ 24 h, RTO ≤ 1 h documented and drilled. |
| P1-6 | Oracle outage matrix: Pyth 5xx, timeout, single-feed missing, partition | Each case ends in a deterministic refund or finalization. Alerts fire. No latest-price substitution. |
| P1-7 | Event-driven keeper; drop periodic full `getProgramAccounts` | Keeper RPC calls per tick independent of historical round count (measured at 100 and 1,000 rounds). |
| P1-8 | Player reconnect E2E, and displayed-vs-verified terminal delta metric | Test: kill the client mid-window, reconnect, see the acknowledged revision, submit the next revision. Delta histogram published. |
| P1-9 | Compiled images, TLS ingress, one hosted environment | `docker compose up` on a clean host plus TLS. 24 h unattended run with ≥ 0 manual interventions logged. |

**P2: quality and cleanup**

- Remove or archive `spikes/` and `reports/` from the release tree.
- Prune the WebSocket `channels` map.
- Add retention for `jobs`, `tx_attempts` and `chain_events`.
- Reduce `as any` in the SDK and worker.
- Mark manifest `status` as active for v3.
- Fix the stale header in `closure-matrix.md` (it says pinned to `3093497`).
- Bump GitHub Actions off Node 20.
- Distributed tracing.
- Pyth redistribution licence confirmation (a legal/ops gate before any public spectator launch).

## 10. Files and modules requiring modification

| Item | Files |
|---|---|
| P0-1 | `programs/orbshot/src/state.rs` (Config: lobby slot vs live slot; layout version), `instructions/lobby.rs` (`create_round`, `cancel`), `instructions/pair.rs` (`schedule_round_handler` t0 ≥ previous t_end), `instructions/settle.rs`, `instructions/shots.rs` (`authorize_owner_or_session`, ShotRecord session binding), `deployments/rules-v4.devnet.json`, `services/worker/src/plan.ts` (`planGlobal`), `coordinator.ts`, `services/market-gateway/src/main.ts` (follow the live round, not the lobby), `services/api/src/app.ts` (`/v1/rounds/current` returns live + next lobby), contracts schemas, tests `escrow.rs`, `step4.rs`, `step5.rs` |
| P0-2 | `instructions/claim.rs` (new `close_entry`, `close_round`, evidence close), `lib.rs`, `state.rs`, `packages/sdk/src/client/index.ts` (`buildJoinRound` sponsor payer), `services/api/src/app.ts` (`/v1/tx/join` sponsor co-sign), `services/worker/src/plan.ts` and `actions.ts` (close jobs), `KEEPER_AUTO_CREATE` → demand-driven |
| P0-3 | `services/market-gateway/src/pyth.ts` (signed format), `orb.ts` (stream baseline state), `packages/sdk/src/market.ts` (signature verify), `packages/contracts/schemas/ws.schema.json` (`baseline_source`), gateway tests |
| P0-4 | `packages/sdk/src/client/index.ts` (settlement and session builders, chain-only entry discovery), `packages/cli/src/main.ts` (`--rpc-only`, `finish-round`) |
| P0-5 | Ops only (`solana program set-upgrade-authority`), `scripts/src/baseline.ts` (verifiable build hash), `docs/KNOWN_LIMITATIONS.md` |
| P0-6 | `services/api/src/app.ts` (`trustProxy`, Limiter, idempotency), `services/api/src/stream.ts`, new `migrations/0004_indexes.sql` |
| P0-7 | `.gitleaks.toml`, `.github/workflows/ci.yml` |
| P0-8 | `scripts/src/devnet-step8.ts` (tie, all-tie, dust scenarios), `docs/step8/*.json`, `docs/verification/closure-matrix.md` |
| P1 | `services/worker/src/chain.ts` (failover), `indexer.ts`, `coordinator.ts`, `infra/compose/docker-compose.yml` (Alertmanager, ingress), `infra/ops/backup.sh` (schedule, offsite), `infra/docker/Dockerfile` (compiled output) |

## 11. Evidence appendix

- **Commit:** `8891e10e4747c6eea94d9b74f8e5696b37eeb43c`; tree clean at audit start.
- **Program:** `7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh`. ProgramData `BwPCCTJbJf4bzCCedb3xVTniGtARuaQhhQ1vnXsru9zk`. Authority `EEbBPM1ZujtZ2CybpcFewVg3nW2zinfH3TYCQCZ1V8oL`. Last deployed slot 533382321. 735,592 bytes. Deployed SHA-256 equals local build `3b77bba8413b370ad53ec00f6fc1fb1136d7b20a1a6fab19f814d0b06d4d9428`, verified during this audit. Devnet genesis `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`.
- **Rust (run in this audit):** 51 passed, 0 failed (unit 2, escrow 12, properties 4, step4 11, step5 11, vectors 11).
- **TypeScript (run in this audit, with Postgres):** 95 passed, 0 failed, 0 skipped (contracts 6, sdk 31, cli 2, gateway 10, worker 26, api 20). `pnpm -r typecheck` clean. Python `scoring_vectors.json matches the reference model`.
- **CI:** run 49585423106 (2026-12-15 16:09Z) failed in the secret-scan job (gitleaks false positive). Run 49561577654 succeeded.
- **Devnet signatures (recorded; spot-checked ones marked ✔):**
  - Recovery cancel `3G1xKjYVMCygDciP173kGvFXQF9pBNugiHF1AwNJyvmnJLdhSWXZ3P1J8SEDJ3Afvn51RK2MRMETsYJAqiCb1Be3` ✔
  - Refund `ZiY8W2og1ySrTE2dvP3LXDyhea4tcBH88EChvMey4QdPQSddVLsgmZyF52Pbj1oiRseKoKACxehcE4LWwQEK1vD` ✔ (+99,995,000 lamports)
  - Prep-death cancel `gdEWQTuHwGwtumuPrXcQ5vwZXtbwri4Gn5BEZaMaemtLqy48YJ5pa7WeTA9TsWvEfLc7ixTiXmNvuy3nZwzs7oe`
  - Session checks (TEE layer, not visible on base): round-scoped `2rx2TrD47HSYKeMz9wcfDDPfxqXADN3rTGLkBoqhTcJxbvkZxurQfzSxLX9N8qgPr8YCa33pRdUH8QsBN5Vx97eQ`, outliving refused `3KZHbZ8jxGukQwP5qq8gGsFs9s9jpUZpC7fNxjHjcbXA1K4J9sKd1dyv1pidffpUSJRV8rKL8r72x6Z4eCVhWCb3`, revoke (base) `4LwHNg4H9BZ83YPRtcMmbcASPZsi49gCpjerBfV1pUVW2LfDoj5DAmNpSbW5Sg3o6uy2qf4EiGewtGJitDBoyCvU`
- **Latest load test:** round 66, 2026-12-15T15:59Z. 20 players, 100 spectators, 2 workers, API and gateway restarts. Finalized, 1 winner, terminal 7 s after t_end, ack p95 296 ms.
- **Round timing (read model):** see §2.4. Cancel codes: 6007 InsufficientPlayers, 6013 PrepExpired, 6014 NotReady, 6034 SettlementExpired.
- **Devnet rent (current):** 1,081 B = 3,113,175 lamports; 177 B = 785,375 lamports; 256 B = 988,800 lamports.
- **Security testing gaps:** direct commit/undelegate bypass; Pyth signer rotation; TEE clock drift > 1 s; oracle network-level outages; multi-region latency; no independent third-party review.
- **Unverified integrations (not re-run in this audit):** the live PER privacy suite on the current binary; Pyth stream redistribution rights; the hosted deployment (none exists).

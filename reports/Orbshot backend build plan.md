# Orbshot backend build plan

**Scope:** Solana program, MagicBlock private rollup (PER) / VRF / oracle integration, Pyth settlement, backend services. The frontend is out of scope.
**Inputs:** `ORBshot_PRD.md` v1.0, `Orbshot_Money_Flow_and_Architecture_PRD.md` v1.0, plus research into the official docs, crates.io/npm and devnet RPC done on 14 Dec 2026.

---

## Part A — Research findings that change or confirm the PRD

### A1. Verified on devnet today (`getAccountInfo` against api.devnet.solana.com)

| Component | Address | Devnet status |
|---|---|---|
| Pyth Pro/Lazer verifier program | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` | Deployed, executable |
| Pyth Lazer storage (trusted signers) | `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL` | Exists, owned by verifier |
| Pyth Lazer treasury | `Gx4MBPb1vqZLJajZmsKLg8fGw9ErhoKsR8LeKcCKFyak` | Exists |
| MagicBlock Permission program | `ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1` | Deployed, executable |
| MagicBlock Delegation program | `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh` | Deployed, executable |
| MagicBlock VRF program | `Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz` | Deployed, executable |
| VRF base-layer queue | `Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh` | Exists, owned by VRF |
| TEE validator identity (devnet-tee.magicblock.app) | `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo` | From docs, not probed |
| Pricing oracle program (ER feeds) | `PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd` | From docs |

**PM read:** the biggest blocker in the PRD (P0, "Pyth verifier on devnet") is probably solvable. The verifier program and its signer registry exist on devnet. Two things are still unproven: an end-to-end verified transaction, and API entitlement.

### A2. Pinned compatibility matrix (proposed; this resolves the PRD §3.3 Phase 0 deliverable)

| Item | Pin | Why |
|---|---|---|
| Solana/Agave CLI | 3.1.9 | Matches MagicBlock PER and VRF quickstarts |
| Rust | 1.89.0 | Same |
| Anchor | **1.0.2** | Matches the MagicBlock examples |
| `ephemeral-rollups-sdk` (Rust) | **0.18.2**, features `anchor, access-control, vrf` | 0.18.x is the only line that works with the TEE validator (it runs validator 1.1.1). 0.20.x works only with devnet-us (validator 2.0) and needs Anchor ≥1.2.2. |
| `pyth-lazer-solana-contract` | **0.10.0** | 0.10 needs anchor ^1.0 and solana-program ^3. **0.11 needs anchor ^1.2.1 and solana-program ^4, which conflicts with the stack above.** |
| `session-keys` | 3.1.1 | Supports anchor >=0.28,<2 |
| TS: `@magicblock-labs/ephemeral-rollups-sdk` | pin to the 0.18 line to match Rust | `getAuthToken`, `verifyTeeRpcIntegrity`, `ConnectionMagicRouter` |
| TS: `@solana/kit` 8.x, `@anchor-lang/core` matching Anchor, `@pythnetwork/pyth-lazer-sdk` 7.x | — | — |
| Node | 24 LTS | Matches the quickstarts |

The trap: an unpinned `cargo add` installs ER SDK 0.20 and Pyth 0.11, and neither works with the TEE. Commit `Cargo.lock` and document the pins in `docs/compatibility.md` on day 1.

### A3. Corrections and additions the PRD needs

1. **PER permissions (PRD §7.1):** there is no base-layer permission PDA anymore. Each delegated account gets one `EphemeralPermission`. The program creates it **on the ER** with `CreateEphemeralPermissionCpi`, signed by the delegated PDA itself. Pre-fund its rent when `init_shot` runs. Set `is_private: true`, and make the owning wallet the only member. Do not grant `TX_LOGS` or `TX_MESSAGE` to anyone else. There are no groups.
2. **Session keys (PRD §7.3):** a V1 `SessionToken` **can be revoked by any wallet while it is active**, which would let an opponent kill a player's session mid-round. **Require `SessionTokenV2`**, which only its authority can revoke.
3. **VRF (PRD §6):** use the `#[vrf]` and `#[vrf_callback]` macros. Callbacks are signed by the program-scoped identity `PDA(["identity", program_id], VRF_PROGRAM_ID)`, not the deprecated global identity. **Callbacks can arrive late with no age limit**, so the callback must do nothing unless the round is still waiting for VRF. Players must not control `caller_seed`; derive it from the round pubkey and config hash. Each base-layer request costs 0.0005–0.0008 SOL, paid by the keeper.
4. **Live oracle (PRD §5.2):** read feeds **from an ER endpoint**. The base-layer copies are stale and were last written in Aug 2025. Each feed's PDA is `["price_feed","pyth-lazer", "<lazer_id>"]`, with the price stored as an i64 at byte offset 73. **Ignore the account's exponent field** (it always reads +8) and use the exponent from the feed list. The stored `feed_id` is the account's own address. Always pin the address and owner, because anyone can create a new feed account.
5. **Asset pool (PRD P1 blocker):** the MagicBlock feed list includes **all six target assets**, each with exponent −8: BTC=1, ETH=2, SOL=6, DOGE=13, XRP=14, BNB=15. BTC, ETH and SOL support 50ms updates; DOGE, XRP and BNB support 200ms. `fixed_rate@200ms` works for all six. A six-asset pool (15 possible pairs) is possible if live certification passes.
6. **Pyth signed payload (PRD §5.1):** `channel_id` and `timestamp_us` are inside the signed payload, so **the channel is authenticated**. This removes the PRD's hedge. The Ed25519 verify instruction must be a **top-level instruction in the same transaction** and can't be called via CPI. The program calls `VerifyMessage` on the verifier with the instructions sysvar. The endpoint returns 404 when no update matches the timestamp, and the timestamp must be divisible by 200,000µs.
7. **Pyth access:** an API key is required (bearer token). A free Pyth Terminal plan exists, but what each plan covers (price delay, signed historical access, redistribution rights) varies, so it must be confirmed. Hermes now also requires a key (since 26 Aug 2026), so it is not a free fallback either.
8. **Commit/undelegate:** for program-owned PDAs, return happens through the program's own CPI (`MagicIntentBundleBuilder::…commit_and_undelegate`). That means Orbshot controls when records come back. **Gate it with `clock >= t_end` inside PER.** Magic Actions can be chained after undelegation, but they are *not atomic* with the commit and are retried. Use them only to speed things up, never as a correctness path.
9. **ER timing:** ER slots are about 10ms and not guaranteed. **Never measure time in slots.** Clock semantics in PER are still undocumented, so the PER clock drift measurement remains a P0 item.
10. **Possible simplification (Phase 0 check):** every base Solana account can be read inside the ER. If the PER can read the base `Round` account reliably and it is fresh, the separate private `RoundControl` PDA may not be needed.
11. **Different pattern in MagicBlock's sealed-bid auction example:** it picks the winner *inside* the PER by scanning all bid PDAs, then undelegates. Orbshot's spec (reveal all records to the base layer, score there) is more auditable and should stay. The example's "cleanup-gated undelegation" (nothing returns until every record is settled) is worth copying.
12. **Product/compliance note:** the PER blocks traffic by IP geofencing and the OFAC list at ingress. Some players may be unable to submit shots. Disclose this and handle the error in the client.
13. **Missing fixtures:** `scoring_vectors.json` and `reference_model.py` are referenced in the PRD but are not in the repo. They must be recreated in Step 2.

---

## Part B — The 8-step build plan

Each step lists what it delivers, its exit criteria (the gate) and the PRD tests it closes. Steps 3–5 are on-chain and can partly run in parallel once Step 2 lands. Steps 6–7 can start against a localnet IDL once Step 3's interface is frozen.

### Step 1 — Toolchain lock and integration spikes (Phase 0)
**Goal:** prove every third-party assumption on devnet before building on it.
- Lock the matrix in A2. Create `docs/compatibility.md` with CLI output, lockfiles and SHAs.
- Build five throwaway spike programs or scripts, each producing a devnet transaction signature:
  1. **Pyth:** fetch a signed `solana` payload for feeds [1,6] at an aligned past timestamp, then verify it in a minimal Anchor consumer (Ed25519 ix + `VerifyMessage`). Parse price, exponent, confidence and feedUpdateTimestamp. Include adversarial cases: a tampered byte, the wrong timestamp, a missing Ed25519 ix.
  2. **PER privacy:** delegate a PDA to the TEE validator, create an `EphemeralPermission` with `is_private`, write to it from the owner, and **show that a second wallet, a spectator and the public ER RPC cannot read it**. Then commit and undelegate it and read it on base.
  3. **PER clock:** log `Clock::unix_timestamp` from PER transactions against base time and Pyth timestamps. Measure drift and behaviour at second boundaries.
  4. **VRF:** request with the `#[vrf]` macro and receive the callback with `#[vrf_callback]`; record latency; show a spoofed callback is rejected.
  5. **Session V2 in PER:** create a `SessionTokenV2` on base, use it to sign a PER write, then confirm expiry and revocation behaviour.
- Get a Pyth API key and confirm the plan's entitlements in writing (historical signed data, `fixed_rate@200ms`, redistribution).

**Exit gate:** all five spikes have signatures and written results. If the Pyth verification spike or the PER privacy spike fails, **stop and re-plan**; don't continue to Step 3 hoping it gets fixed later.

### Step 2 — Monorepo, shared math and interface contracts
**Goal:** one source of truth for rules, math and schemas before any feature code.
- Set up the repo layout from PRD §14.1: pnpm workspace, Cargo workspace, CI with frozen lockfiles and devnet-only build flags.
- **Scoring core** in Rust (`programs/orbshot/src/math.rs`) and TS (`packages/sdk/math`). Recreate the missing `reference_model.py` and `scoring_vectors.json`, covering negative division, zero movement, half-cell ties, overflow, unequal steps, dust, the no-shot case and an all-tie round. Rust, TS and Python must give identical outputs.
- Settle on a canonical Borsh `Rules` struct and a SHA-256 config hash under the domain `orbshot:config:v1`. Add the PDA helpers, the error-code enum and the event schema.
- `packages/contracts`: JSON Schema, OpenAPI 3.1 skeleton and WebSocket message schemas.
- Volatility calibration script: replay 7 days of history and compute `cell_step_ppb` per asset. **Also measure the tie rate assuming players submit at t≈11.5s**, because players can watch the orb until the lock (see the PM concern from the earlier review).

**Exit gate:** golden vectors pass in all three languages; property tests pass (permutation invariance, entitlements sum to deposits); calibration manifest v1 is drafted. **Closes T05** and part of T16.

### Step 3 — On-chain core: rules, lobby, native SOL escrow, timeouts, claims
**Goal:** the money path works end-to-end on localnet **with no MagicBlock dependency**.
- Accounts: `Config`, `Rules`, `Round`, `Vault`, `Entry` (PRD §8.1), using fixed-size arrays and `InitSpace`.
- Instructions: `initialize_config`, `publish_rules`, `set_pause`, the two-step admin rotation, `create_round`, `join_round`, `seal_lobby`, `cancel_timeout`, `claim_for`, `close_vault`.
- Escrow pattern: deposits use a System Program CPI from the wallet into the program-owned vault PDA. Payouts **change lamports directly** with checked `sub_lamports`/`add_lamports`. The rent reserve is sponsored separately. Liabilities are tracked in fields, never read from the raw balance.
- The state machine is monotonic, terminal states are final, and a cancel at the deadline wins over finalize.
- Tests: LiteSVM (0.18.x) for fast unit and integration tests, plus `anchor test` on localnet. Property tests for conservation and no double claim.

**Exit gate:** on devnet, 3 wallets join; the lobby times out with fewer than 3 and everyone is refunded; claims go only to the original wallet; a donation to the vault is excluded from the pool. **Closes T01–T03, T16 (accounting), T18, T19.** Partial G4.

### Step 4 — On-chain randomness and oracle settlement evidence
**Goal:** a provably random pair and verified, write-once opening and closing prices.
- `request_pair` / `consume_vrf` using the `#[vrf]` and `#[vrf_callback]` macros. `caller_seed` = hash(round pubkey, config hash). The callback is a no-op unless the round is in PREPARING and waiting for VRF. Pair selection by rejection sampling (PRD §6), with the lower asset ID on the X axis.
- Asset registry in `Rules`: Lazer IDs, exponent −8, `cell_step_ppb`, and the ER feed PDA for display metadata.
- `submit_snapshot(kind)`: the transaction carries an Ed25519 ix plus an Orbshot ix that CPIs `VerifyMessage` (pyth-lazer-solana-contract 0.10). Check the **signed** `channel_id`, `timestamp_us == t*1e6`, both feeds present with no extras, price bounds, the exponent, `conf*10_000 <= price*100`, and freshness ≤1s. Snapshots are write-once; an identical replay is idempotent.
- Measure transaction size and compute units for a two-feed signed payload. If it doesn't fit, use the staged path or reduce the requested properties; never drop required fields.
- `schedule_round` and the t0/t12/t18/deadline logic.

**Exit gate:** a real devnet VRF pair; real signed open and close snapshots accepted; forged, stale or wrong-feed payloads rejected. **Closes T04, T11, T12.** G1 and G3.

### Step 5 — On-chain private lane: shots in PER, reveal, scoring, finalize
**Goal:** private 2-shot predictions that are revealed only after t18 and scored on base.
- `init_shot` (base): one blank `ShotRecord` per seat, pre-funded for permission rent. `delegate_shot` to the TEE validator `MTEW…`.
- PER instructions: `init_permission` (`is_private=true`, owner as the only member), `replace_shots(revision, cells)` authorized by the owner or a **SessionTokenV2** (the `session_auth_or` pattern), with clock and readiness checks.
- `seal_and_return_shot` (PER): requires `clock >= t_end`, sets `sealed=true`, and commits and undelegates through `MagicIntentBundleBuilder`. Never enable periodic commits.
- `mark_ready`: verifies delegation records on base (and `RoundControl` or the base Round, whichever Step 1 proved).
- Base: `register_reveal` (checks owner restored, discriminator, bindings, sealed flag, acceptance time in [t0,t12)), `score_entry` (bitmaps, minimum score, winner set), `finalize_round` (requires all seats registered and scored, and ≥3 valid).

**Exit gate:** privacy attack suite passes (opponent, spectator, public RPC, logs, early-seal attempt); a 3-wallet round settles on devnet with a multi-winner case. **Closes T06–T10, T14, T15.** G2.

### Step 6 — Backend core: worker (keeper, evidence, indexer, reconciler) and Postgres
**Goal:** rounds run themselves, but correctness never depends on the backend.
- Postgres 16 migrations for the PRD §11.2 tables. Use `numeric(20,0)` for lamports and BigInt everywhere in TS.
- **Coordinator/keeper:** a loop over on-chain rounds that rebuilds its work from chain state on startup. Job leasing uses `FOR UPDATE SKIP LOCKED` keyed by (round, action, seat). It sends create → seal → request VRF → init/delegate → schedule → mark_ready → seal_and_return → register/score → finalize → claim_for. Transaction sending tracks blockhash and lastValidBlockHeight and **reads state before any resend**.
- **Evidence worker:** at t0 and t_end, POST `/v1/price` (channel `fixed_rate@200ms`, `formats:["solana"]`, aligned µs timestamp), with retries on 404/429/503 bounded by the deadline. A 401/403 alerts and pauses new rounds. Archive raw signed bytes to object storage.
- **Indexer:** subscribe to program logs and accounts on base, backfill with `getSignaturesForAddress`, project state at confirmed and at finalized, and handle rollback of provisional state.
- **Reconciler:** compare expected liabilities with actual vault lamports; on mismatch, alert and pause.
- Separate keys: upgrade/admin, keeper fee-payer (low balance) and storage sponsor.

**Exit gate:** a kill -9 of the worker mid-round recovers with no duplicate effects; indexer replay matches the chain. **Closes T20, T21.** Partial G5.

### Step 7 — Backend edges: API, market gateway, WebSocket, SDK and CLI
**Goal:** the contracts the frontend team builds against, plus a headless client.
- **api (Fastify):** the REST routes from PRD §12.2; SIWS challenge/verify that issues a 15-minute JWT (convenience only); unsigned transaction templates for join, claim and cancel-timeout; proof bundles. Responses use the `{data, meta}` envelope with `as_of_slot`, `commitment` and `stale`.
- **market-gateway:** subscribes to the two ER feed PDAs **on the ER endpoint**. It checks owner and address, decodes the price at offset 73, takes the exponent from the registry, rejects stale or out-of-order updates, publishes at ≤10Hz, and reports `BASELINE_PENDING` until the opening snapshot is verified, and `STALE` when data stops.
- **WebSocket `/v1/stream`:** sequence and epoch numbers, snapshot on gap, 15s heartbeat, bounded per-client queues. **No shot data, ever.**
- **`@orbshot/sdk`:** PDA helpers, math, `buildJoinRound`, `buildReplaceShots` (signed locally with the session key, sent directly to `devnet-tee…?token=` after `verifyTeeRpcIntegrity` + `getAuthToken`), `buildClaimFor`, `buildCancelTimeout`, `verifyResult`.
- **CLI** built on the SDK, so a full round can be played without a frontend.

**Exit gate:** contract tests for every route and WebSocket message; a 3-wallet round played entirely from the CLI. **Closes T13, T22.** Most of G6.

### Step 8 — Hardening, observability and release gates
**Goal:** prove every gate with evidence and ship to devnet.
- **Full devnet runs:** 3 wallets and 20 wallets, with 100 spectators. Measure PER ack p95, tick age, time to a terminal outcome after t18, compute units and transaction size.
- **Chaos tests:** PER offline, worker off, oracle withheld, late VRF, duplicate jobs. In every case, refunds via `cancel_timeout` and `claim_for` must work **with the API and PER stopped**.
- **Security review** of every money mutation and CPI: account substitution, signer and owner bypass, early reveal, forged return, double claim, rent drain. Use verifiable builds, a restricted upgrade authority, and pause upgrades during active rounds.
- **Observability:** OpenTelemetry, Prometheus, and the alerts from PRD §14.4.
- **Release:** publish the deployment manifest, IDL, SDK, OpenAPI, test report, a public proof bundle and a known-limitations doc (TEE trust, upgrade authority, Sybil and no-shot griefing, geofencing).

**Exit gate:** G1–G7 signed off with transaction signatures. **Closes T17, T23–T25.** Release.

---

## Part C — Sequencing and staffing (suggested)

| Step | Depends on | Indicative effort (1 engineer) | Can run in parallel with |
|---|---|---|---|
| 1 Spikes | — | 2–3 days | — |
| 2 Foundation | 1 (versions) | 1–2 days | end of 1 |
| 3 Escrow core | 2 | 2–3 days | 6 (schema) |
| 4 VRF + oracle | 1, 3 | 2 days | 5 |
| 5 PER lane | 1, 3 | 3–4 days | 4 |
| 6 Worker/indexer | 3 IDL | 3 days | 4, 5 |
| 7 API/gateway/SDK | 3 IDL, 6 | 3 days | 5 |
| 8 Hardening | all | 3+ days | — |

That is roughly 3–4 weeks for one engineer, or about 2 weeks for a team of three (protocol, PER, backend). **The 7-day hackathon plan in the PRD is only realistic if Step 1 passes cleanly in the first two days.** If time runs short, cut multiple rooms, Redis, Magic Action cranks and batch claims. Never cut G1 (oracle) or G2 (privacy).

## Part D — Still-open risks after this research

1. PER clock semantics and drift are undocumented, so this must be measured (Step 1.3).
2. The Pyth plan's entitlements for signed historical data and redistribution are unconfirmed.
3. The two-feed signed payload plus verification may not fit within transaction size or compute limits (measure in Step 4).
4. Whether a `SessionTokenV2` on base is visible and fresh inside PER, and how fast revocation propagates.
5. A gameplay risk: because players can watch the orb until t12, many are likely to cluster on the same cells and tie. Calibrate cell widths with this in mind (Step 2).
6. MagicBlock is moving the TEE to validator 2.0 (SDK 0.20). Expect a migration and keep the version pins in one place.

## Sources
- MagicBlock docs index: https://docs.magicblock.gg/llms.txt
- PER quickstart (versions, validators, auth flow): https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/quickstart.md
- PER authorization / access control: https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/introduction/authorization.md , https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/access-control.md
- Sealed-bid auction / RPS templates: https://docs.magicblock.gg/pages/templates/sealed-bid-auction.md , https://docs.magicblock.gg/pages/templates/rock-paper-scissors.md
- VRF quickstart, best practices, pricing: https://docs.magicblock.gg/pages/verifiable-randomness-functions-vrfs/how-to-guide/quickstart.md , …/how-to-guide/best-practices.md , …/introduction/pricing.md
- Oracle overview and implementation: https://docs.magicblock.gg/pages/tools/oracle/introduction.md , https://docs.magicblock.gg/pages/tools/oracle/implementation.md
- Oracle feed list: https://github.com/magicblock-labs/real-time-pricing-oracle/blob/main/pyth_lazer_list.json
- Session keys (V1 vs V2 revocation): https://docs.magicblock.gg/pages/tools/session-keys/how-do-session-keys-work.md
- Pyth signed price at timestamp: https://docs.pyth.network/api-reference/on-chain-updates/signed-price
- Pyth Solana verification: https://docs.pyth.network/pro/use-prices-on-blockchain/solana
- Pyth payload reference, API key, rate limits: https://docs.pyth.network/pro/payload-reference , https://docs.pyth.network/pro/acquire-api-key , https://docs.pyth.network/pro/rate-limits
- crates.io (anchor-lang, ephemeral-rollups-sdk, pyth-lazer-solana-contract, session-keys, litesvm) and npm registry, queried 14 Dec 2026
- Solana devnet RPC `getAccountInfo` checks, 14 Dec 2026

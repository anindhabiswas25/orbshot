# orbshot. — Product Requirements & Engineering Specification

**Version:** 1.0 | **Date:** 14 December 2026 | **Status:** Implementation baseline; integration gates open  
**Audience:** Protocol, backend, infrastructure, QA and security engineers  
**Network:** Solana devnet + MagicBlock devnet only  
**Scope:** Entire non-frontend system, including client-facing contracts and an executable acceptance strategy.  
**Product:** Two assets. Two shots. 18 seconds.

> Normative language: MUST = required for release; SHOULD = recommended; MAY = optional. Numerical performance targets and configuration defaults are proposed, not measured. Third-party integration references were reviewed on the document date; no deployed Orbshot program, funded wallet or live integration was tested in preparing this document. Do not treat example identifiers as deployed Orbshot addresses.

## Contents

1. Product definition and requirements
2. Configuration and market arena
3. Architecture, boundaries and trust model
4. Round lifecycle and timing
5. Oracle protocol and volatility calibration
6. VRF and pair selection
7. Confidential execution and session authorization
8. Solana program accounts and instruction contracts
9. Native SOL escrow and settlement
10. Deterministic scoring and reference vectors
11. Backend services and persistence
12. HTTP, WebSocket and SDK contracts
13. Reliability, edge cases and threat model
14. Deployment and operational runbook
15. Verification, test matrix and release gates
16. Engineering work plan and scale strategy
17. Official references and outstanding decisions

---

## 1. Product definition and requirements

Orbshot is a multiplayer joint-market prediction game, not a DEX, spot exchange, derivatives venue, liquidity pool or investment product. Each player deposits an equal amount of native devnet SOL into an isolated program-controlled round vault. Two distinct USD-denominated reference assets are selected through MagicBlock VRF. Their percentage movements from a fixed opening snapshot form the horizontal and vertical coordinates of a moving orb. During seconds 0–12 each player can register or replace up to two distinct prediction cells for no additional entry charge. During seconds 12–18 predictions are immutable. At second 18 a fixed signed market snapshot determines the true final coordinate. The closest valid prediction wins; tied wallets share the funded pool. Every player gets at most one payout share. No assets are purchased and no market PnL is generated.

### 1.1 Objectives

- One complete multiplayer round with 3–20 wallets, live market data, genuine VRF, confidential prediction state and native SOL settlement on devnet.
- Deterministic rules and a public post-round proof that a third party can independently recompute.
- No backend custody, no discretionary winner selection, no withdrawal keys for escrow, and no fees deducted from the prize pool.
- Recovery without the availability of the official web API, database or keeper: after a fixed deadline anyone can trigger a base-layer cancellation and each original wallet can receive its refund.
- Professional developer interfaces, observability, reproducible build, repeatable devnet smoke tests and documented dependency versions.

### 1.2 Non-goals

Frontend design/implementation, mainnet, real-money gaming, fiat or onramp integration, custom token, wrapped SOL, staking, leverage, LPs, referrals, NFT rewards, automatic re-entry, paid extra shots, exchange trading, odds, and custody of users' keys are excluded. No economic value or redemption is promised for devnet SOL. Real-value deployment requires a separate legal, compliance, economic and independent security assessment; it is not an environment toggle in this release. Devnet can reset and has no production SLA.

### 1.3 Personas and jobs

Player: join, authorize a scoped session, submit one or two shots, receive authoritative acknowledgment, observe the round, verify result, claim SOL if entitled. Spectator: read public state and live orb with no wallet. Operator: fund infrastructure accounts, publish versioned configurations, monitor, pause new rounds, retry work; cannot redirect active funds or choose a winner. Independent verifier: derive PDAs, read finalized state, verify snapshot and VRF references, recompute ranking and payout. Engineer: deploy and operate with published IDL, SDK, config manifest and tests.

### 1.4 Functional requirements

| ID | Requirement | Acceptance |
|---|---|---|
| F01 | Native SOL join | Exact entry lamports moved once from signed wallet to round vault; roster entry atomically recorded. |
| F02 | Min/max participants | Minimum 3 distinct funded wallets; maximum 20; no late joins. |
| F03 | Pair randomness | One VRF request per round; result deterministically selects distinct enabled assets from frozen registry. |
| F04 | Fixed arena | 9×9, 81 cells, frozen axis scales and mapping per round. |
| F05 | Live market | Orb moves from t0 to t18 using two authenticated source feeds; public stream is indicative. |
| F06 | Private shots | Each participant can replace 0–2 distinct cells until t12; no access to other shots before end. |
| F07 | Deadline | PER execution clock enforces half-open input interval [t0,t12); base result cannot publish before t18. |
| F08 | Exact oracle snapshots | Opening and closing prices authenticated, feed IDs and timestamps fixed; no latest-price substitution. |
| F09 | Ranking | Normalize axis movement, compare best shot per wallet, share equal best score. |
| F10 | Funds | Refund ineligible entries, settle valid pool; no double claims, no admin sweep of liabilities. |
| F11 | Liveness | Timeout refunds on base even when PER or backend fails; no partial settlement. |
| F12 | Verification | Public result includes roster, predictions, prices, rules, scores and claim state, plus proof references. |
| F13 | UX contracts | Stable API, websocket sequence, versioned IDL, transaction templates; no private shot data on public channels. |
| F14 | Devnet only | Explicit network/program pinning; refuse other clusters and prohibit real-value deployment in CI. |

## 2. Configuration and market arena

### 2.1 Initial defaults (freeze when creating a round)

| Setting | Initial value / unit |
|---|---|
| Network | Solana devnet, MagicBlock devnet |
| Entry | 100,000,000 lamports = 0.1 devnet SOL |
| Players | min 3, max 20; distinct public keys, not verified humans |
| Lobby timeout | 60 seconds from creation; start when full or deadline if eligible |
| Preparation timeout | 90 seconds after lobby seal |
| Start lead | At least 15 seconds after schedule creation; require PER readiness before t0 |
| Round | 18 seconds; prediction 12, suspense 6 |
| Settlement deadline | t18 + 120 seconds; at boundary timeout wins |
| Grid | 9 columns × 9 rows; 0-based cell IDs 0–80 |
| Shots | max 2 distinct; one entry covers both; zero allowed before deadline only |
| Fee | 0 bps (network fees/storage deposits separate) |
| Price channel | Pyth Pro fixed_rate@200ms, subject to entitlement and verification gate |
| Price scale | integer returns in parts per billion (ppb); coordinates in 1/1,000,000 cell units |
| Snapshot freshness | initial max 1,000,000 µs per feed; signed feed update timestamp required |
| Snapshot confidence | initial confidence/price ≤ 100 bps; required signed confidence field |
| Price bounds | positive mantissa ≤ 10^15; exponent fixed by asset profile, within [-12,0] |
| Maximum absolute return | 1,000,000,000 ppb (100%); beyond bound cancel as invalid v1 observation |
| Max active rounds | one public room, one active unresolved round initially |
| Claim period | No expiration or forfeiture in v1; claim may be sponsored by anyone |

All configuration values are versioned. Only future rounds can use an updated configuration. No privileged override of a locked round. A configuration hash commits to canonical Borsh serialization of all rule fields, feed IDs, exponent, scale, timing, fee and program version. Use SHA-256 with domain `orbshot:config:v1`. Publish manifest before accepting deposits.

### 2.2 Assets and registry

Target 4–6 liquid 24/7 crypto/USD feeds: BTC, ETH, SOL and candidates XRP, DOGE, BNB. These are candidates, not a claim of availability. MagicBlock's oracle repository lists BTC/USD, ETH/USD, SOL/USD and USDC/USD examples [M4]. Use BTC, ETH, SOL as the explicitly disclosed reduced-pool fallback for MVP only if the fourth volatile feed fails certification; do not silently include USDC to pad the pool. For intended full product require at least 4 certified feeds. The registry contains `asset_id:u16`, ticker, immutable Pyth Lazer numeric feed ID, MagicBlock price account pubkey, expected owner/program, expected internal feed identifier, fixed exponent, `cell_step_ppb:u64`, channel, active flag and profile version. Distinguish Pyth Core 32-byte identifiers, Lazer numeric IDs, and MagicBlock account keys; never substitute them by assumption. Feed owner and actual account layout must be verified on the chosen deployment.

Example documented MagicBlock ER account keys (not proof of live availability or PER accessibility):

| Asset | Account key from [M4] |
|---|---|
| SOL/USD | ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu |
| BTC/USD | 71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr |
| ETH/USD | 5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG |

Before enabling an asset, record registry proof: provider ID, source mapping, program owner, expected account type, signed price schema, channel entitlement, exponent, test sample, and 24-hour freshness/availability result. Freeze sorted ascending asset IDs at round creation. Disable an asset only for future rounds.

### 2.3 Cell representation

Cell IDs row-major, top-left 0, bottom-right 80. `row=id/9` integer floor; `col=id%9`. The target center is `(col-4,4-row)` in cell units. Cell 40 is center. Positive X means asset A rises; positive Y means asset B rises. Outer center at ±4 cells; visual boundary at ±4.5 cells. Exact boundary uses nearest cell center with ties resolved by smaller row-major ID for decorative highlight only; scoring uses the continuous normalized coordinate and never this visual tie rule. If outside the grid, show an overflow direction and raw return; no clipping in scoring. A 9×9 grid fits the initial interaction budget; a 7×7 or 11×11 rule version can be tested later, never switch size mid-round.

### 2.4 Volatility calibration

Use asset-specific cell widths, not equal raw percentage axes. For v1 prefer a versioned pre-calibrated registry rather than dynamically trusting an operator to choose each round's scale. Offline replay uses 7 days of historical 18-second returns sampled on nonoverlapping aligned windows; require at least 5,000 valid samples per asset. Compute 95th percentile of absolute returns, divide by 4, round upward to nearest 1,000 ppb, clamp between 5,000 and 2,000,000 ppb per cell. Example only: BTC 200,000 ppb (=0.02% per cell), SOL 500,000 (=0.05%). Store dataset period, sample count, percentile, code version and hash of replay input in a manifest. Evaluate center-cell occupancy, overflow fraction, exact-hit/tie rate and cross-asset correlation; don't assume a larger grid solves clustering. Target 5–15% overflow and <40% center cell occupancy as exploratory goals; adjust calibration after testing. Publish revised configuration before new deposits. Fully onchain dynamic calibration is out of scope; it would require independently verifiable historical input and a versioned calculation.

## 3. Architecture, boundaries and trust model

```mermaid
flowchart TD
  W[Wallet / client SDK] --> B[Solana devnet: Orbshot program]
  W --> P[MagicBlock PER: private shot accounts]
  B --> V[Native SOL round vault]
  B --> R[MagicBlock VRF]
  M[MagicBlock public ER oracle] --> G[Market gateway]
  G --> W
  Y[Pyth signed exact-time prices] --> K[Keeper / evidence submitter]
  K --> B
  P -->|commit + undelegate after t18| B
  B -->|authoritative events + reads| I[Indexer / PostgreSQL]
  I --> A[REST + WebSocket API]
  A --> W
  K --> P
  K --> B
```

### 3.1 Source-of-truth matrix

| Concern | Authoritative | Not authoritative |
|---|---|---|
| Deposit, roster, vault, payout, refund | Solana program and finalized accounts | PostgreSQL, UI, keeper |
| Asset pair | Validated VRF callback + frozen registry | Server RNG |
| Shot acceptance and privacy | PER execution, permissions, session validation | Browser clock, REST request |
| Market animation | MagicBlock oracle stream with source timestamp | Client interpolation / local time |
| Opening/closing price | Exact-time Pyth signed payload verified by Solana program | Latest RPC price, server JSON, UI orb |
| Winner | Base program deterministic calculation over committed shot state | Backend ranking or admin signature |
| Availability | Multiple independent callers + fixed onchain timeout | Single backend process |

Use one Rust/Anchor program with clearly separated base and PER instructions (same program deployed/executable on target environments; verify). Base `Round`, `Vault` and `Entry` accounts are NEVER delegated. Only private prediction records and a private round-control account, if required by SDK, are delegated. Native SOL is never wrapped, bridged or delegated. This intentionally separates finance from confidential execution and avoids assuming eSPL custody is compatible with native SOL.

PER is TEE-backed, not zero knowledge. Trust includes MagicBlock validator/attestation and permission program, its commit/undelegate correctness and time source; Pyth signed data and its authorized signer registry; Solana execution and finality; VRF service delivery. A malicious or unavailable infrastructure provider can withhold work and force refunds, and a compromised execution environment may expose selections. Do not market the system as trustless, perfectly fair, bot-proof, or immune to censorship. A backend is a convenience layer, not a custody or winner authority. Direct signed transactions remain possible without API.

### 3.2 Integration choices and mandatory proofs

- Public live market via MagicBlock ER oracle [M3,M4]. It documents 50–200ms updates depending on asset, not a guaranteed client latency. Public account snapshots may be latest-only, not a historical archive. Do not infer subsecond signed publisher timestamp from an RPC receive time.
- Base settlement via Pyth Pro signed historical payload [P1,P2,P3]. This decouples correctness from PER price-account visibility and scheduler timing. Must prove exact-time signed payload, correct feed identities, confidence and update timestamps, verifier program deployment and trusted signer registry on **devnet**. No server-signature substitute in the public build.
- PER protection via official sealed auction and rock-paper-scissors patterns [M5,M6]; must prove owner-scoped permissions, write authorization, privacy of logs/transaction details, commit after close, and base-layer account owner restoration. If a PER account cannot be written by a user without exposing others, redesign the private account layout and retest; do not bypass privacy with plaintext DB.
- Use session keys [M7] for prediction only; VRF [M8]; keeper for time transitions. Native cranks/Magic Actions [M9] are optional accelerator only after validation of compatibility; base timeout must not rely on them.

### 3.3 Developer environment

Rust stable/toolchain and Solana/Agave CLI matched to a pinned Anchor release; Anchor CLI/Rust/TS versions must match; MagicBlock Rust and TS SDK and VRF SDK pinned to proven example commits; Node LTS, pnpm workspace, TypeScript strict, Fastify API, PostgreSQL 16+, Redis optional (non-authoritative fanout/cache), Docker Compose, OpenTelemetry + Prometheus. The exact compatibility matrix is a Phase 0 deliverable: do not select arbitrary latest dependencies together. Record lockfiles, upstream commit SHA, CLI output, program IDs and successful integration signatures in `docs/compatibility.md`. Use BigInt in TS for lamports, integer prices, timestamps and scores; JSON uses decimal strings for 64-bit+ numbers. No floating-point in consensus logic.

## 4. Round lifecycle and timing

### 4.1 States and transitions

| State | Entry/transition | Guard and actions |
|---|---|---|
| OPEN | `create_round` | Freeze config, initialize vault, set lobby deadline, count=0. |
| PREPARING | `seal_lobby` | At full capacity or lobby deadline; require ≥3; freeze roster in join order, request VRF once, create/prepare private state. |
| SCHEDULED | `schedule_round` | VRF complete, frozen pair, all private records initialized; choose t0 according to rule below. |
| ACTIVE | Derived from time / `mark_ready` before t0 | Start only if delegation readiness confirmed in base and PER; t0 ≤ clock < t12. Opening proof may arrive after t0. |
| LOCKED | Derived | t12 ≤ clock < t18; no shot changes, no public reveal. |
| SETTLING | `submit_snapshot` / `register_reveal` | t18 ≤ clock < settle_deadline; obtain exact proofs, commit private records, register all roster entries, score. |
| FINALIZED | `finalize_round` | All reveals and snapshots valid, ≥3 valid wallets, canonical accounting; immutable outcome and claim amounts. |
| CANCELLED | `cancel_timeout` / deterministic early cancel | Min not met, missed preparation/ready deadline, invalid committed participation count, or settlement deadline expires. Return all entries; no discretionary late cancellation. |

`ACTIVE` and `LOCKED` may be derived rather than separately persisted; transactions check time regardless of state label. All states transition monotonically. Terminal states cannot be reopened. Use a `RoundStatus` enum plus explicit readiness, VRF, snapshot and reveal flags. Never allow retry to change pair, scale, start time or roster. No cancellation of a properly completed result. `cancel_timeout` is permissionless after its guard; if result and timeout race, at exactly deadline finalize rejects and timeout succeeds. No early abort simply because an oracle HTTP request failed; retry until deadline, then refund if proof unavailable.

### 4.2 Schedule and time authority

`seal_at` uses base `Clock.unix_timestamp` seconds. After VRF and account setup, `schedule_round` chooses `t0 = base_clock + 15` seconds exactly (integer seconds align to 200ms channel); require `t0 < prep_deadline`. Set `t_lock=t0+12`, `t_end=t0+18`, `settle_deadline=t_end+120`. Store in base immutable round plus matching immutable private round header. Since delegation may need time, require preparation and schedule propagation/confirmation before t0, otherwise anyone can cancel after t0 if readiness false. Never move t0 after assignment. Ensure users receive schedule before start. No shot execution until ready state is mirrored and verified.

Input time is **PER Clock**, not client submission timestamp; accept only if `ready && t0<=clock<t_lock`. Reveal instruction uses `clock>=t_end` and base also refuses register before t_end. Base and PER clocks can diverge: Phase 0 MUST measure clock semantics, drift, ability to read Clock and early/late boundary behavior against the signed price timestamps. If a reliable common time mapping cannot be established, release is blocked; do not claim exact 12 seconds based on wall-clock alone. Define client advisory cutoff 500ms before t_lock to improve confirmation odds; program window remains unchanged. Timestamps UTC unix seconds; Pyth payload uses microseconds. Store conversion as checked `u64` multiplication by 1,000,000. Backend uses monotonic timers for wakeups, NTP for telemetry, but never supplies authoritative game time.

### 4.3 E2E sequence

1. Operator initializes config/registry and treasury for infrastructure fees. Permissionless keeper creates a lobby using current configuration. Wallet obtains devnet SOL and reads entry+network costs. Wallet signs `join_round`; program transfers exact lamports to vault and creates entry atomically.
2. Lobby seals when full or after timeout. If under 3, cancel. Persist immutable roster, request VRF. On callback, validate request and derive asset pair. Initialize blank private records for every roster seat; no shots yet. Schedule t0 and copy immutable config/roster context to PER using verified integration. Delegate records with per-wallet permissions; check readiness on base using validated delegation records, not backend booleans. Phase 0 must establish an SDK-supported way to carry schedule and readiness into PER without a mutable server assertion.
3. At t0, market stream begins normalized coordinates as opening evidence becomes available. `submit_snapshot(OPEN)` can be submitted from t0 until deadline; exact signed t0 values are immutable once accepted. Price stream is indicative until validated baseline available; no fabricated coordinates. If baseline absent beyond proposed 2-second service threshold, show data delayed; allow contract-defined shots to remain valid and eventual timeout refund if proof never arrives. No manual cancellation triggered by frontend.
4. Player signs session-authorized shot updates directly to TEE endpoint. PER program validates roster, permissions, session signer, round, time and monotonic revision. The latest successfully executed update before t_lock is final. No separate confirmation needed. Clients must distinguish queued/submitted/accepted/locked.
5. At t_lock, private records freeze logically. Orb continues through t_end. At t_end, fetch exact signed closing snapshot; commit and undelegate all private records after local close. Base `register_reveal` only accepts original canonical account returned to program ownership with locked immutable content. Include zero-shot records for all participants. Missing account is not interpreted as zero.
6. Base registers one or more records per transaction, computes scores onchain (or stores immutable revealed cells until computation), accumulates valid count and minimum score/winner bitmap. When all seats registered and both snapshots present, `finalize_round` recomputes/validates results and sets terminal claim entitlements. If valid count below 3, deterministic cancellation; if settlement fails to complete by deadline, refund all. Partial reveal never enables partial payouts.
7. Keeper attempts payouts to original wallet addresses via permissionless `claim_for`; each player can also claim directly. Indexer confirms and reconciles. Round remains terminal even if claims fail temporarily; retry safely. Archive verification bundle after finality. Open next lobby only after prior terminal state; unclaimed liabilities remain in their own vault.

## 5. Oracle protocol and volatility calibration

### 5.1 Settlement evidence contract

Use the same Pyth Pro/Lazer feed IDs for both live ER display and signed base settlement; verify actual equivalence of the source mappings. The historical signed endpoint is `POST https://pyth-lazer.dourolabs.app/v1/price` [P1]. The service obtains API credentials independently; exact timestamps must align to channel interval. Example request (replace IDs from certified registry):

```json
{
  "channel": "fixed_rate@200ms",
  "formats": ["solana"],
  "properties": ["price", "exponent", "confidence", "feedUpdateTimestamp"],
  "timestamp": 1797206400000000,
  "priceFeedIds": [1, 2],
  "ignoreInvalidFeeds": false,
  "jsonBinaryEncoding": "base64",
  "parsed": true
}
```

The timestamp and IDs above demonstrate request shape, not real round evidence. The unsigned parsed JSON is informational. The signed binary is what the base program must validate. Never accept a user-provided parsed price, `signature_verified: true` flag, or backend signer as an oracle. The exact verifier flow must follow the official Solana/Lazer SDK [P2,P3]: Ed25519 verification instruction, verified message parsing and trusted signer validation via the official deployed verifier/registry as appropriate to the pinned version. Validate instruction position, offsets, message bytes, signer and program ownership according to SDK; a successful arbitrary Ed25519 instruction alone does not prove a Pyth price. No unchecked deserialization of a caller-selected account. If signed payload exceeds transaction limits, use the official supported staged verification method or block release; do not drop required fields.

For `OPEN`, expected timestamp is exactly `t0*1_000_000`; for `CLOSE`, exactly `t_end*1_000_000`. Require correct signed channel/format metadata where encoded; if channel isn't part of the signed format, enforce the exact timestamp, configured feed IDs, required fields and any other authenticated semantics; do not claim unsigned channel is cryptographically verified. Require both unique requested feeds present in the same signed update; no duplicate, substituted or missing feed; additional signed feeds may be rejected for canonicality. Check `0 < price <= 10^15`, exponent equals pinned exponent, `confidence >= 0` and `confidence * 10_000 <= price * 100`, using checked wide arithmetic. For each feed, `0 <= snapshot_timestamp_us - feed_update_timestamp_us <= 1_000_000`. If either field is missing or unsupported in the verified payload, certification fails. This prevents carried-forward or future data from being treated as fresh. No fallback to last known price, next update, alternative provider or server interpolation. Reject wrong timestamp even if price is numerically plausible. Reject capture before intended boundary (base Clock). Both opening and closing evidence are write-once; identical replays idempotent, conflicting authenticated values trigger an incident and must not replace the first accepted proof. A provider signing inconsistent data at the same time is a residual trust risk; stop creating new rounds and investigate, not manually rewrite a finalized result.

Persist `Snapshot {kind, timestamp_us, feed_a_id, feed_b_id, price_a, price_b, exponent_a, exponent_b, conf_a, conf_b, updated_a_us, updated_b_us, payload_hash, verifier_id}` in base round or a canonical evidence PDA. Archive original signed bytes and transaction signatures in object storage and public verification bundle; base program must not depend on archive availability. Publish price provenance. The proof may arrive after t18; it still must describe t18 exactly. Any eligible caller can submit it before the settlement deadline. Retry 404/429/503 with exponential backoff and jitter, bounded by deadline; 401/403 alert and halt new rounds until fixed. If the exact update never arrives, refund, not estimate.

### 5.2 Live display feed

`market-gateway` subscribes to two allowlisted MagicBlock public ER price accounts using RPC account subscriptions, verifies expected program owner, discriminator/layout, embedded feed identity and available source timestamp. Read raw data using the documented SDK decoder, not assume `jsonParsed` support. Validate freshness and monotonicity of source timestamps; discard stale/out-of-order/duplicate updates; only publish after both axes have a sufficiently fresh value (target max 1s age and 500ms skew when source timestamps support it). If exact millisecond fields are not present in ER data, preserve available precision and report reduced quality; never synthesize a publisher timestamp. Start position is (0,0) by definition at t0; until signed opening values are received and verified, mark stream `BASELINE_PENDING` and do not present an unverified baseline as final. Public ER data is for visualization, not an input to payout. If public feed temporarily stalls, mark `STALE`, freeze display, do not fabricate movement. Contract still evaluates exact signed snapshots; users need to understand temporary display unavailability does not automatically invalidate a round. A hard outage before opening should stop new lobbies. If stronger gameplay fairness is desired during live outages, implement an objectively verifiable onchain outage policy in a later version; backend-only outage assertions cannot invalidate a valid completed round.

The client gets both current raw prices and continuous coordinate values, a monotonically increasing sequence number, source timestamps, age, quality and round ID. Downsample at most to 10Hz for public clients while preserving latest updates. Smooth rendering is a frontend concern; no onchain transaction per animation frame. The final result always snaps to the verified close coordinate.

### 5.3 Certification steps

1. Obtain API entitlement for all requested feed IDs, channel and Solana-signed historical format. Fetch a recent aligned exact timestamp for two feeds and record HTTP status, signed payload and parsed properties. Repeat on the minimum asset set.
2. Deploy or locate official Pyth verifier on devnet and confirm its program ID, executable flag, signer registry and verification rules. Submit verified message to a minimal Anchor proof consumer. Test correct and adversarial inputs. Prove the exact timestamp and all needed fields are authenticated, not merely present in parsed JSON.
3. Compare live MagicBlock ER source mapping to signed Pyth values for synchronized observations, noting precision and aggregation differences. Certify feed IDs and owner onchain, confirm fourth volatile asset before full registry launch.
4. Record 24 hours of stream health and historical retrieval latency; run deterministic replay and choose frozen cell steps. Confirm expected API rate limits and data redistribution license. Do not publish provider credentials or restricted data in the repo.
5. If Pyth Pro verifier is unavailable on devnet, public release is blocked until engineering approves a revised, fully authenticated fixed-timestamp oracle protocol. Pyth Core/Hermes has different semantics (first update at or after requested timestamp [P4]); it is not a drop-in replacement. A local mock may be used for tests only and must be conspicuously labeled, compiled out of the devnet release.

## 6. VRF and pair selection

Use MagicBlock Solana VRF request/callback [M8]. Store immutable round ID, config hash, ordered asset IDs, request identifier/seed and callback status. Request after roster seal and before t0; no discretionary reroll, no request based on predicted winner. Validate actual SDK callback identity signer, expected program, request binding and one-time flag; do not accept a regular operator-signed randomness instruction. A delayed callback after preparation expiry fails or is ignored according to SDK; it must never reopen a cancelled round. If randomness fails delivery, timeout refunds all.

Selection is uniform over unordered pairs. For N assets, list `(i,j)` lexicographically for `i<j`, count `m=N*(N-1)/2`. Use rejection sampling of a u64 word read little-endian from SHA-256(`orbshot:pair:v1` || round_pubkey || vrf_random_bytes || counter_u32_le), with `limit = floor(2^64/m)*m` computed in u128. Reject `word>=limit`; increment counter (bound 32 attempts, error and eventual refund if exhausted); index=`word % m`. Assign lower asset ID to X, higher to Y. Six assets give 15 pairs, four give six. Deterministic orientation is intentional; no operator axis swap. Publish VRF request and callback transaction signatures and output bytes after callback; verifier recomputes pair. Fair randomness here means reproducible selection under VRF trust assumptions, not guaranteed equal asset pairs across a short sequence.

## 7. Confidential execution and session authorization

### 7.1 Private account lifecycle

Use one private `ShotRecord` PDA per entry, plus a private `RoundControl` PDA for immutable schedule, readiness and rules. Each `ShotRecord` initialized on base as empty (all fields except identity and configuration zero), then delegated to the target TEE validator; create explicit permission PDAs using supported MagicBlock SDK patterns [M5,M6,M10]. Disable unintended periodic public commits; initial public copies must contain no choices. Never delegate vault, entry or base round. Base instructions must reject edits to private choice fields while base-owned except defined initialization/verification paths; after return no update instruction may operate outside the authenticated execution context. Phase 0 must prove supported execution-context detection or equivalent capability/account owner constraints; deployment MUST NOT allow the same shot instruction to expose predictions on ordinary public base or ER RPC. Do not rely on a caller-provided boolean indicating PER.

`RoundControl` has read-only public game metadata but lives in PER if needed for local clock and readiness. Validate `round`, `config_hash`, schedule and frozen roster index against initialized records; no mutable admin path changing them. Each private account accessible to the rightful wallet/session (through SDK permission model) and required TEE execution; other players, public API and operator must not receive raw shots. Keep service access to private payloads disabled, including debug endpoints and logs. Do not give a generic service signer read permission merely for settlement; use program-driven reveal. Actual permission flags, TEE authentication challenge, validator attestation, session authorization interaction and routing must be proven using pinned examples; don't guess their ABI.

### 7.2 Shot update semantics

`replace_shots(round, revision, cells[0..2])` is a full replacement, not an append. Accept [] while input open to clear picks; final [] = no valid prediction. Require unique indices 0–80, exact canonical ordering ascending, length 0–2. Reject duplicate cells and unknown values. Each wallet has one record; roster and seat index fixed. `revision:u32` begins 0; accepted update requires `revision == previous+1` (or exact idempotent replay of the same revision and bytes); same revision with different cells rejects. Client retries same signed transaction when possible; if acknowledgment uncertain, read authorized record before issuing a new revision. No backend timestamp used. Store `last_accepted_clock`, revision, cells and length. An update cannot change identity, fee, recipient or amount. Neither a user nor admin can amend after t_lock. At t_end permissionless keeper triggers `seal_and_return_shot` which marks immutable `sealed=true` and commits/undelegates canonical private state; base verifies returned account and sealed state. No early reveal or periodic plaintext commit. Return `RoundControl` only when all records are frozen/returned or terminal cleanup is needed. Do not claim support for atomic batch commit unless proven.

For a successful reveal, the base must see expected PDA, original program owner after return, discriminator, exact `round`, `wallet`, `seat`, `config_hash`, revision, sealed flag, valid cell array and last acceptance time within [t0,t_lock) if nonempty. Verify SDK delegation lifecycle/commit authenticity as supported, prevent a forged or locally reinitialized record from satisfying reveal. Verify no writable alternative path can reset or seal a blank base copy without authentic PER execution. Base never treats an unreturned/delegated or absent account as zero shots. A legitimate zero-shot record must be sealed and returned too. All records are required so the keeper cannot omit a rival to alter payouts. If any record is unavailable at deadline, cancel all.

### 7.3 Session keys and wallet authentication

Use MagicBlock scoped session token and ephemeral signer [M7]. Wallet signs join and session creation. Scope session to Orbshot program, owner, active round or explicit round allowlist in Orbshot checks; maximum validity 5 minutes and no authority over transfers, account closures, claims to alternate recipients, config, or delegation permissions. Verify session token account owner, authority, target program, signer binding, expiry and revocation on the execution layer. A session token scoped only at program level is insufficient by itself; instruction-level validation remains mandatory. Before enabling fast session updates prove session/permission accounts are visible in PER and revocation semantics; if revocation cannot propagate in time, use short expiry and disclose limitation or require wallet-signed shots on PER until certified. No raw wallet seed/private key to backend; session private key client-controlled. Separate API wallet challenge from onchain session key; HTTP JWT authorizes convenience API only, never transfers or shot acceptance.

### 7.4 Privacy acceptance

Two distinct wallets and a third spectator must attempt unauthorized account reads, transaction detail queries, logs, websocket subscriptions, base account reads and router routing before t18. Confirm owner can retrieve own acknowledged selection and cannot see others. Confirm scheduler/keeper and API logs carry no plaintext shots. Verify after t18 committed accounts reveal data as intended and base scoring matches. If public read leaks even one selection, stop release. TEE operators/attestation are a trust boundary; record exact SDK and privacy limitations. Public logs should never include chosen cell IDs until result reveal; avoid Anchor events containing shots in PER unless access control is proven for all readers.

## 8. Solana program accounts and instruction contracts

### 8.1 Account model

Use canonical PDAs with fixed byte seeds, numeric seeds little-endian, explicit discriminators, bump stored/validated, version field. Program ID declared in Anchor config, client manifest and deployed IDL; no actual ID exists yet. Use bounded fixed arrays to avoid account realloc during rounds. Calculate sizes with Anchor `InitSpace`/manual checks and test serialization, including 8-byte discriminator; dynamically query rent exemption. Sponsor storage from operator fee wallet; never debit entry pool for storage. Reserve separate fee-payer balance; wallets pay join fees unless sponsored.

| Account / seeds | Critical fields / authority |
|---|---|
| Config `[b"config"]` | admin, pending_admin, paused, active_config_version, next_round_id, active_round, treasury; base-only |
| Rules `[b"rules",version_u32_le]` | immutable configuration, bounded asset list, hash, timings, entry, limits; base-only |
| Round `[b"round",id_u64_le]` | rules pubkey/hash, phase, times, pair IDs, VRF state, roster[20], count, registered_bitmap, scored_bitmap, valid_bitmap, winner_bitmap, snapshots, best_score, accounting, cancellation code; base-only |
| Vault `[b"vault",round_pubkey]` | program-owned account, round, rent payer, bump; native SOL lamports, never delegated |
| Entry `[b"entry",round_pubkey,wallet]` | wallet, seat, deposit_lamports, reveal state, cells post-close, score, entitlement, claimed, rent payer; base-only |
| Shot `[b"shot",round_pubkey,wallet]` | round, wallet, seat, config hash, revision, count, cells[2], last accepted time, sealed, bump; delegated only while active |
| Control `[b"control",round_pubkey]` | immutable schedule, ready flag, rules hash, roster hash, permitted validator, lifecycle version; delegated if required |
| Evidence `[b"evidence",round_pubkey,kind_u8]` | optional separate snapshot record, payload digest, verifier reference; choose one layout in Phase 0 |
| Session/permission/delegation accounts | derive using official SDK; never invent external PDA derivation |

The Round account also includes a `scored_bitmap` and all fields needed to derive claim entitlements. Each entry appears exactly once in round roster; seat index in [0,count). Use `u32` bitmaps for 20 seats. `entry_count` includes every deposited wallet. `registered_bitmap` must equal `(1<<count)-1` before finalization. `valid_bitmap` has nonzero eligible predictions; winners subset of valid. Store `gross_deposits`, `refund_liability`, `prize_liability`, `claimed_total`, `unclaimed_total`, `valid_count`, `winner_count`, `per_winner_floor` and remainder. Use checked u64 for lamports, u128/i128 for multiplication and score math, explicit conversions. No account alias (vault != recipient, round != entry, no duplicate writable seats). Avoid cross-round account substitution. Use `has_one`, signer, owner, seeds and address constraints plus explicit checks; unchecked account only for externally typed SDK objects with documented validation.

### 8.2 Instruction specification

All instructions emit safe structured events where appropriate and reject malformed input. Idempotent replay may return success without mutation if state and immutable parameters match; conflicting replay errors. All privileged calls require actual signer, not pubkey argument.

| Instruction / lane | Caller | Inputs and effects |
|---|---|---|
| `initialize_config` / base | deployer, one-time | Set authority, treasury, counter, pause false; reject reinit. |
| `publish_rules` / base | admin | Validate numeric bounds, distinct registry entries, hash; immutable new version only. |
| `set_pause`, `propose_admin`, `accept_admin` / base | admin or nominated successor | Pause only new rounds/joins; existing obligations unaffected; two-step rotation. |
| `create_round` / base | keeper or any funded payer | expected next ID, active rules; initialize round/vault; one active nonterminal round; fixed deadline and entry. |
| `join_round` / base | wallet signer | expected rules hash and entry amount; before lobby deadline, capacity, not paused; create Entry, append roster, System Program transfer exact deposit to vault atomically. |
| `seal_lobby` / base | anyone | Full or deadline; under min cancel, otherwise freeze roster and enter preparing. No voluntary withdrawal after join; disclose before signing. |
| `request_pair` / base | anyone / funded keeper | PREPARING only, one request; verified VRF CPI, store binding; retries must not create second valid request. |
| `consume_vrf` / base | VRF identity | Validate callback; choose pair once, store randomness and status. |
| `init_shot` / base | sponsored payer | Frozen roster, exactly one blank canonical record per seat; no choices in instruction. |
| `schedule_round` / base | anyone | pair fixed, all initialized, prep deadline; choose t0 by rule; persist immutable times and control record. |
| `delegate_shot` / base | authorized setup payer per SDK | canonical empty record only, configure permissions and target TEE; no escrow access. |
| `mark_ready` / base + verified PER sync | anyone | before t0; validate all delegation/permission records and matching private control. Record readiness; verified sync protocol required. |
| `replace_shots` / PER | owner or valid session | revision, canonical cell list; enforce clock, context and identity; record full replacement. |
| `seal_and_return_shot` / PER | anyone permitted by protocol | at/after t18, canonical record, mark sealed; supported commit+undelegate. No caller-provided result. |
| `submit_snapshot` / base | anyone | kind, signed proof/SDK accounts; validate exact time, feed identity and quality; write once. |
| `register_reveal` / base | anyone | seat, returned Shot PDA, Entry; verify ownership, binding and sealed state; copy post-close shot fields; mark bit once; no amount supplied. |
| `score_entry` / base | anyone | both snapshots present, revealed entry, before deadline; compute best score or invalid; store score; update scored bitmap, best score and winner bitmap deterministically. |
| `finalize_round` / base | anyone | t18≤now<deadline, all registered AND scored, valid≥3; derive liabilities and winner count, terminal state; if valid<3 cancel deterministically. |
| `cancel_timeout` / base | anyone | missed eligible timeout (lobby<3, preparation, readiness, settlement); set terminal all-refund state; cannot cancel FINALIZED. |
| `claim_for` / base | anyone pays fees | canonical Entry and writable original wallet; terminal, entitlement>0, not claimed; transfer exact lamports, mark claimed, update liability. |
| `close_shot` / base | anyone | terminal, returned account only; retain proof in Entry; return storage to original sponsor; no close before necessary evidence registration unless cancelled. |
| `close_vault` / base | anyone | terminal, all entitlements paid, tracked liabilities zero; return rent/surplus as documented; never close if obligations remain. |

`score_entry` uses a separate scored bitmap to allow reveals before snapshots. At all times `scored_bitmap ⊆ registered_bitmap`. Update min score/winner bitmap in any order: smaller score replaces bitmap; equal adds bit; larger leaves unchanged. No extra ranking transaction needed to determine payout. For cancellation claim amounts are derived from deposit; for final result from valid/winner bitmaps and stored equal split. Avoid mutating all 20 Entry accounts in one transaction: derive entitlements on claim, optionally cache read-model results, but payout source is immutable round bitmaps. `claim_for` is a single-seat operation; optional small batches only if measured. Store `claimed` per entry and aggregate claimed lamports. Keep Round and Entry proof records for v1 indefinitely; rent budget accounts for this. Avoid closing a replay guard and reinitializing it; never reuse round IDs. `close_vault` may return only recorded storage plus explicitly unallocated unsolicited surplus to original rent payer/treasury policy; no tracked deposits. Prefer leaving vault open until reconciliation completed. Close only when all positive entitlements claimed. For zero-claim loser, mark no entitlement; no transaction needed.

### 8.3 Instruction errors and events

Stable custom errors: `WrongClusterConfig`, `Paused`, `WrongPhase`, `LobbyExpired`, `LobbyFull`, `AlreadyJoined`, `WrongEntryAmount`, `InsufficientPlayers`, `WrongRound`, `InvalidRoster`, `WrongRulesHash`, `VrfAlreadyRequested`, `InvalidVrfCallback`, `PrepExpired`, `NotReady`, `InputClosed`, `InvalidShotCount`, `InvalidCell`, `DuplicateCell`, `InvalidRevision`, `UnauthorizedSession`, `InvalidExecutionLane`, `RevealTooEarly`, `InvalidDelegation`, `MissingReveal`, `SnapshotTooEarly`, `InvalidOracleProof`, `WrongFeed`, `WrongTimestamp`, `StalePrice`, `BadConfidence`, `InvalidPrice`, `ArithmeticOverflow`, `AlreadyFinalized`, `SettlementExpired`, `NoEntitlement`, `AlreadyClaimed`, `VaultInsolvent`, `OutstandingLiability`. Map to API domain codes; never expose private account data in error strings. `WrongClusterConfig` is primarily enforced by deployment/client, because an ordinary program cannot generally inspect cluster genesis hash itself; never claim onchain cluster identity guard absent a verified mechanism.

Public events: `RoundCreated`, `PlayerJoined`, `LobbySealed`, `PairRequested`, `PairSelected`, `RoundScheduled`, `RoundReady`, `SnapshotAccepted`, `RevealRegistered` (only post-close), `EntryScored`, `RoundFinalized`, `RoundCancelled`, `ClaimPaid`, `VaultClosed`. Event schema: version, round ID, relevant seat, slot/chain timestamp when available, safe amounts/flags; event indexer attaches signature and event index. No pre-close shot IDs, score, commitment salt or private revisions in public events. A private ack can be exposed only to authenticated owner; never log instruction bytes.

## 9. Native SOL escrow and settlement

### 9.1 Accounting model

Use native lamports. A program-owned vault PDA is initialized with a separately sponsored rent reserve. `join_round` performs a System Program CPI from the signed wallet into the vault, in the same atomic instruction/transaction that creates the Entry and records the roster. A raw transfer to a vault is not a join. No backend hot wallet holds player funds. The program may debit its own vault account under Solana ownership rules [S1,S2], using checked lamport borrows/additions/subtractions; preserve rent-exempt minimum until close. Do not try to make a System Program transfer debit a program-owned data account. Never delegate the vault to PER. No SPL token, mint, ATA or wrapped SOL required.

Let `D=entry_lamports`, `N=deposited count`, `V=valid count`, `W=winner count`. For finalized rounds: `gross=N*D`, `refund=(N-V)*D`, `pool=V*D`, `fee=0`, `q=pool/W` integer floor, `r=pool%W`. Each invalid (zero-shot) seat is entitled to D; each winning valid seat to q plus one lamport for the first r winners in ascending seat index; each valid nonwinner to zero. This deterministic dust rule differs by at most 1 lamport, not a meaningful unequal share. For cancelled rounds all N seats receive exactly D, regardless of predictions or partial computation. No admin rake. Network transaction fees are not refunded from prize funds; storage deposits are not prizes. A player who joins then submits nothing receives a refund (a deliberate MVP decision, with griefing risk; see §13).

Invariants before and after every money mutation:

```
gross = sum(entry deposits) = N * D
terminal_entitlements = gross
claimed_total + outstanding_liabilities = gross   # terminal only
vault_lamports >= current_rent_min + (gross - claimed_total)
winner_bitmap subset_of valid_bitmap
no positive entitlement paid more than once
all paid recipients equal the original entry wallet
```

Use tracked deposit accounting, not raw vault balance. Unsolicited lamports cannot increase pool or entitlement. On discrepancy, pause new rounds, emit alert and preserve obligations. Vault close only once all positive claims satisfied; return rent and unsolicited surplus to documented sponsor/treasury (v1: original vault rent payer). No arbitrary admin withdrawal, no fee-payer debit of vault, no liability sweeps or expiring claim rights. If rent minimum changes, sponsor may top up vault without counting as entry; re-query minimum. No close if vault outstanding amount positive. Keep terminal round and entries to prevent replay; if future archival closes state, require immutable tombstones and audited migration, not part of MVP.

### 9.2 Worked accounting examples

| Scenario | Gross | Refunds | Winner payout(s) |
|---|---:|---:|---:|
| Four players, all valid, one winner | 400,000,000 | 0 | 400,000,000 |
| Four players, all valid, two winners | 400,000,000 | 0 | 200,000,000 each |
| Five players, one no-shot, three tied winners | 500,000,000 | 100,000,000 | 133,333,334; 133,333,333; 133,333,333 |
| Three joined, one no-shot, two valid | 300,000,000 | 300,000,000 | 0 (cancel) |
| All four tie | 400,000,000 | 0 | 100,000,000 each |
| Oracle proof missing; six joined | 600,000,000 | 600,000,000 | 0 (cancel) |

Gross reward includes the winner's original entry. Do not display gross as net profit: for first example winner net change before network costs is +300,000,000 lamports. A tied winner's result may equal deposit. All values are devnet lamports, not dollars.

### 9.3 Claim and reconciliation

`claim_for` accepts canonical Entry and writable wallet recipient; any fee payer may call, including keeper or player, but recipient is fixed to Entry.wallet. Verify terminal status, recompute entitlement from immutable state, `!claimed`, correct vault, checked outstanding amount, sufficient vault balance after rent. Mark claimed and mutate lamports atomically. A failed transfer reverts state; on retry read chain first. Already claimed returns idempotent success or stable `AlreadyClaimed`; no second transfer. The server may sponsor claim costs but cannot hold or redirect payout. Users can always construct claim directly from IDL and base RPC. If operator is offline, cancellation and claims remain available after deadline without PER. Record `ClaimPaid` and final signature; reconcile account claimed flags, actual lamports and expected balances, not only events. A round finalization is distinct from a completed wallet payout; API exposes `entitled`, `pending`, `confirmed`, `finalized` separately. Do not claim receipt before finalized confirmation.

## 10. Deterministic scoring and reference vectors

### 10.1 Integer consensus algorithm

Use fixed exponent per asset, so mantissas can be compared without rescaling. Use Rust checked i128 and TS BigInt. Integer division truncates toward zero; Python reference must explicitly match this for negatives. `ppb` means fractional return × 10^9, e.g. +0.18% = +1,800,000 ppb. To minimize double rounding, compute scaled coordinates directly from mantissas. Both Rust and TS must use the same operation order.

```text
const R = 1_000_000_000   # parts per billion return
const U = 1_000_000       # micro-cells per cell

coordinate(open, close, step_ppb):
  require 0 < open,close <= 10^15
  require 5_000 <= step_ppb <= 2_000_000
  delta = i128(close) - i128(open)
  require abs(delta) <= open        # v1 max absolute return 100%
  return trunc_toward_zero(delta * R * U / (open * step_ppb))

cell_center(id):
  require 0 <= id <= 80
  return ((id % 9 - 4) * U, (4 - id / 9_floor) * U)

score(cell, x, y):
  cx,cy = cell_center(cell)
  return abs(cx - x) + abs(cy - y)  # normalized Manhattan distance

entry_score(cells, x, y):
  require len(cells) in [1,2], unique and sorted
  return min(score(c,x,y) for c in cells)

winner_set = all valid seats whose score equals min(all valid scores)
```

Use continuous coordinates, not distance to the highlighted final square. No clipping, floating-point, timestamp tiebreaker or random tie resolution. Exact hit is decorative; if two different cells are equidistant their players tie. If one wallet's two shots tie internally, choose lower cell ID for display only. Display percentage movement separately as `delta*R/open` with integer precision; UI may format decimals, never feed formatted numbers back into scoring. Exponents must match opening/closing; otherwise reject snapshot. Max coordinate under chosen bounds is within signed i64 but intermediate products require i128; property test arithmetic. Ranking uses competition rank (1,1,3); payouts only rank 1. A 'score' is normalized error in micro-cells, not a probability or percentage of accuracy.

### 10.2 Worked example

Assume equal steps 1,000,000 ppb (=0.1% per cell). SOL moves +0.18%, ETH moves −0.08%. Coordinates `(1,800,000,-800,000)` micro-cells. Cell 51 is (2,−1); its score is 400,000. Cell 50 is (1,−1); score is 1,000,000. Cell 60 is (2,−2); score is 1,400,000. Cell 42 is (2,0); score is 1,000,000. A player selecting [51,60] wins against [42,50], assuming no other closer player. Two wallets both selecting 51 are joint winners. If no wallet selects 51, best available score wins. If the actual orb is outside visible grid, score against its true coordinate. For distinct axis scales, each cell unit has equal scoring weight even if raw percentages differ.

The attached `scoring_vectors.json` and `reference_model.py` are executable, independent implementation fixtures; they are not deployed program code. Run `python3 reference_model.py` from the package directory; use the fixtures in Rust and TypeScript golden-vector tests. Include negative division, no movement, half-cell ties, two shots, unequal scale, overflow, no-shot, all tie, dust and insufficient valid participants.

## 11. Backend services and persistence

### 11.1 Service decomposition

Start with a modular monorepo and three deployable processes rather than microservice sprawl: `api`, `worker` and `market-gateway`. Worker contains coordinator, oracle evidence submitter, indexer and reconciliation jobs; extract them when load demands. PostgreSQL provides durable indexed state and job coordination. Redis optional for ephemeral fanout and rate limiting; never for financial locks. No service stores private picks before settlement. Services may store public addresses and signatures, not wallet or session secrets.

| Module | Responsibilities | Failure behavior |
|---|---|---|
| API | Public read model, auth, transaction builders, round proof, health | Stateless; no custody; serve stale flag or 503 if chain data unavailable. |
| Coordinator/keeper | Create/seal, request VRF, initialize/delegate, schedule, ready, reveal/return, score, finalize, claims | Durable jobs and retry; onchain guards; any alternate keeper can recover. |
| Oracle evidence | Exact signed snapshot fetch, verifier transaction construction, archival | Retry before deadline; no alternate unverified price. |
| Market gateway | ER subscription, feed checks, pair normalization, stream fanout | Reconnect, backfill latest, mark stale; never determine winner. |
| Indexer | Consume base signatures/events, account reads, finalized projection, public proof generation | Rewind provisional state and reconcile finalized chain; replay from cursor. |
| Reconciler | Expected vs actual liabilities, balances, stuck delegation, missing claims | Alert, pause new rounds if invariant breaks; no unauthorized correction. |
| Admin ops | Health, pause new rounds, publish future rules, key rotations | Role-restricted and audited; no result or payout override. |

Coordinator loops over active onchain rounds, not exclusively scheduled jobs. On startup rebuild work from canonical phase, bitmaps and timestamps. Use a Postgres advisory lock or job lease per `(round,action,seat)` to reduce duplicate work; onchain idempotency protects against multiple workers. `SELECT ... FOR UPDATE SKIP LOCKED` for lease acquisition; set `lease_until`, heartbeat, attempts and next run; retry exponential with jitter, capped by deadline. For high-frequency steps poll around 250–500ms subject to RPC limits; subscribe for changes to avoid busy loops. No sleep-based assumption that a transaction succeeded. For tx expiry use last valid block height, signature status, chain state and fresh blockhash; never blindly resend a newly signed state-changing transaction without checking idempotency. Persist signature and status before marking job done. Failed or ambiguous actions recover via reading account state. Separate payer/keeper key from upgrade/admin key. Fee payer has limited devnet SOL balance, no escrow authority.

### 11.2 Database schema (logical; use migrations)

| Table | Key / important fields |
|---|---|
| `rule_versions` | version PK, rules_pda, hash UNIQUE, manifest JSONB, finalized_slot |
| `assets` | (rules_version,asset_id) PK, provider_id, feed_account, exponent, step_ppb, certification metadata |
| `rounds` | round_pubkey PK, round_id UNIQUE within deployment, phase, rules_hash, pair IDs, t0/t_lock/t_end/deadline, vault, gross, claimed, last_slot, commitment |
| `entries` | (round_pubkey,wallet) PK, unique(round,seat), deposit, revealed_cells NULL until post-close, score NULL, entitlement, claim status, signatures |
| `snapshots` | (round,kind) PK, timestamp_us, payload_hash, signed artifact URI, mantissas, exponent, quality, verify_sig |
| `chain_events` | (cluster,signature,event_index) PK, slot, type, data JSONB, commitment |
| `jobs` | id PK, unique(round,action,seat_key), state, attempts, run_after, lease_until, last_error, tx_sig |
| `tx_attempts` | signature PK, round, action, blockhash, last_valid_height, status, error_code, created_at |
| `index_cursors` | source PK, last_finalized_slot, signature, updated_at |
| `auth_challenges` | nonce_hash PK, wallet, expires_at, consumed_at, domain |
| `audit_log` | id PK, actor, action, target, result, timestamp (no secrets) |

Use `numeric(20,0)` for u64 lamports, larger numeric for scores if needed; no JS Number coercion. Use UTC timestamptz for operational timestamps; store canonical integer timestamp separately. Foreign keys and unique constraints; terminal financial state is projected from chain only. Never update result via admin SQL. Public database writes are not transaction authorization. Backup database daily, test restore; object store versioned for signed proof payloads, retention policy 90 days minimum for demo. Public proof should be downloadable independently of database if users retain chain evidence. Devnet reset may erase chain data; archive is evidence only, not a replacement custody ledger.

### 11.3 Indexer consistency

Use `confirmed` as responsive provisional state, `finalized` for irreversible-facing statements (subject to devnet limitations). Subscribe to program logs/accounts and backfill signatures on reconnect; derive state from account reads because logs can be truncated. Store each event idempotently; apply projection in DB transaction; if provisional transaction drops, remove or supersede it by finalized account state. Reconcile all active rounds periodically and terminal unclaimed liabilities. Handle pagination and RPC provider limits. Expose `asOfSlot`, `commitment`, `indexedAt`, `chainLag`; never present old data as final. Store round snapshots only after verifying chain evidence. Public `entries` rows must not contain private revision or cells before t18. If partial public reveal after t18 but before finalization, API may withhold all shots until terminal outcome for consistent UX; onchain data after t18 is public by design.

## 12. HTTP, WebSocket and SDK contracts (frontend implementation excluded)

### 12.1 Conventions and authentication

Version `/v1`. JSON `snake_case`; pubkeys/signatures base58; monetary and u64+ fields decimal strings; cell IDs small integers; timestamps `*_unix_s` decimal strings or `*_us` strings; no mixed units. API response envelope `{data, meta:{request_id, as_of_slot, commitment, stale}}`; error `{error:{code,message,retryable,request_id}}`. HTTP 400 validation, 401 unauthenticated, 403 forbidden, 404 unknown resource, 409 conflict/phase/revision, 429 rate, 503 dependency unavailable. Return 202 for asynchronous transaction tracking, not payout confirmation. Cursor pagination, maximum page 100. CORS allowlist, TLS, schema validation, body size limits. Use idempotency key for transaction-builder requests as convenience only; onchain state is ultimate guard.

Wallet auth: `POST /auth/challenge` accepts wallet and returns one-time random 32-byte nonce with domain, URI, version, chain, issued_at, expiration (5 minutes); use Sign-In with Solana standard format [S8] where wallet supports it. `POST /auth/verify` verifies exact signed bytes, Ed25519 wallet key, domain, nonce, expiry and consume atomically; issue short-lived HTTP access token (15 min). Verify token audience/issuer/expiry; revocation/logout and rate limit. Bind private read endpoints to authenticated wallet; preferably private reads go directly to PER with official challenge/access token, not backend proxy. Do not collect seed phrases or raw private keys. An API token cannot replace onchain signer. Public read endpoints require no wallet.

### 12.2 REST endpoint inventory

| Method / route | Purpose / auth |
|---|---|
| GET `/health/live`, `/health/ready` | Process alive / dependencies and startup checks; no sensitive details public. |
| GET `/v1/config` | Network, program IDs, active rules, exact entry, assets, RPC routing information, IDL version. |
| GET `/v1/rounds/current` | Current lobby/round state, deadlines, pair, vault liabilities, count, quality. |
| GET `/v1/rounds?cursor=&status=` | Paginated public history. |
| GET `/v1/rounds/{round}` | Public immutable rules and current state. |
| GET `/v1/rounds/{round}/entries` | Wallet/seat/deposit and terminal ranking; never private picks before end. |
| GET `/v1/rounds/{round}/market` | Latest live indicative coordinate, quality and sequence; stale metadata. |
| GET `/v1/rounds/{round}/result` | Terminal outcome, scores, entitlement and claim references; 409 if not terminal. |
| GET `/v1/rounds/{round}/proof` | Rule bytes/hash, roster, VRF, evidence, reveal and payout proof references. |
| GET `/v1/wallets/{wallet}/entries` | Public onchain history indexed; paginate. |
| POST `/v1/auth/challenge`, `/v1/auth/verify` | Wallet auth as above. |
| POST `/v1/tx/join` | Authenticated wallet, expected round/rules; returns unsigned base tx template. |
| POST `/v1/tx/claim` | Build unsigned permissionless claim to canonical wallet; never accept alternate recipient. |
| POST `/v1/tx/cancel-timeout` | Build base timeout call if eligible, any wallet. |
| GET `/v1/transactions/{signature}` | Chain status; never expose private PER payload by signature. |

Private shot update path is direct SDK construction and submission to authenticated TEE, not a plaintext REST endpoint. Provide `buildReplaceShots` in shared SDK with local session signing. Do not send cells through public API, analytics, URL query parameters or public RPC. Session creation and revocation use pinned MagicBlock SDK; if needed expose only a transaction template without private keys or cells. API transaction builder returns `network`, `program_id`, `recent_blockhash`, `last_valid_block_height`, `serialized_message_base64`, `required_signers`, `expected_round`, `expected_rules_hash`, `expires_at`; wallet must inspect program/instructions and fee payer before signing. Direct SDK can construct same transaction if API unavailable. No arbitrary transaction relay accepting unknown instructions; any sponsor verifies allowlisted instruction, max fee, payer and accounts before signing.

Example public round response (fictional IDs omitted for brevity; actual schema requires valid pubkeys):

```json
{
  "data": {
    "round_id": "42", "status": "ACTIVE", "network": "devnet",
    "entry_lamports": "100000000", "gross_lamports": "400000000",
    "participant_count": 4, "min_players": 3, "max_players": 20,
    "grid_size": 9, "max_shots": 2,
    "asset_x": {"symbol": "BTC/USD", "cell_step_ppb": "200000"},
    "asset_y": {"symbol": "SOL/USD", "cell_step_ppb": "500000"},
    "t0_unix_s": "1797206400", "lock_unix_s": "1797206412",
    "end_unix_s": "1797206418", "settle_deadline_unix_s": "1797206538",
    "market_quality": "LIVE", "platform_fee_bps": 0
  },
  "meta": {"request_id": "example", "as_of_slot": "123", "commitment": "confirmed", "stale": false}
}
```

Result includes `status`, `cancel_reason|null`, start/end evidence, actual raw returns ppb, final normalized x/y, valid_count, winners array, each seat's revealed cells and best score (null for invalid), gross/refund/prize/claimed/outstanding lamports, each wallet entitlement, claim status and signature. For cancelled rounds do not claim winner; partial records may be missing. Proof bundle includes `schema_version`, genesis hash, program ID, IDL hash, round/entry/vault addresses, config bytes/hash, VRF request/callback references, signed payloads or content-addressed URIs, accepted snapshot transaction signatures, post-close reveal account state/references, finalization signature, claim transactions and deterministic scoring version. API cannot fabricate evidence when upstream archive is missing; explicitly mark incomplete and allow chain verification.

### 12.3 WebSocket public protocol

`wss://<api>/v1/stream`; subscribe to current round or explicit public round. Client sends `{type:"subscribe",round_id:"42",after_seq:"0"}`; server returns state snapshot then events. Every event envelope `{version:1,type,round_id,seq,server_time_ms,commitment,data}`. Per-round sequence monotonic within stream epoch; include `epoch` to handle restart; gap or epoch change triggers full snapshot. Heartbeat every 15 seconds, disconnect timeout 45 seconds; reconnect backoff with jitter. No private predictions or opponent shot counts broadcast before close. Supported public types: `round.snapshot`, `round.phase`, `roster.changed`, `pair.selected`, `market.tick`, `market.quality`, `round.finalized`, `round.cancelled`, `claim.updated`, `heartbeat`. Market tick includes source timestamp per asset, raw mantissa/exponent, normalized coordinate strings, quality and baseline proof status. Bound client send queues; drop superseded market ticks, not terminal state; if slow consumer exceeds limit disconnect and require resync. Rate limit subscriptions per IP and wallet. Owner acknowledgment comes from PER transaction status and authorized record read, not public websocket.

### 12.4 SDK interface

Publish TypeScript package `@orbshot/sdk` with generated Anchor IDL, manifest verification, PDA helpers, integer math, transaction builders, base/ER connections and PER auth adapter. Suggested exports:

```ts
getRoundPda(id: bigint): PublicKey
getEntryPda(round: PublicKey, wallet: PublicKey): PublicKey
getVaultPda(round: PublicKey): PublicKey
getShotPda(round: PublicKey, wallet: PublicKey): PublicKey
buildJoinRound(args: JoinArgs): Promise<TransactionTemplate>
buildReplaceShots(args: ShotArgs): Promise<TransactionTemplate>
buildClaimFor(args: ClaimArgs): Promise<TransactionTemplate>
buildCancelTimeout(round: PublicKey): Promise<TransactionTemplate>
getPublicRound(round: PublicKey): Promise<RoundState>
getMyShot(round: PublicKey, owner: PublicKey, perAuth: PerAuth): Promise<ShotState>
verifyResult(bundle: ProofBundle): VerificationReport
coordinate(open: bigint, close: bigint, step: bigint): bigint
score(cells: number[], x: bigint, y: bigint): bigint
```

These signatures are proposed interface contracts, not existing package APIs. Keep private transaction payloads client-side. Use router SDK to select correct ER/PER endpoint and blockhash based on delegated writable accounts; never reuse a base blockhash for ER by assumption. Validate returned transaction before wallet signs. Use official IDL types and strict serialization. Generate OpenAPI 3.1 from request/response schemas and publish; add contract tests for all routes, websocket version and error shape. CLI built on same SDK enables headless testing without frontend.

## 13. Reliability, edge cases and threat model

### 13.1 Required behavior matrix

| Case | Expected behavior |
|---|---|
| Wallet balance insufficient for entry or fee | Reject atomically; no roster seat and no debit of pool. |
| Duplicate join or concurrent joins at last seat | One canonical Entry per wallet; account locks and phase/capacity checks reject duplicates/overflow. |
| Raw SOL sent directly to vault | Not an entry; surplus tracked separately and excluded from pool. |
| User leaves after deposit | No voluntary withdrawal; final zero-shot refund or full round cancellation per rules. |
| Lobby has <3 at deadline | Permissionless cancel, each deposited wallet entitled to full entry. |
| Player submits zero shots | Refund entry; if fewer than three valid players, cancel whole round. |
| Player submits one shot | Valid; same entry and ranking rights as two shots. |
| User submits third, duplicate, negative or >80 cell | Reject entire update; preserve last valid revision. |
| Out-of-order revisions / two tabs | Reject stale or conflicting revision; read accepted state before retry. |
| Input exactly at t0 / t12 | t0 accepted if ready; t12 rejected. |
| Disconnect after valid prediction | Accepted prediction remains valid; no need to reconnect to win. |
| No ack before deadline | Only executed PER state counts, not client local selection. |
| Opponent uses same cell | Shared minimum if their best score ties. |
| Different cells equally close | Same rank and equal payout; deterministic lamport dust. |
| Both shots from same wallet are equally good | One entitlement, lower cell ID display tiebreak only. |
| No exact target hit | Closest continuous score still wins. |
| No price movement | Center or nearest submitted cells win; ties handled normally. |
| Oracle crosses grid edge | Preserve unclipped coordinate; display overflow. |
| Asset data stale, wrong exponent, wrong feed or bad confidence | Reject evidence; retry valid exact proof until deadline; refund if missing. |
| Historical API delayed / rate-limited | Bounded retry; never replace fixed close with latest data. |
| Live display interruption | Mark stale, freeze display; settlement remains exact if signed proofs valid. |
| VRF callback missing, duplicate or late | No reroll; reject duplicate/late mutation; preparation timeout refunds. |
| PER setup or delegation failure | No readiness; deterministic timeout refund. |
| PER unavailable at reveal | No partial payout; base timeout refund without private state. |
| Keeper tries to omit a losing or winning account | All roster records, including zero-shot, required; no finalize until all scored. |
| Base RPC unavailable or blockhash expires | Retry via alternate endpoint, inspect state first; no duplicate effects. |
| Finalize races timeout | Exclusive clock guards; finalize only before deadline, cancel at/after deadline. |
| Claim races another claim | Writable account serialization plus claimed flag; at most one payment. |
| Claim recipient wrong | Reject; exact original wallet only. |
| Vault donation or balance discrepancy | Exclude surplus from payout, alert insolvency, pause new rounds. |
| Client/server/indexer restarts | Rehydrate from base accounts, private owner reads where permitted, replay jobs. |
| Devnet reset | Stop service; communicate network loss, redeploy and version new deployment; no promise of recovery of reset balances. |

### 13.2 Security analysis and mitigations

| Risk | Mitigation / residual limitation |
|---|---|
| Admin steals escrow | Vault program-owned; no privileged debit or close while liabilities; upgrades still a trust risk. Separate upgrade authority, restrict deployment key, disclose upgrade status. |
| Malicious program upgrade during active rounds | Operational rule: pause and wait for terminal states/claims before upgrades; use multisig if available. Cannot claim immutable program while upgrade authority exists. |
| Operator chooses favorable market result | Exact signed snapshots, fixed timestamps, deterministic scoring, full roster and permissionless proof submission. Withholding can still cause cancellation, not alternate result. |
| Oracle signer compromise or conflicting updates | Trust signer registry; monitor; stop new rounds; never modify finalized result. |
| TEE compromise or ACL misconfiguration | Attestation and permissions, unauthorized-read tests, no public shot commits. TEE trust remains. |
| Early undelegation / forged private state | Restrict lifecycle authorities, verify base owner and canonical return, enforce time in PER; test every direct invocation path. |
| Front-running / late shot | Common execution deadline, confidential choices, authoritative clock; late valid input has more market information by design, cannot eliminate latency advantage. |
| Multi-wallet collusion / Sybil | Minimum counts wallets not humans; no claim of anti-Sybil. Monitor concentrated seats and abnormal cancel rate. Optional invite rooms later. |
| Zero-shot griefing | One participant can deliberately force cancellation in a 3-player lobby. Accept for free devnet MVP, track frequency; later product policy can require a higher minimum or explicit opt-in, no silent forfeiture. |
| Market manipulation / bots | Use liquid reference markets, signed data, fixed scales, monitor anomalies; no proof that 18-second prediction is skill-based or bot-resistant. |
| Replay / cross-round substitution | Canonical PDA, round+wallet+seat+rules hash, revision, session and VRF binding; strict owner/signature checks. |
| Arithmetic errors | Checked integer math, golden vectors, property tests, no float consensus. |
| RPC spoofing / data pollution | Pin trusted RPC, compare finalized state via second provider, validate cluster/program IDs and signed oracle data. |
| Key theft | Separate minimal-balance fee payer, secret manager, scoped session, rotate credentials; no user keys on backend. |
| API abuse / DoS | Rate limits, request limits, WSS queue caps, load shedding, bounded worker jobs. Direct chain spam remains possible. |
| Privacy leakage via analytics | No private cell fields in logs, traces, DB, metrics, URLs or public transactions before t18. |

### 13.3 Incident handling

On oracle certification failure, privacy breach, vault discrepancy, clock drift, incorrect settlement or unexpected program upgrade: immediately pause new round creation/join via authorized admin, mark API degraded, preserve existing obligations, allow finalization/timeout/claims through direct base transactions. Notify team, archive signatures/logs without private payloads, document root cause, patch and run regression suite. Never manually edit DB to change winner or move pool. Resume only after reconciliation and signed release review. Define on-call owner for protocol and infrastructure; if admin unavailable, users retain timeout/claim route, but new round safety may depend on worker stopping creation.

## 14. Deployment and operational runbook

### 14.1 Repository layout

```text
orbshot/
  Anchor.toml
  Cargo.toml / Cargo.lock / rust-toolchain.toml
  programs/orbshot/src/{lib,accounts,instructions,math,oracle,vrf,privacy,errors}.rs
  packages/sdk/             # IDL, PDA helpers, transaction builders, verifier
  packages/contracts/       # JSON schemas, OpenAPI, WS schemas, domain types
  services/api/
  services/worker/
  services/market-gateway/
  migrations/
  scripts/                  # bootstrap, publish-rules, devnet-smoke, reconcile
  tests/{unit,property,integration,devnet,security}/
  fixtures/{scoring_vectors.json,reference_model.py}/
  infra/{compose,containers,monitoring}/
  docs/{PRD.md,compatibility.md,runbook.md,threat-model.md}/
  deployments/devnet.json
  .github/workflows/
  pnpm-workspace.yaml / pnpm-lock.yaml
  .env.example
```

Use one canonical source for IDL and schema generation. Keep checked-in lockfiles and fixture outputs. Avoid mock instruction feature in deployed binary; CI must verify devnet build flags. Maintain versioned deployment manifest separate from sample env. Do not publish keypair JSON, provider API keys, DB URLs or TEE tokens.

### 14.2 Environment variables (names proposed)

```dotenv
NODE_ENV=development
ORB_NETWORK=devnet
SOLANA_RPC_URL=https://api.devnet.solana.com
SOLANA_RPC_FALLBACK_URL=
EXPECTED_DEVNET_GENESIS_HASH=
MAGIC_ROUTER_URL=https://devnet-router.magicblock.app
MAGIC_ER_RPC_URL=https://devnet.magicblock.app
MAGIC_ER_WS_URL=wss://devnet.magicblock.app
MAGIC_TEE_RPC_URL=https://devnet-tee.magicblock.app/
ORB_PROGRAM_ID=
ORB_RULES_PDA=
ORB_RULES_HASH=
PYTH_SIGNED_PRICE_URL=https://pyth-lazer.dourolabs.app/v1/price
PYTH_API_KEY=
PYTH_VERIFIER_PROGRAM_ID=
PYTH_SIGNER_REGISTRY=
MAGIC_VRF_PROGRAM_ID=
MAGIC_VRF_QUEUE=
MAGIC_PERMISSION_PROGRAM_ID=
MAGIC_DELEGATION_PROGRAM_ID=
MAGIC_TEE_VALIDATOR_ID=
KEEPER_KEYPAIR_SECRET_REF=
DATABASE_URL=
REDIS_URL=
PROOF_BUCKET=
API_AUTH_SECRET_REF=
API_ORIGIN_ALLOWLIST=
OTEL_EXPORTER_OTLP_ENDPOINT=
```

Blank values are required deployment inputs, not guessed IDs. Validate at startup: `ORB_NETWORK` equals devnet, RPC genesis matches pinned independently verified expected devnet hash, all expected external programs are executable and configured accounts owned by expected programs, actual Orbshot program/IDL match deployment manifest, signer registry/feed identities certified, keypair available and payer balance sufficient. ER/TEE endpoints must be the configured devnet services; verify provider-specific validator identity/attestation rather than assume they share base genesis RPC semantics. Fail closed if wrong cluster, credentials, IDL or critical integration unavailable. No mainnet URL accepted by CI/service. Public Solana RPC rate-limited [S4]; use a dedicated devnet endpoint for reliability with verified cluster identity.

### 14.3 Local setup and deploy sequence

Commands below are workflow examples; exact SDK/CLI commands follow the pinned release and compatibility document. Engineer implements the named package scripts and makes them executable in CI.

```bash
# After pinning compatible toolchain and installing dependencies:
solana config set --url https://api.devnet.solana.com
solana config get
solana --version
anchor --version
rustc --version
node --version
pnpm install --frozen-lockfile
cargo test --workspace
pnpm test
anchor build
# Run local validator and MagicBlock's supported local test harness first.
anchor test
# Devnet wallet funded through official faucet, not mainnet SOL.
# Verify target genesis and deployment config before deployment:
pnpm run preflight:devnet
anchor deploy --provider.cluster devnet
pnpm run bootstrap:devnet
pnpm run certify:feeds
pnpm run smoke:devnet
# Start API, worker and market gateway via pinned container images.
docker compose up -d
```

1. Provision separate deployment/upgrade, admin, keeper and storage sponsor wallets. Fund with devnet SOL from https://faucet.solana.com/ [S4]. Never use real SOL. Store key secrets securely; commit only public addresses.
2. Deploy Anchor program to devnet; verify deployed program ID, bytecode/build hash where supported, upgrade authority, and IDL. Confirm same program executable/routable in chosen PER per official SDK. Record deployment signature, cluster hash, SDK versions and commit SHA.
3. Initialize config, publish certified rules/asset registry and immutable config hash. Run preflight and create a three-wallet test lobby. Verify storage and fee budgets; no public launch until Phase 0 blockers resolved.
4. Bring up PostgreSQL, apply migrations, optional Redis, proof storage, API, worker and market gateway. HTTPS/WSS with origin controls. Expose liveness/readiness endpoints; configure alerting and structured logs.
5. Perform full devnet smoke, verify result and payouts via Explorer `https://explorer.solana.com/?cluster=devnet`. Run timeout recovery with worker disabled. Publish deployment manifest, IDL, SDK, OpenAPI, test report and public proof bundle.
6. Keep previous deployment manifest immutable. Do not migrate funds by arbitrary admin script. For upgrades, stop new rounds, resolve outstanding obligations, document compatibility and rerun smoke/security tests. A reset/redeploy is a new deployment ID.

### 14.4 Observability and SLO targets

Metrics: round count by phase/cancel reason; VRF callback latency; delegation readiness latency; PER shot acknowledgement p50/p95/p99 (no cells); clock skew and boundary rejection; live source age/skew; exact evidence fetch latency/status; base verification/settlement latency; claim confirmation time; vault expected/actual balance difference; pending liability by round; RPC errors; index lag; WSS connections, dropped ticks, queue depth; fee-payer balance; worker retry rate. Use round ID/signature for correlation, never wallet session secret or private targets.

Proposed target on healthy devnet: p95 PER acknowledgment <500ms measured from client send to authoritative receipt; p95 displayed market tick age <1s; stream ≥5Hz when feeds healthy; p95 terminal outcome ≤15s after t18; 100% of completed-round entitlements reconcile; zero unauthorized shot reads; all timeout refunds claimable after deadline; support 20 concurrent players and 100 spectators in one room. These are acceptance targets, not promised MagicBlock performance. Report observed values and deviations. If slow, optimize setup/commit batching within measured limits; never weaken proof checks for latency.

Alerts: any nonzero accounting discrepancy, leaked private field, clock drift >500ms during test, evidence failure spike, unresolved round past deadline, keeper payer below configured buffer, expired credentials, stale stream >2s, DB/chain lag, failed health. Add dashboards and a manual recovery CLI. Backup DB daily; retain operational logs 30 days without secrets; proof bundle public after reveal only. Use bounded RPC concurrency and circuit breaker. Operator fees are service budget, not deducted from pool.

## 15. Verification, test matrix and release gates

### 15.1 Test strategy

- Unit: Rust math, VRF pair mapping, validation helpers, phase transitions, lamport entitlements. TS golden vectors match independent Python model. Property tests over valid/invalid inputs, arithmetic limits, permutation invariance of scoring, sum of entitlements equals deposits, no repeated claim.
- Local integration: Anchor local validator, official MagicBlock-compatible local harness, mocked signed fixture verifier only in test build. Exercise whole program, real account owner constraints, transaction rollback and adversarial CPI paths. Test release binary rejects mocks.
- Devnet integration: real VRF, real signed Pyth exact snapshot proof, real MagicBlock delegation/PER, native SOL and three separate keypairs. Local tests cannot prove provider compatibility, timing or permissions.
- Security: adversarial account substitution, signer/owner bypass, stale sessions, public reads, early reveal, forced undelegation, commit replay, forged oracle instructions, duplicate registration, omitted roster, double claims, rent drain, clock boundary, unauthorized admin actions. Manual review of every money mutation and external CPI.
- Load and chaos: 20 wallets with rapid replacement updates; 100 spectators; restart worker/gateway/API; duplicate jobs; stale RPC; delayed VRF; invalid oracle; PER offline; claim retry. Use only devnet/test infrastructure and respect provider rate limits.

### 15.2 Acceptance cases

| Test ID | Test / expected result |
|---|---|
| T01 | 3 wallets join exact deposit; fourth joins before seal; vault tracked gross matches. |
| T02 | Insufficient balance, duplicate join, wrong amount and wrong rules hash fail atomically. |
| T03 | At lobby expiry with 1 or 2, cancel and refund exact entry; no fee from pool. |
| T04 | VRF pair distinct, in registry, same output deterministic, invalid identity and reroll rejected. |
| T05 | 9×9 IDs and negative coordinate math match fixtures; 0 movement, unequal scales, overflow, exact ties. |
| T06 | One/two free shots, replace and clear; third, duplicate, stale revision, wrong wallet rejected. |
| T07 | Inputs at t0-1, t0, t12-1, t12 tested using controlled clock and live timing evidence. |
| T08 | Opponent and spectator cannot read choices via any supported RPC/log route before t18; base empty copy safe. |
| T09 | Early seal/commit/undelegate/direct public shot invocation cannot reveal or mutate protected choices. |
| T10 | Wrong signer, expired/revoked session, session transfer attempt and wrong round authorization rejected. |
| T11 | Exact signed start and end accepted; wrong feed, signer, timestamp, exponent, confidence and freshness rejected. |
| T12 | Malformed Ed25519 instruction / fake signed JSON cannot pass official verification. |
| T13 | Correct two-feed live orb and actual close from same certified feed mapping; display delay flagged. |
| T14 | All registered entries required; omit any account and finalize fails; zero-shot proof is explicit. |
| T15 | One winner receives entire valid pool; same cell / equal distinct scores share; best of two only. |
| T16 | No-shot refund, <3 valid cancel, all tie, lamport dust and unsolicited donation conserve deposits. |
| T17 | Direct timeout cancellation while PER unavailable; all original wallets receive refunds. |
| T18 | Duplicate claim, wrong recipient, alternate vault, early close, admin withdrawal fail. |
| T19 | Finalize at deadline rejected; timeout at deadline accepted; finalized round cannot cancel. |
| T20 | Worker restart after sent-but-not-confirmed tx; state-based retry no duplicate effects. |
| T21 | Indexer replay duplicates and provisional rollback; finalized projection matches chain. |
| T22 | Public API and WS schema, reconnect/gap resync, no pre-close private data. |
| T23 | Wrong cluster/preflight fails; no mock verifier in release build. |
| T24 | 20 wallets and 100 spectators under test; report latency, error rates, max transaction size/compute. |
| T25 | Public verifier recomputes winner, refunds, dust and payout from published proof; verify actual devnet txs. |

### 15.3 Hard release gates

| Gate | Required evidence |
|---|---|
| G1 Oracle | Real devnet exact signed opening and closing snapshots, authenticated mandatory fields, verified program and signer registry; at least 3 certified assets for disclosed hack fallback, ≥4 for full spec. |
| G2 Privacy | Real PER permission tests, no pre-close leakage, correct canonical post-close return, execution-lane and clock enforcement. |
| G3 VRF | Verified devnet request/callback and deterministic pair selection, timeout behavior. |
| G4 Finance | Native SOL transfers/claims on devnet, all conservation and authorization tests; no user funds delegated. |
| G5 Recovery | Permissionless base timeout and claims work with official backend and PER unavailable. |
| G6 Reproducibility | Pinned build, IDL, deployment manifest, test report, source links, CLI demo and proof bundle. |
| G7 Product safety | Devnet-only checks, no real-value claims or deposits; disclosure of provider/upgrade assumptions and observed limits. |

No gate is asserted passed by this PRD. If G1/G2 fail, do not substitute server-determined outcome or plaintext predictions while presenting as complete. Use explicitly labeled local development harness and fix the integration. A smaller verified product is better than a misleading demo.

## 16. Engineering work plan and scale strategy

### 16.1 Critical path and ownership

| Workstream | Deliverables | Depends on |
|---|---|---|
| Phase 0 / protocol lead | Compatibility lock, live price proof, PER clock/permissions/return, VRF, native SOL escrow spike | Official SDKs, devnet wallets, provider credentials |
| Phase 1 / protocol | Accounts, immutable rules, lobby/VRF, schedule, integer scoring, escrow, timeout, claims | Phase 0 evidence |
| Phase 2 / PER engineer | Shot accounts, session scopes, secure routing, freeze/reveal, privacy tests | Phase 0 + program interfaces |
| Phase 3 / backend | API/SDK contracts, gateway, evidence worker, coordinator, indexer, DB, proof verifier | Stable IDL and feed mapping |
| Phase 4 / QA + infra | Golden vectors, end-to-end smoke, security/failure tests, observability and deploy | All above |
| Release / product lead | Verify gates, published manifest, demo, documentation, known limitations | All gates |

Hackathon sequencing suggestion: day 1 integration spikes; day 2 base lifecycle and escrow; day 3 scoring/VRF and private state; day 4 PER return and oracle settlement; day 5 API/worker/indexer; day 6 end-to-end recovery/security; day 7 polish and submit. This is a priority order, not a commitment that all third-party issues can be solved in seven days. For a solo engineer, cut optional Redis, native cranks, multiple rooms, leaderboard, full four-to-six asset expansion if unsupported, and batch payouts before sacrificing hard gates. Frontend team consumes SDK/API in parallel; this PRD contains no frontend build.

### 16.2 Definition of done

- Public repository builds from pinned toolchain; reproducible CI passes; program deployed on devnet and IDL verified.
- Three separate wallets perform a complete live round via CLI/SDK without frontend: entry, random pair, private two-shot replacements, deadline, exact snapshots, reveal, score and native SOL claims. At least one multi-winner scenario and one forced timeout refund tested.
- Show actual transaction signatures for join, VRF, delegation, signed snapshot verification, finalization and payout; prove privacy with failed unauthorized reads.
- Publish observed latencies, feed list and constraints, exact proof bundle and verifier result. Document no real-money support, upgrade trust, TEE assumptions, devnet reset and unresolved risks.
- Backend can restart and reconcile; users can construct direct timeout and claim transactions independently of service. No unexplained vault discrepancy and no outstanding critical security defect.

### 16.3 Post-hackathon expansion

Shard future rooms by independent Round/Vault/Entry PDAs; avoid one global writable config for every shot. Horizontal gateway and API fanout, dedicated worker pools by round, bounded claim batching, durable event stream and finalized indexer. Versioned arenas and multi-round leagues can be added after evidence on actual 18-second gameplay, center occupancy, ties and user comprehension. Do not change live rules. Add objective outage/anti-abuse policies only after evaluation. Any mainnet product is a separate project with regulatory clearance, independent audit, custody/upgrade governance, oracle commercial license, responsible product design and economic review. No real-value roadmap implied by this devnet specification.

## 17. Official references and outstanding decisions

Source references are direct official documentation or maintainer repositories, accessed 14 December 2026. Read the live documentation and pin commit/version during implementation; URLs can change. The official examples are architectural references, not copy-paste implementations of this native SOL protocol.

### MagicBlock

- [M1] [Documentation and developer index](https://docs.magicblock.gg/) · [machine-readable index](https://docs.magicblock.gg/llms.txt) — products, examples, SDK routing and API references.
- [M2] [Prediction markets and trading architecture](https://docs.magicblock.gg/pages/solutions/prediction-markets.md) — integration patterns; SPL custody differs from Orbshot native SOL vault.
- [M3] [Real-time oracle introduction](https://docs.magicblock.gg/pages/tools/oracle/introduction) — published update cadence and devnet endpoints.
- [M4] [Real-time pricing oracle repository](https://github.com/magicblock-labs/real-time-pricing-oracle) — example feed accounts, account subscription, consumer program and source pusher.
- [M5] [Sealed-bid auction](https://docs.magicblock.gg/pages/templates/sealed-bid-auction.md) — private submissions and settlement pattern.
- [M6] [Rock paper scissors](https://docs.magicblock.gg/pages/templates/rock-paper-scissors.md) — confidential choices and reveal.
- [M7] [Session keys](https://docs.magicblock.gg/pages/tools/session-keys/how-do-session-keys-work.md) · [program integration](https://docs.magicblock.gg/pages/tools/session-keys/integrating-sessions-in-your-program.md) · [source](https://github.com/magicblock-labs/session-keys) — scoped signer/session lifecycle.
- [M8] [Solana VRF source and quickstart](https://github.com/magicblock-labs/solana-vrf) · [onchain dice example](https://docs.magicblock.gg/pages/templates/onchain-dice.md) — request and verified callback.
- [M9] [MagicBlock validator](https://github.com/magicblock-labs/magicblock-validator) · [developer integration skill](https://github.com/magicblock-labs/magicblock-dev-skill) — scheduled transactions, routing and Magic Actions.
- [M10] [Official integration examples](https://github.com/magicblock-labs/magicblock-examples) · [delegation program](https://github.com/magicblock-labs/delegation-program) · [private payments starter](https://github.com/magicblock-labs/starter-kits/tree/main/private-payments-demo) — inspect pinned SDK lifecycle and TEE permission patterns.
- [M11] [Binary prediction example](https://docs.magicblock.gg/pages/templates/binary-prediction.md) · [security and audits](https://docs.magicblock.gg/pages/overview/additional-information/security-and-audits.md) · [system status](https://docs.magicblock.gg/pages/overview/additional-information/system-status.md).

### Pyth

- [P1] [Get signed prices at a timestamp](https://docs.pyth.network/api-reference/on-chain-updates/signed-price) — exact timestamp request, signed Solana format, channel alignment and errors.
- [P2] [Use Pyth Pro prices on Solana](https://docs.pyth.network/pro/use-prices-on-blockchain/solana) — verification SDK and trusted signing flow.
- [P3] [Payload reference](https://docs.pyth.network/pro/payload-reference) · [feed IDs](https://docs.pyth.network/pro/price-feed-ids) · [subscribe](https://docs.pyth.network/pro/subscribe-to-prices) — schema, freshness and source identity.
- [P4] [Hermes price updates at time](https://docs.pyth.network/api-reference/hermes/price-updates-at-time) — first update at or after timestamp; distinct from exact Pyth Pro semantics.

### Solana and supporting implementation

- [S1] [Solana account model](https://solana.com/developers/docs/core/accounts) · [account modification rules](https://solana.com/developers/docs/core/accounts/modification-rules) — ownership and lamport mutations.
- [S2] [Storage deposit / rent](https://solana.com/developers/docs/core/rent) · [fees](https://solana.com/developers/docs/core/fees) — budget independently of prize funds.
- [S3] [Core concepts](https://solana.com/developers/docs/core) · [RPC methods](https://solana.com/docs/rpc/http) — PDA/transaction and commitment fundamentals.
- [S4] [Clusters and RPC](https://solana.com/developers/docs/references/clusters) · [genesis hash](https://solana.com/docs/rpc/http/getgenesishash) · [faucet](https://faucet.solana.com/) — devnet configuration and funding.
- [S5] [First program / deploy](https://solana.com/developers/docs/programs/build-first-program) · [Explorer](https://explorer.solana.com/?cluster=devnet).
- [S6] [Anchor documentation](https://www.anchor-lang.com/) — account constraints, IDL, test and build workflow.
- [S7] [Solana transaction structure](https://solana.com/developers/docs/core/transactions/transaction-structure) — transaction format and limits; measure actual deployed path.
- [S8] [Sign In With Solana specification](https://github.com/phantom/sign-in-with-solana) — wallet challenge pattern; verify supported wallet behavior.

### Open decisions / integration blockers

| Priority | Decision or unknown | Required resolution |
|---|---|---|
| P0 | Pyth exact signed payload and verifier on devnet | Confirm entitlement, authenticated fields, deployed verifier/signers and actual transaction proof. |
| P0 | PER lifecycle and authoritative shared clock | Demonstrate secure schedule/readiness synchronization, no early plaintext return, execution-lane constraint and measured drift. |
| P0 | PER permission and session compatibility | Validate owner read/write, restricted session and revocation behavior; no plaintext relay. |
| P0 | Native vault + returned state provenance | Demonstrate original owner restoration, inability to forge/reinitialize revealed record, and independent timeout refund. |
| P1 | Fourth/sixth asset feeds | Certify availability and source mapping; if only BTC/ETH/SOL, disclose reduced asset pool in demo. |
| P1 | Grid widths and gameplay | Historical replay and playtest; fixed versioned scales prior to deposit. |
| P1 | Entry amount, max 20, 60/90/120s timeouts | Proposed defaults; validate storage/fee budget, latency and player experience before freeze. |
| P1 | API credentials/data licensing | Obtain permitted feed access and redistribution rights; no leaked credentials. |
| P2 | Session revocation, upgrade governance, zero-shot griefing | Document residual risks; improve after verified MVP without changing active-round rules. |

**Decision log:** User-fixed decisions: Orbshot brand, native devnet SOL deposit/payout, at least three players, two assets selected from target pool of 4–6, 18 seconds, orb from t0, prediction lock at t12, max two shots with second free, nearest wins and shared ties, no underlying asset purchases. Engineering defaults selected for this PRD: 9×9 grid, 0.1 SOL entry, cap 20, no fee, per-round immutable calibrated scale, Manhattan scoring, fixed signed Pyth evidence, base custody, full-refund timeout, no-shot refund, explicit settlement and storage policy, service stack and proposed performance targets. These require engineering sign-off. This is an implementation specification, not a security audit, running product, or verified live deployment.

### Preparation QA record

The standalone reference model was executed successfully: 6 fixed coordinate vectors, 10 fixed settlement vectors, 10,000 seeded randomized conservation checks and invalid-input rejection. This verifies the arithmetic model only. Rust/Anchor, MagicBlock, Pyth verification, live networking, actual SOL transfers and security gates remain engineering acceptance work.

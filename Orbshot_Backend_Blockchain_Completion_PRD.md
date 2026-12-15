# Orbshot — Backend, Blockchain & Live Services Completion PRD

**Document ID:** ORB-ENG-002 | **Version:** 1.0 | **Date:** 15 December 2026  
**Status:** Implementation requirements; not a statement of deployed readiness  
**Environment:** Solana devnet + MagicBlock devnet; native test SOL only  
**Audience:** Protocol, backend, SRE, security and QA engineers  
**Companion:** `Orbshot_UI_UX_PRD.md` (ORB-UX-001)

## 0. How to use this document

This is a **delta PRD**, not a replacement architecture or a rewrite of the existing repository. Use it alongside the master `ORBshot_PRD.md` (v1.0, §§1–17) and `Orbshot_Money_Flow_and_Architecture_PRD.md`. Keep all existing implemented functionality that satisfies these requirements. Every work item must be mapped to the current commit before engineering begins. Close already-satisfied items with reproducible evidence; do not reimplement them.

**Evidence boundary.** The preceding repository review of `anindhabiswas25/orbshot` reported Rust instructions for native SOL escrow, VRF, private shots, signed oracle evidence, deterministic scoring, claims and timeout refunds; TypeScript SDK/CLI; API, worker and market-gateway services; and recorded devnet integration/load tests. In the present research pass the GitHub landing page, API, raw files and load report could not be retrieved. Consequently, this document relies on the preceding audit as a dated baseline, and on the two available original PRDs. It is not a fresh commit-by-commit audit. The current branch may already contain fixes. File paths below are review pointers, not assertions that a defect still exists. The first engineering deliverable is a commit-pinned gap matrix and reproducible validation.

**No simulation in the shipped product.** All user-facing market updates, entry transfers, participant counts, round schedules, predictions and outcomes must come from real devnet execution and current financial feeds. No fabricated bots, placeholder payouts, mock prices, client-side outcome generation, paper balances or fake live status. Offline historical market analysis, deterministic unit tests and fault-injection tests are engineering-only, never runtime fallback. If providers fail, degrade transparently, stop admission where necessary, and use canonical refund paths. Devnet SOL is test currency and is not represented as having monetary or redemption value. Mainnet, fiat payment, monetized wagering and real-money launch are out of scope.

## 1. Product invariants and scope

| Parameter | Requirement |
|---|---|
| Participants | 3–20 distinct wallet entries per round; minimum three valid predictions for settlement |
| Entry | 100,000,000 lamports (0.1 devnet SOL), current default; immutable per round |
| Assets | Target 4–6 certified volatile feeds, two distinct randomly chosen; three-feed fallback only if explicitly documented and displayed |
| Arena | 9 × 9, 81 distinct cells; versioned per-asset widths |
| Clock | 18 s market interval, input [t0,t0+12), locked [t0+12,t0+18); opening and closing evidence at exact scheduled times |
| Shots | One or two distinct targets; second free; full replacement until lock; last authoritatively accepted revision counts |
| Scoring | Minimum normalized Manhattan distance to continuous final coordinate; integer arithmetic; no clipping |
| Settlement | Equal rank-one entitlement, deterministic lamport remainder by seat; no time tiebreak |
| No-shot | Entry refunded; if valid count <3, cancel and refund all |
| Fee | Zero platform fee; network fees and storage/rent separately accounted |
| Privacy | Confidential until t18; no public opponent targets/revisions before close |
| Custody | Native SOL held on base Solana; no delegated vault, no backend withdrawal authority |
| Recovery | Permissionless cancellation after guards/deadlines, direct claims to original wallet, no forfeiture |

Do not add new token, pooled asset investment, DEX, liquidity counterparty, leverage, odds, multipliers, house balance, automated entry or automatic replay. No changes to settled or funded-round rules. The shipped architecture is a real-time devnet application with operational rigor, not a mock trading terminal.

## 2. Baseline and implementation queue

Prior review evidence (must reproduce at current SHA): Round 44 reportedly supported 20 players and 100 spectators, 80 accepted updates, zero reported update errors, 100 spectator reconnects, 37,500 WS messages, no observed pre-close target leakage and 13 s settlement. Reported p95 PER acknowledgment was 886 ms against 500 ms target; tick receipt age p95 53 ms did not establish publisher age; stream 4.67 Hz versus 5 Hz target. One result is not a latency distribution. Prior rules report three configured assets (BTC/ETH/SOL), draft volatility scales, and 30 s schedule lead versus original 15 s. Prior source inspection identified provisional live opening baseline, missing source timestamp in live data, and questions about round-specific session scope and permission readiness. These are verification leads, not confirmed exploits.

| ID | Work | Priority | Existing location / evidence | Closure |
|---|---|---|---|---|
| E00 | Commit-pinned inventory, build and live baseline | P0 | repo, master PRDs, `docs/step8/load.json` | manifest + reproduced suite |
| E01 | Certified asset registry and calibration | P0 | `deployments/rules-v2.devnet.json` | 4–6 certified or signed scope exception |
| E02 | Shared live/verified baseline and timestamp quality | P0 | `services/market-gateway/src/orb.ts` | no provisional-as-authoritative, source-age tests |
| E03 | Exact oracle settlement and evidence durability | P0 | oracle/settle handlers, worker | exact signed timestamps, archive + verifier |
| E04 | PER permissions, private clock, session isolation | P0 | private shot handlers, readiness | adversarial suite and live boundary proof |
| E05 | Escrow invariants, claims, upgrade and recovery | P0 | `lobby.rs`, `claim.rs`, `settle.rs`, `math.rs` | actual transfers + adversarial tests |
| E06 | Timing, lifecycle and latency | P0/P1 | coordinator, SDK, PER routing | measured SLOs and reliable state machine |
| E07 | Public API/SDK and realtime state contract | P0 | `services/api`, SDK | consumer contract tests |
| E08 | Deployable services, persistence and observability | P0 | compose, API, worker, gateway | clean deploy and incident recovery |
| E09 | Scalability and operational improvements | P1 | worker leases, RPC, DB | repeated load + isolation |

P0 blocks general availability of the devnet product; P1 improves resilience/scale after P0 closure. Do not mark a work item closed based on README claims alone. Suggested owners: protocol E03–E05; market E01–E02; backend E06–E07; SRE E08–E09; QA independently verifies every gate. Dependencies: E00 → E01/E02/E03/E04/E05 → E06/E07 → E08 → integrated E09. UI can develop against the stable schemas in parallel, but release only against live service evidence.

## 3. High-level architecture and trust boundaries

```mermaid
flowchart TD
    W[Wallet and browser SDK] -->|signed join / claim| S[Solana devnet program]
    W -->|owner-only scoped session and shots| P[MagicBlock PER]
    W <-->|public REST + WSS| A[API gateway]
    S --- V[Round vault PDA: native SOL]
    S --- R[Round / roster / claims / evidence]
    M[MagicBlock public price feeds] --> G[Market gateway]
    O[Pyth signed market evidence] --> E[Evidence worker]
    G --> D[(PostgreSQL public read models / event stream)]
    A <--> D
    C[Coordinator + indexer + reconciler] <--> D
    C --> S
    C -->|schedule, seal/return only| P
    E -->|verifiable signed payload| S
    P -->|sealed canonical records after t18| S
    E --> B[(Content-addressed proof archive)]
    S -->|canonical result| D
```

| Authority | Source | Not authoritative |
|---|---|---|
| Funds / entitlement / claim | Base program accounts and finalized transfers | API cache, DB, UI |
| Immutable rules, pair, roster, deadlines | Round state and authenticated VRF callback | backend settings after creation |
| Current player's accepted shots | authorized PER record + revision | browser animation, public WSS |
| Price truth for settlement | signed exact-time Pyth evidence accepted by contract | receipt timestamp, latest price, HTTP JSON |
| Live market view | certified MagicBlock feed, verified baseline, explicit quality | interpolated visual frames |
| Public history | indexed canonical chain with commitment and gap detection | unverified metrics |

Backend is a coordinator and read-model provider, not a custodian or adjudicator. Its outage may delay or cancel a round under deterministic rules, never manufacture a result. PER uses TEE/permission trust assumptions; not ZK privacy. Pyth signer infrastructure and feed availability are external trust dependencies. A program upgrade authority can affect future program behavior: document and protect it, never label the system immutable unless authority genuinely removed.

## 4. E00 — Reproducible baseline before changes

1. Checkout `main` at an explicit SHA; save `git status`, toolchain versions, IDL hash, dependency lockfile hash, rules version, devnet genesis hash, deployed program ID and upgrade authority in `docs/verification/current-baseline.json`.
2. Enumerate current workspace packages, exact commands, CI workflows and migrations. Compare every prior PRD acceptance case with implementation and test evidence. Record statuses `PASS`, `FAIL`, `NOT_RUN`, `OUT_OF_SCOPE`, `SUPERSEDED_WITH_APPROVAL` and owner. Unknown is never pass.
3. Run existing Rust, Anchor/SBF, TS, Python reference, API, SDK and integration tests using pinned versions. Verify local artifacts against deployed bytes where possible; if not reproducibly built, state the limitation. Check clean install using lockfiles.
4. Run an actual devnet round with three independent test wallets, real feeds, two shots, onchain finalization and claims. Capture all signatures, timings, account deltas and proofs. Verify with independent RPC and CLI. Repeat tie, no-shot, and failure cases with devnet wallets under operator-controlled tests; do not seed public lobbies with fake participants.
5. Reconcile schema differences between current deployed rules and original PRD, especially schedule lead, endpoint shapes, session binding and evidence policy. Changes require an explicit versioned decision record before rollout.

Deliverable: `docs/verification/closure-matrix.md`, `current-baseline.json`, raw logs with sensitive values redacted, and current deployment manifest. No credentials or private shots in public artifacts before reveal.

## 5. E01 — Asset certification and empirical grid calibration

Maintain a canonical asset manifest with `symbol`, human name, quote currency, Lazer ID, ER feed account/program and network, exponent, `cell_step_ppb`, channel, freshness threshold, confidence threshold, status, calibration version and provenance. Immutable round rules hash commits the selected manifest and scoring version. Do not treat token mint address as oracle feed ID. Verify the live feed and settlement feed represent the same market definition and quote.

**Certification workflow:** BTC, ETH and SOL first; expand to at least a fourth volatile asset only after MagicBlock account availability, authenticated Pyth exact snapshots, exponent, timestamp and confidence checks pass. XRP/DOGE/BNB are candidates, not confirmed feeds. For each asset capture correct feed ownership, positive values, aligned exact opening/close responses, sample quality, negative wrong-feed/wrong-exponent test and actual devnet verifier acceptance. If fewer than four are certified, publish a three-asset exception; do not fabricate missing feeds or silently substitute unrelated markets. VRF must choose from the immutable certified registry without duplicate assets or discretionary reroll. Verify unordered pair coverage with axis-order policy fixed by rule version; document distribution and rejection sampling or proven equivalent unbiased mapping.

**Calibration** (engineering-only historical analysis, no runtime simulated rounds): Collect seven days of timestamped data with at least 5,000 valid nonoverlapping aligned 18-second returns per asset. Exclude invalid/missing observations and disclose missing fraction. Use identical start/end feed definitions to live settlement. Split chronological data into fit and held-out periods; compute absolute-return P95 on fit, divide by 4, round up to nearest 1,000 ppb and clamp to 5,000–2,000,000 ppb per existing PRD. Evaluate held-out center-cell occupancy, per-axis/combined overflow, reachable cells, pair correlation, tick movement, and final-coordinate spread. Targets (<40% center occupancy, 5–15% overflow) are exploratory and must specify denominator and whether combined or per-axis; do not tune to favor a player or guarantee any distribution. Report alternative sizes 7/9/11 for design evidence; ship 9 unless product decision changes. Tie rates from actual participation only; historical market replay alone cannot infer participant picks. Publish sample window, dataset hash, source, script SHA, missing rates, p95, widths and holdout metrics. Store versioned manifest before accepting entry. Recalibrate periodically offline, promote only to future rounds; never move cell meanings mid-round.

Acceptance: reproducible manifest; signed feed proof for each supported asset; no unsupported pairs in VRF tests; grid widths fixed in each round; UI and Rust SDK cell mappings identical.

## 6. E02/E03 — Live market data and exact settlement

### 6.1 Shared canonical coordinates

Use `return_ppb = trunc((price-open)*1_000_000_000/open)` and normalized micro-cell coordinate per master PRD's precise integer implementation (same truncation/rounding and bounds, checked wide arithmetic). For cell `id` 0–80: column `id%9`, row `floor(id/9)`, center `(col-4,4-row)` in cell units. Display may interpolate between real ticks only; scoring always uses continuous exact signed normalized close. No grid clipping for scores or fake smoothing beyond latest known point. Preserve raw price/exponent and source timestamp. Do not introduce floating-point into consensus. UI may convert bounded values to pixels only.

### 6.2 Quality model (contract with UX PRD)

| State | Meaning | Service and UI behavior |
|---|---|---|
| BASELINE_PENDING | Exact t0 baseline not verified | grid axes visible; no canonical moving orb until verified; show waiting; no auto-shots |
| LIVE | Matching feed identities, source age known and within threshold, verified baseline | stream authentic coordinate and quality |
| INDICATIVE | Real provider update but source timestamp not available or equivalence not proved | label explicitly, never report publisher age as measured; no authoritative live claim |
| STALE | Last tick too old or feed missing | freeze last known point, show age and degraded status |
| VERIFYING_RESULT | t18 passed, awaiting signed close and chain acceptance | stop animation, do not announce winner |
| VERIFIED_CLOSE | exact closing evidence accepted | canonical position; rank only after finalization |
| UNAVAILABLE | dependency or quality invalid | stop new admissions, keep recovery visible |

Use independent `round_phase`, `market_quality`, `admission_status`, `claim_status`; do not conflate them. Source timestamp and receive timestamp are different. Define `source_age_ms = now_synced - feedUpdateTimestamp`, negative beyond measured clock tolerance is invalid. Pair skew is absolute difference in source times; proposed healthy limit 1s per feed, tighten with measurements. For latest-only ER accounts without source timestamp, report null and `INDICATIVE`; investigate certified signed-stream companion metadata from Pyth Pro and exact mapping. Do not replace missing source time with receive time. If authoritative live experience cannot be established, keep release gate open; a documented degraded spectator mode is allowed, not a simulated or silently substituted feed.

### 6.3 Opening baseline

At scheduled t0, capture exact signed snapshot using fixed channel and feed IDs. Request asynchronously with priority and bounded retries; validate signature, trusted signer/registry, timestamps, exponent, freshness, confidence and price bounds in contract. Record `open_evidence_hash` and canonical opening values once; market gateway consumes the same immutable baseline. If exact evidence arrives after t0, do not shift t0, extend input or silently recenter from a provisional price. Broadcast `market.quality` change and baseline version. For UX fairness set admission gate for new rounds when opening acquisition health is degraded; for current round follow already-committed cancellation/settlement policy, never selectively alter winner. Propose a future rules-version readiness policy only after measured baseline delays; it must be deterministic and approved before deposits, not a worker discretion.

### 6.4 Exact close

Request Pyth signed Solana payload for both Lazer IDs at `t_end*1_000_000`, same channel and required properties (`price`, `exponent`, `confidence`, `feedUpdateTimestamp`). Validate exact timestamp and per-feed update freshness independently; verify signed bytes and official verifier/registry, not parsed JSON alone. Prevent wrong-feed, stale, replayed, wrong-kind, alternate signer and wrong-round evidence. Reuse evidence across rounds only if exact immutable feed/time identity legitimately matches; each round validates independently. On missing proof retry until canonical settlement deadline; no latest-price replacement. If evidence arrives after deadline, timeout guard wins. Measure terminal displayed vs verified coordinate difference, with source time and quality; expose reason, not a retroactive animation pretending the last display was exact.

Evidence worker stores content-addressed signed bytes, request metadata (no credentials), verification signature, hash and timestamps. Public proof includes both snapshots only when allowed by privacy policy; opening price can be public, private targets never before close. Use durable object storage and manifest, atomic hash verification, idempotent upload, index references; verify archive independently from DB. If archive missing, status `PROOF_INCOMPLETE`, no fabricated evidence. Document provider entitlement and budget; secrets server-side only. Signed-price and streaming documentation [R3–R6].

Acceptance: exact valid proofs accepted live; altered payload, signer, feed, exponent, timestamp, freshness, confidence rejected; source age missing not converted to receive age; no baseline jump disguised; canonical close matches independent SDK integer recomputation; outage leads to safe refund.

## 7. E04 — Private execution, authorization and time

Use existing PER per-player record and immutable private round header. Require canonical PDA seeds, roster seat, owning program/validator, correct delegation and actual permission configuration before marking ready. Do not infer usable permissions from mere existence of delegation record. If permission assertions unavailable on base, verify supported canonical integration and document trust dependency; no unsigned backend readiness flag. Test actual authorized and unauthorized reads/submissions before start.

Session keys: user-signed bounded authority; target program and instruction scope, wallet, expiry, intended round where SDK/program supports it; never permit deposit/withdraw/claim signing via gameplay key. If current SDK token is program-scoped rather than round-scoped, enforce round-specific authorization in program state or documented equivalent; revoke/expire old round sessions and test cross-round attempts. Keep keys memory-only where feasible; no logs, backend transmission, URLs or analytics. Reconnect uses owner-authorized read; revoked token cannot create another valid update. Private payload travels directly via authorized PER RPC, never public API/WS. Use monotonic revision and canonical sorted unique cells. Same revision/different data rejects, retry exact bytes or read current record before issuing next. A pending shot is not accepted.

Clock: compare base and PER Clock to scheduled signed timestamp timeline; measure offsets, granularity and boundary behavior with real devnet transactions. Input valid only `ready && t0 <= clock < t12`; seal/return only at/after t18, base register no earlier than t18. Program-level execution lane restriction must withstand direct base invocation, wrong validator, forged permission record, premature commit, alternate delegation CPI, stale header, expired or revoked session and cross-round account substitution. Do not assume a browser time or RPC send time is acceptance time. If time mapping or early-reveal guard cannot be enforced, block release; do not weaken it to improve latency.

Privacy tests: player A can read own record; B cannot read A via RPC/WS/history/logs/commits; anonymous and public routes cannot access any pre-close cells or revisions; crash and reconnect cannot leak; post-t18 only sealed canonical records become revealable. Verify administrative, observability and debug channels. Threat model includes TEE compromise, provider outage, collusion/Sybil wallets and upgrade authority; report residual risk. Distinct wallets are not proof of distinct people.

## 8. E05 — Native SOL money flow and financial closure

```mermaid
flowchart TD
    A[Wallet signs fixed devnet SOL entry] --> B[Atomic join + roster seat + vault PDA credit]
    B --> C[No movement of principal during 18s]
    C --> D{Canonical terminal state}
    D -->|valid proofs + at least 3 valid| E[Compute scores and immutable entitlements]
    D -->|deterministic cancellation guard| F[Refund all entries]
    E --> G[Winner entitlements + no-shot refunds]
    F --> H[Permissionless claim to entry wallet]
    G --> H
    H --> I[Finalized transfer and reconciliation]
    I --> J[Close vault only after all liabilities paid]
```

Keep base program vault and entries separate from PER. Join is atomic with one seat and exact transfer; raw donation is not an entry. Confirm wallet signature, expected round and rules hash; prevent duplicate join, late join, wrong entry, incorrect recipient and wrong vault. Sponsor pays account reserve and optional network fees separately, never from prize funds. Do not delegate vault or allow hot worker key to move principal. Fee zero. `D=entry_lamports`, `N=joined`, `V=valid`, `W=rank-one wallets`; finalized: `gross=N*D`, `refunds=(N-V)*D`, `pool=V*D`; `q=pool//W`, `r=pool%W`; first r winners by canonical seat receive q+1, others q. Cancel: all N receive D. Valid nonwinners receive zero. Each wallet receives at most one entitlement. `gross=refunds+payouts`; after terminal `claimed+outstanding=gross`; actual vault >= rent reserve+outstanding. Account creation rent and unsolicited lamports are not prize accounting. Finalized and paid are distinct. For all-four tie each receives own 0.1 SOL, before network fees. No-shot refund means nonparticipation griefing is possible; do not silently introduce forfeiture. Monitor repeated invalid rounds and investigate separately.

| Case | Gross SOL | Entitlements |
|---|---:|---|
| 4 valid, single winner | 0.4 | winner 0.4 |
| 4 valid, 2 joint winners | 0.4 | 0.2 each |
| 5 joined, 1 no-shot, 3 tied | 0.5 | refund 0.1; 133333334/133333333/133333333 lamports |
| 3 joined, 1 no-shot | 0.3 | cancel, 0.1 each |
| 4 valid, all tie | 0.4 | 0.1 each |
| Timeout after partial reveals | N×0.1 | all receive entry; no partial winner payouts |

`claim_for` may be initiated by a keeper or any payer, but destination is canonical entry wallet, entitlement immutable, claimed flag and transfer atomic. A duplicate claim returns stable no-op/error and never pays twice. Auto-service claims are convenience; direct SDK/CLI claim and cancellation using base RPC must work without API/PER. Retry ambiguous send only after checking signature, blockhash validity and canonical state. Record finalized transfer signature and actual balances; no expiration, no arbitrary sweep. Vault close only after all positive liabilities claimed; return reserve/surplus to documented original sponsor per master PRD. Preserve terminal records or audited immutable tombstones to prevent replay. Reconciler compares stored claims, entry flags, actual vault lamports, finalized transaction deltas, rent and outstanding entitlement; on discrepancy pause admission, alert, preserve claims. Upgrade process must drain active funded/delegated rounds, verify no unresolved liability risk, compare bytecode and manifest, separate admin/upgrade/keeper keys. Use multisig or documented controlled devnet authority; no arbitrary override of funded round outcome.

Adversarial live gates: altered recipient, duplicate join/claim, raw donation, wrong round/vault, double finalization, race finalize vs timeout (deadline equality timeout), insufficient vault reserve, no shot, 0/1/2/3 valid, all tie, dust split, partial return, worker/API outage, repeated claims by different fee payers, rent change, keeper depletion, upgrade with outstanding funds, restart mid-settlement. Run reference vectors in Python/Rust/TS and actual devnet transfers for financial scenarios. No private target exposure in logs.

## 9. E06 — Lifecycle, scheduling and performance

Canonical `OPEN → PREPARING → SCHEDULED → ACTIVE → LOCKED → SETTLING → FINALIZED`, with deterministic `CANCELLED` transitions. Active/locked may be derived by chain time. Lobby seals at capacity/deadline with >=3 entries, otherwise refund. Freeze roster and pair once; no reroll. Preparation timeout (original 90s) and start lead (prior report 30s rather than 15s) read from approved deployed rules; do not hardcode outdated duration. Require readiness before t0; missed deadline uses canonical cancellation. t0/t12/t18 immutable. Settlement deadline originally t18+120s; equality timeout wins. UI timer is advisory from synced chain time, not server clock as authority. Always expose real time remaining, not fake countdown resets.

Coordinator: chain-state-driven, durable jobs keyed `(round,action,seat)`, transaction signatures/status, leases/heartbeats, bounded concurrency, jittered retries, deadlines and recovery from canonical state. Lock worker per action; onchain idempotency is final defense. Detect finalized/confirmed rollback, WS gaps, missed subscriptions and expired blockhashes. Never retry irreversible transaction blindly. Track `OPEN`, `PREPARING`, `SCHEDULED`, live phases, settling, terminal and outstanding claims independently. For low lobby occupancy, show real count and deadline; no fake players or forced start. Maintain single unresolved active round until concurrency proof; optimize preparation by parallel independent seat setup/permission checks and safe batching within transaction limits. Prepare next-round read-only registry/market data without accepting extra funds before supported isolation. Later enable overlapping lobbies only after independent round vault/state/clock/worker/API tests; not a prerequisite to correctness.

Latency investigation: trace click→local build→session signing→RPC route→PER acceptance→authorized revision read→UI ack. Prewarm authenticated RPC/session before t0; cache static IDL/rules; avoid redundant polling and sequential awaits; serialize updates per player, coalesce only unsent intent (never acknowledged state); reuse provider connection where supported. Avoid skipped confirmation or weaker permission validation to hit target. Capture timestamps at every stage without cells. Measure geographic RTT (multiple regions) and actual p50/p95/p99; include failed/late requests in separate rates, no selective exclusion. UI can render pending immediately but must never mark accepted without receipt. Use advisory cutoff from master PRD (500 ms initially); do not shorten contractual deadline invisibly. Surface possible late acceptance only until authoritative outcome resolves.

| Service level | Proposed gate, healthy devnet |
|---|---|
| PER end-to-end acknowledgment | p95 <=500 ms; report p99 and rejected/unknown ratio |
| Market stream | >=5 Hz when feeds healthy; p95 publisher age <=1s for certified LIVE |
| Opening evidence | report p50/p95; target <=1s from t0, investigate feasibility before binding gate |
| Terminal result | p95 <=15s after t18; distinguish finalized claim latency |
| Concurrency | 20 real test wallets +100 spectators per room; 30 consecutive rounds across test windows |
| Reconciliation | 100% terminal entitlements; zero unexplained lamport discrepancy |
| Privacy | zero unauthorized pre-close reads/fields |
| Recovery | permissionless refund/claim works after deadline without API or PER |

Targets are not measured promises. Publish denominators, environment, sample times, failures, percentiles and source-age coverage; deviations require a documented release decision and UX degradation. No fabricated performance data.

## 10. E07 — API, SDK and realtime contracts for the product

Preserve existing routes and schema conventions. Add compatible fields or version a breaking change. Publish generated OpenAPI 3.1 and TypeScript contract package from one source of truth; current repository paths to be confirmed in E00. All financial integers and timestamps serialize as decimal strings, not JavaScript Number. Use `network=devnet`, `program_id`, `rules_hash`, `round_id`, `as_of_slot`, `commitment`, `request_id`, `schema_version` in appropriate envelopes. Every data field has an authority, update cadence and null semantics. Public endpoints cannot read private targets. UI cannot rely on indexer latency for shot acceptance.

| Endpoint/interface | Product requirement |
|---|---|
| GET `/v1/config` | Network, trusted program IDs, IDL/rules hashes, assets, fee/entry, session scopes, network/provider availability |
| GET `/v1/rounds/current` | Lobby or active round, authoritative phase/deadlines, roster counts, deposited pool, readiness, next-round availability |
| GET `/v1/rounds/{id}` and `/entries` | Immutable pair/scale, public seats and terminal ranking only; no pre-close opponent shots/counts/revisions |
| GET `/v1/rounds/{id}/market` | Latest coordinate, baseline status, raw returns and feed timestamp quality; null if unavailable |
| GET `/v1/rounds/{id}/result` | Canonical terminal outcome, ranked valid entries, cancellation reason, entitlement, claimed/outstanding amounts, finalization signature |
| GET `/v1/rounds/{id}/proof` | Evidence manifest, signed bytes/hash, rule/VRF/reveal/settlement/claim references, completeness |
| GET `/v1/wallets/{wallet}/entries` | Paginated history, outstanding claims, commitments, gross payout/refund and entry; no private active shots |
| POST `/v1/auth/challenge`, `/verify` | Domain/network-bound expiring one-use wallet challenge; token expiry and revocation |
| POST `/v1/tx/join`, `/claim`, `/cancel-timeout` | Unsigned transaction templates; verify canonical destination/rules, explicit fees, no arbitrary instructions |
| GET `/v1/transactions/{signature}` | Pending/confirmed/finalized/failed/expired/unknown; no sensitive PER payload |
| SDK direct PER shot update | `replaceShots(round,cells,revision)` and `readOwnShots` with authorized session; no public plaintext relay |
| SDK direct base recovery | Build cancellation and claims from verified account/IDL via base RPC, independent of app API |
| GET `/health/live`, `/health/ready` | Minimal status, internal dependency detail gated; separate admission readiness from claim availability |

**Proposed additive market envelope** (schema example, not real data or an actual response):

```ts
type MarketQuality = 'BASELINE_PENDING'|'LIVE'|'INDICATIVE'|'STALE'|
  'VERIFYING_RESULT'|'VERIFIED_CLOSE'|'UNAVAILABLE';
type MarketTick = {
  round_id: string; epoch: string; seq: string;
  quality: MarketQuality; baseline_verified: boolean;
  baseline_evidence_hash: string | null;
  observed_at_ms: string;
  axes: [AxisObservation, AxisObservation];
  x_microcells: string | null; y_microcells: string | null;
  coordinate_status: 'indicative'|'verified_close'|'unavailable';
};
type AxisObservation = {
  asset_id: string; symbol: string; mantissa: string | null;
  exponent: number | null; source_timestamp_us: string | null;
  receipt_timestamp_ms: string | null; source_age_ms: number | null;
  return_ppb: string | null; cell_step_ppb: string;
};
```

`LIVE` means certified fresh market stream, not that each intermediate coordinate is a finalized onchain result. `coordinate_status=verified_close` only after accepted closing proof. Require matching round ID, immutable baseline hash and axis order. Unknown timestamps are null; market status is unavailable if coordinates cannot be derived. The UI may interpolate from two received observations for display but must stop at last observation during gaps. Signed evidence remains source of settlement. Claim status per entry: `not_entitled`, `entitled`, `pending`, `confirmed`, `finalized`, `unknown`/retryable error (map existing enum rather than duplicate); do not report paid merely because result is finalized.

**WebSocket:** authenticated owner data must not be broadcast. Public `/v1/stream` supports subscribe/unsubscribe, snapshot, epoch, sequence, chain commitment, heartbeat, `round.phase`, `roster.changed`, `pair.selected`, `market.tick`, `market.quality`, `round.finalized`, `round.cancelled`, `claim.updated`, and resync. Per-round sequence with epoch; gaps fetch snapshot, terminal events never dropped; coalesce market ticks only, bound queue and disconnect slow consumers, reconnect with jitter. Terminal snapshot always supersedes stale tick. On reconnect reconcile current wallet entry and authorized private record, not just public state. Timestamps for countdown include authoritative chain sample and receipt age; use monotonic elapsed time for advisory UI. Session or auth expiration prompts user rather than faking success. Protect CORS, WSS auth if needed, input size, IP/wallet rate, challenge replay, CSRF where cookie auth applies, and origin allowlist. Explicit `409` conflicts for phase/revision, `429` for throttling, `503` dependency unavailable with retry guidance; stable domain error codes and user-safe messages.

**History/proof additions:** if missing, expose entry, valid/invalid status, best normalized error, competition rank, gross payout entitlement, refund, network fee known/unknown, transfer signature, outstanding amount and proof availability. Don't infer net from gross; `net_before_fees=actual gross transfer-entry`. No fiat estimate for test SOL. A wallet may have several prior outstanding claims while current game active; UI can recover each independent of new deposits. Never accept alternate claim recipient. Proof manifest version and content hashes are verified in SDK; display explicit incomplete evidence instead of invented results. Support linkable round and recovery records. All client transaction templates checked for cluster, program ID, fee payer, instruction and expected round/rules before signing.

Acceptance: contract tests shared with frontend; fixtures from genuine archived devnet responses with test labels (not runtime data); 100 spectator reconnects without false phase/payout; gap handling; stale status; owner session refresh; a direct API-offline refund; no private targets in HTTP/WS/analytics; schema backwards compatibility or explicit version migration.

## 11. E08 — Deploy, persist, monitor and operate

Provide one reproducible deployment configuration for API, worker, market gateway, PostgreSQL and optional telemetry/cache; reuse current components. Build pinned containers from clean lockfiles, multi-stage nonroot runtime, health checks, restart policy, graceful shutdown, resource limits and migration job. Do not put private validator credentials or Pyth keys in browser bundles. Public API and WSS use TLS, allowlisted origins and authenticated sessions; separate internal worker endpoints. Devnet cluster/genesis/program ID guard on startup, manifest verification, no mainnet RPC fallback. Different signer keys for fee payer, storage sponsor, upgrade/admin, and user sessions. Keep least privilege; secret store, rotation, balance caps/alerts, no raw keys in logs or git. Sponsor funding from devnet test resources; failure pauses admissions if necessary, not deduction from prize pool.

**Persistence:** Postgres indexed canonical round/entry/account state; unique `(round,seat)`, `(signature,event_index)`, job key, content hash; use numeric columns for u64/u128 as required, no lossy JS parsing. Idempotent finalized projection, tentative confirmed state marked, rollback/reindex on disagreement. Job lease and event state transactional. Durable proof archive with content-addressed paths, integrity verification and retention (minimum 90 days, original PRD; extend with storage budget), public availability only after authorized reveal. DB backups daily, restore test and index rebuild from chain; archive is not financial authority. Devnet resets may erase chain data; pause old-genesis admissions and explicitly show historical evidence only. Do not claim permanent access after network reset.

**Observability:** structured safe logs, request/round/signature correlation; never log private targets, session secrets, signed auth headers or raw pre-close transactions. Metrics for admission and round states, oracle source age/receipt age/skew, baseline acquisition, VRF latency, PER permissions/revisions/ack, seal/return, proof submission, finalization, claim, refund, reconciliation, active liabilities, WS lag/gaps, DB health, RPC errors, queue lease age, keeper reserve, credential expiry. Distributed trace spans without private payloads. Alerts: any lamport mismatch, suspected leakage, clock drift >500ms during verification, proof missing near deadline, stale data >2s, unhealthy RPC or TEE, fee payer low, stalled job, unresolved round after deadline. Keep public status minimal and informative.

| Incident | Runbook |
|---|---|
| Market/Pyth outage | Mark quality, stop admission, retry fixed evidence, let canonical timeout refund; never fake ticks |
| PER outage | Stop new preparation, preserve existing escrow, attempt canonical state return, refund after deadline if necessary |
| API/DB outage | Base RPC recovery available; restart, rebuild projection, reconcile all liabilities before new admission |
| Indexer lag | Mark stale and commitment; do not infer payout; reindex and verify against RPC |
| Fee payer low | Pause sponsored joins/new rounds if needed, alert; independent claim remains possible |
| Privacy incident | Disable new admission, isolate affected logs/service, preserve evidence, follow fixed settlement/refund rules |
| Vault mismatch | Stop new rounds, audit onchain entries and transfer deltas, no arbitrary sweep or admin reassignment |
| Upgrade needed | Drain funded/delegated rounds, verify obligations, publish new manifest, staged rollout and rollback plan |

Operator controls may pause *new* rounds, never deny existing claims or select winners. Incident drill with real devnet test wallets and recorded timestamps. Health status distinguishes live process, dependency readiness, admission readiness and recovery availability. Publish concise operational runbook, restart/migration/restore scripts and deployment manifest.

## 12. E09 — Scale and resilience without protocol rewrite

Begin with existing single-room architecture, optimize critical path first. Bound RPC concurrency, backoff and failover only to compatible devnet providers with equivalent program/commitment/TEE authorization; validate provider identity, do not silently switch cluster. A public RPC failover does not imply private rollup failover. TEE failure uses canonical recovery rather than moving private state without supported proof. Separate market fanout from worker duties; coalesce superseded ticks; avoid per-spectator chain subscriptions. Reuse shared price streams keyed by feed and rules; isolate per-round baselines. Keep authoritative state in accounts, read models in DB, optional cache disposable. Profile DB pool, WSS send queues and API rate limits. Use multiple worker replicas only with lease + onchain idempotency.

Future multi-room feature requires a separate approved protocol revision: namespace accounts/jobs/events by room+round; independent escrow, fixed rosters, independent time windows; never share funds, private targets or session authority. Load-test overlapping rooms and independent cancellation. Do not ship automatic replay, automatic deposits or new reward systems. Scale by room and live data capacity, not by inventing activity.

## 13. QA and release evidence matrix

| ID | Verification | Required evidence |
|---|---|---|
| Q01 | 3 and 20 real test-wallet entries; exact deposit and duplicate rejection | Devnet signatures + pre/post balances |
| Q02 | Two assets from certified registry and no reroll | VRF proof + rules hash |
| Q03 | t0/t12/t18 exact, last acknowledged update, late reject | PER/base clock traces + negative cases |
| Q04 | one/two/free shots, duplicate/third rejected, revision replay | Live record and contract tests |
| Q05 | no unauthorized reads or early commits; session revoked/cross-round | Adversarial PER test report |
| Q06 | exact open/close proof; bad signer/time/feed/freshness rejected | signed payload, verifier tx, failing tests |
| Q07 | source age, baseline pending and stream gaps | real tick traces, UX contract response |
| Q08 | nearest score including overflow, equal error and dual-shot best | Python/Rust/TS shared vectors + devnet result |
| Q09 | single winner, ties, dust, all tie, no-shot and min valid | finalized transfers and reconciled lamports |
| Q10 | timeout and permissionless refund with API/PER down | independent base RPC signatures |
| Q11 | duplicate claim, wrong destination, wrong vault, late finalize | negative transaction tests |
| Q12 | 20 players/100 spectators, 30 rounds, 2 workers, restart | reproducible raw metrics + percentile report |
| Q13 | DB restore, proof archive and reindex | recovery logs and checksum |
| Q14 | current deployment and CI, no mock runtime | commit/IDL/program manifest and live flow |
| Q15 | UI API integration, wallet rejected/unknown, no false paid status | end-to-end browser tests against actual devnet |

Use deterministic unit tests and offline market history for engineering validation only, not as shipped gameplay. CI: lint, formatting, Rust unit/property, SBF build, TypeScript checks, API schema tests, shared scoring vectors, security/secret scan, migration validation. Separate live suite uses bounded devnet test wallets and provider quota, secrets injected via CI, no user funds. Archive proof and failure artifacts; mark flaky and investigate rather than mask. Test oracle and TEE loss by blocking dependencies in controlled environment; preserve deterministic contract rules. Include independent review of accounting, program ownership, CPI, PDA seeds, signer and verifier constraints. A professional devnet release is not a mainnet security audit.

**Definition of done:** all P0 items have owner, commit and passing reproducible evidence; security and financial invariant review complete; live deployment matches manifest; UX contract states all exercised; no fake live data; documented P1 exceptions with safe degradation and user-visible limitations. Record actual measured SLOs, not assumed values. Keep all deposits and payouts on devnet. Any future monetary launch is separate legal/security work.

## 14. Resources and implementation references

Original PRDs (local handoff): `ORBshot_PRD.md`, §§2,4–15, and `Orbshot_Money_Flow_and_Architecture_PRD.md`. Repository review pointers (access failed during this pass, recheck at current SHA):

- [Orbshot repository](https://github.com/anindhabiswas25/orbshot)
- [Rules manifest](https://github.com/anindhabiswas25/orbshot/blob/main/deployments/rules-v2.devnet.json)
- [Load report](https://github.com/anindhabiswas25/orbshot/blob/main/docs/step8/load.json)
- [Market gateway coordinate implementation](https://github.com/anindhabiswas25/orbshot/blob/main/services/market-gateway/src/orb.ts)
- [Claims](https://github.com/anindhabiswas25/orbshot/blob/main/programs/orbshot/src/instructions/claim.rs), [settlement](https://github.com/anindhabiswas25/orbshot/blob/main/programs/orbshot/src/instructions/settle.rs), [math](https://github.com/anindhabiswas25/orbshot/blob/main/programs/orbshot/src/math.rs)

External references checked or linked for implementation on 15 Dec 2026:

- R1 [MagicBlock developer documentation](https://docs.magicblock.gg/) — ER/PER/VRF/session and execution integration; resolve pinned SDK docs via documentation index.
- R2 [MagicBlock real-time pricing oracle](https://github.com/magicblock-labs/real-time-pricing-oracle) — actual feed accounts and streaming semantics, verify availability on devnet.
- R3 [Pyth signed prices at an exact timestamp](https://docs.pyth.network/api-reference/on-chain-updates/signed-price) — historical signed request; Lazer IDs and timestamp.
- R4 [Pyth Pro payload reference](https://docs.pyth.network/pro/payload-reference) — signed fields and per-feed update time.
- R5 [Pyth price subscriptions](https://docs.pyth.network/pro/subscribe-to-prices) — signed vs unsigned formats and live metadata.
- R6 [Pyth onchain verification / contract addresses](https://docs.pyth.network/pro/use-prices-on-blockchain), [addresses](https://docs.pyth.network/pro/contract-addresses) — verifier and trusted registry; prove deployed behavior with actual payloads.
- R7 [Solana developer docs](https://solana.com/docs), [fees](https://solana.com/docs/core/fees), [faucet](https://faucet.solana.com/) — account ownership, transaction fee and test funding model.
- R8 [Anchor](https://www.anchor-lang.com/) — pinned toolchain and account constraints.
- R9 [MagicBlock private payments example](https://github.com/magicblock-labs/starter-kits/tree/main/private-payments-demo) — TEE permission reference, not a substitute for Orbshot-specific verification.

**Decision log:** no new product financial rules are introduced. New proposed implementation contracts: explicit market-quality enum, content-addressed proof archive closure, round-scoped authorization verification, 30-round benchmark, deployment and API recovery gates. Proposed targets and three-asset exception need engineering sign-off. Current repository and live deployed program were not independently revalidated in this pass; E00 is mandatory. No new code, deployment or live financial tests were performed by the author of this delta specification.

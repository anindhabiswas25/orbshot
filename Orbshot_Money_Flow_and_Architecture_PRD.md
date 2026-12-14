# orbshot. | Money Flow & High-Level Architecture

**Product requirements document (PRD)** · v1.0 · 14 December 2026  
**Status:** Proposed implementation baseline; live integration gates open  
**Audience:** Protocol, backend, infrastructure, security and QA engineers  
**Environment:** Solana devnet and MagicBlock devnet exclusively  
**Scope:** Financial lifecycle, protocol architecture, service responsibilities, trust boundaries, recovery and release criteria. No frontend implementation.

> MUST denotes a release requirement. This document is a focused companion to the Orbshot master engineering PRD v1.0. It is a specification, not deployed software or a security audit. All SOL amounts below refer to test-network SOL, with no promised monetary value or redemption. Mainnet and real-value entry/payout are excluded, not a configuration switch.

## 1. Product and financial requirements

Orbshot is a multiplayer joint-market prediction arena. At least three wallets fund a shared, round-specific pool. Two distinct reference assets are selected using verifiable randomness. Their price changes from a fixed starting snapshot move a single orb across a 9 × 9 grid. Each wallet may submit or replace up to two distinct private targets for one entry payment. Inputs close at 12 seconds; the final market position is determined at 18 seconds. The wallet with the lowest prediction error wins the eligible pool; equal scores share it. No underlying asset is purchased. No market profit, LP, exchange, leverage, platform subsidy or token issuance is required to fund rewards.

| Requirement | Baseline |
|---|---|
| Chain and currency | Solana devnet, native SOL (lamports) for entry and payout |
| Entry | 0.1 devnet SOL = 100,000,000 lamports, equal per wallet |
| Participants | Minimum 3 funded distinct wallets; maximum 20; minimum 3 valid submissions to settle |
| Asset selection | 2 distinct assets from a frozen registry, target 4–6 certified assets |
| Grid | 81 cells, 9 × 9, fixed asset-specific scales per round |
| Shots | Up to 2 distinct cells, no extra charge, best shot per wallet |
| Timing | t0–t12 predictions; t12–t18 locked; settlement after t18 |
| Platform fee | Zero; transaction fees and account storage separate |
| Ties | One share per winning wallet, deterministic lamport remainder |
| No submission | Refund entry; cancel whole round if fewer than 3 valid submissions |
| Timeout | Permissionless cancellation and full entry refunds, no claim expiry |

User-fixed decisions include devnet native SOL, minimum three participants, two assets, two free shots per entry, the 18-second lifecycle and shared ties. Entry size, 20-wallet cap, grid size, fee policy, timeout and no-shot refund are engineering defaults carried from the master PRD and require sign-off. Distinct wallets do not prove distinct humans.

## 2. High-level architecture (HLA)

### 2.1 Component and trust-boundary diagram

```mermaid
flowchart TB
  U[Player wallet / client SDK]
  subgraph S[Solana devnet — authoritative money and results]
    B[Orbshot Anchor program]
    R[Round + Entry + Result PDAs]
    V[Round-specific native SOL vault PDA]
    B --- R
    B --- V
  end
  subgraph M[MagicBlock devnet — private execution and market data]
    P[PER: private shot records and round control]
    VR[VRF: verified pair selection]
    O[Public ER: live price feed accounts]
  end
  subgraph K[Orbshot backend — non-custodial orchestration]
    A[REST / WebSocket gateway]
    C[Round coordinator + transaction workers]
    E[Oracle evidence worker]
    G[Market gateway]
    I[Indexer + reconciliation]
    D[(PostgreSQL: derived public state)]
    I --> D
    D --> A
    G --> A
  end
  Y[Pyth: authenticated historical prices]
  U -->|signed join / claim / refund| B
  B -->|authorized setup / delegation| P
  U -->|scoped signed shot updates| P
  P -->|canonical return after t18| B
  B <-->|VRF request and verified callback| VR
  O -->|timestamped live prices| G
  Y -->|signed exact-time payload| E
  E -->|submit evidence for verification| B
  C -->|bounded lifecycle instructions| B
  C -->|prepare / seal / return| P
  B -->|events and finalized reads| I
  A <-->|public state, unsigned transaction templates| U
```

Solid arrows represent data or instruction paths, not SOL movement. Only the wallet-to-vault and vault-to-original-wallet paths carry competition funds. Base money accounts are never delegated, wrapped, bridged or held by a backend wallet. Architecture uses one Anchor program with separated base and PER instruction paths, subject to SDK compatibility validation.

### 2.2 Service responsibilities

| Component | Responsibility | Must never do |
|---|---|---|
| Solana Orbshot program | Enforce entry, roster, frozen rules, evidence, scoring, entitlements, claims and cancellation | Accept operator-chosen winners, redirected payouts or mutable active-round rules |
| Native vault PDA | Hold exactly tracked round liabilities plus independent reserve/surplus | Fund operating costs or another round |
| MagicBlock PER | Authorize, privately store and freeze player predictions; return canonical state after close | Hold player SOL or disclose targets early |
| MagicBlock VRF | Supply verifiable randomness for two distinct assets | Permit rerolling after an unfavorable result |
| MagicBlock public oracle | Supply timestamped market movements for live play | Substitute an arbitrary latest price for final settlement evidence |
| Pyth signed price provider | Supply authenticated opening/closing evidence | Allow unsigned server JSON to be treated as proof |
| API gateway | Discover rounds, return transaction templates/status and stream public state | Sign player withdrawals or expose private shots |
| Coordinator | Submit lifecycle instructions, retries, cancellations and optional sponsored claims | Override clocks, settlement or eligibility |
| Evidence worker | Retrieve and forward signed payloads; record proof references | Pick favorable timestamps or trust parsed JSON alone |
| Indexer/reconciler | Track chain state, transaction finality, liabilities and discrepancies | Become source of truth for balances or winners |
| Database | Cache/index public data, jobs and operational metadata | Store private prediction plaintext before reveal or authorize payouts |

### 2.3 Authoritative state and trust model

The Solana program is authoritative for money, roster, terminal state and entitlement. PER is authoritative for accepted confidential shots until canonical return. VRF callback and fixed registry determine pair selection. Signed market evidence, verified by the base program, determines outcome. WebSocket messages, client animation and PostgreSQL are derived convenience layers. Private execution uses infrastructure trust and access controls; it is not a zero-knowledge proof. Providers can fail or censor and force a refund. Program upgrade authority is a separate trust risk: use disclosed, restricted upgrade governance; freeze upgrades during active competitions; prefer immutable reviewed deployment for a fixed demo where feasible. Do not advertise the product as fully trustless or bot-proof.

## 3. Complete native SOL money flow

```mermaid
flowchart TD
  W[3–20 player wallets] -->|one signed entry each| V[Isolated native SOL round vault]
  V --> Q{Round can settle?}
  Q -->|No: terminal cancellation| F[Full entry entitlement for every deposited seat]
  Q -->|Yes: >=3 valid seats + all canonical records + verified prices| N[Classify all funded seats]
  N -->|Zero shots| R[Return original entry]
  N -->|Valid shots| P[Eligible prize pool]
  P --> A[Compute lowest error onchain]
  A -->|One winner| S[Entire eligible pool]
  A -->|Tied winners| T[Equal shares plus deterministic dust]
  F --> C[claim_for: fixed original wallet]
  R --> C
  S --> C
  T --> C
  C --> Z[Finalized Solana transaction]
```

### 3.1 Deposit and vault creation

1. Operator or sponsor creates a round, freezes configuration and funds account storage reserves independently. Vault is a program-owned PDA unique to the round. Sponsor funds transaction costs for sponsored actions independently of the pool.
2. Wallet signs `join_round` before lobby seal. Check devnet program ID, round ID, state, capacity, signer, unique entry PDA, configured amount and checked arithmetic. Atomically create entry, debit exactly 100,000,000 lamports through System Program CPI, credit vault and append immutable seat index to roster.
3. Expose deposit status as pending, confirmed, finalized or failed. A raw transfer to a vault is not a valid entry; duplicate transactions cannot create another seat. No late join. Do not start before funded roster is confirmed under the chosen finality policy; validate timing against devnet latency.
4. Deposit stays locked until a terminal result or cancellation. No withdrawal or early cash-out. Second shot never triggers a deposit, prize deduction or platform fee (network fees may apply unless sponsored).

### 3.2 Money flow during play

No participant SOL moves during the 18-second market interval. Only private prediction state changes; actual reference asset prices are data. Player sessions may update their own shots, never transfer SOL or authorize future entries. There is no automatic re-entry. Operator/service keys are limited to operational instructions and funding their own transactions.

### 3.3 Settlement and payouts

After t18, obtain verified exact opening and closing snapshots and all canonical returned private shot records. A missing record is not evidence of zero shots. If any mandatory evidence remains unavailable by the settlement deadline, cancel the entire round. Classify explicitly empty returned records as no-shot and refund those seats. If fewer than three valid players remain, cancel all entries. Otherwise compute each valid wallet's best score, derive winner set and freeze all entitlements in one terminal transition (scoring may be staged, but no partial payouts before finalization).

`claim_for` can be submitted by a player or sponsored by any caller, but the recipient MUST equal the original funded wallet in the canonical Entry PDA. Validate round/vault association, terminal state, entitlement, unclaimed flag, liability and reserve. Atomically mark claimed and debit the program-owned vault while crediting the recipient. A failed instruction rolls back money and state; retries cannot pay twice. Keeper should automatically submit outstanding claims; direct claims must work when the backend is offline. Announce winner and entitlement separately from actual finalized wallet payment.

Under Solana account ownership rules, the program can debit its own writable vault; use checked direct lamport mutation for outgoing transfers, not a System Program CPI attempting to debit the program-owned vault [S1]. Do not use SPL mints or ATAs for native SOL.

### 3.4 Financial equations and dust

All amounts are integer lamports (`u64`, checked multiplication/addition; use BigInt in TS and decimal strings in JSON).

```
D = fixed entry; N = funded seats; V = valid seats; W = tied winners
gross = N * D
refunds = (N - V) * D
eligible_pool = V * D
platform_fee = 0
q = eligible_pool // W
r = eligible_pool % W
```

For successful rounds, each no-shot seat is owed D; each winning seat is owed q plus 1 lamport if among first r winning seat indices in ascending order; other seats receive zero. For cancelled rounds each funded seat is owed D, regardless of prior shot or partial computation. No rounding loss or duplicate winner share. Seat order is only a dust rule, never a scoring tiebreaker.

| Example (entry 0.1 devnet SOL) | Gross | Refunds | Prize distributions |
|---|---:|---:|---|
| 3 players, 1 winner | 0.3 SOL | 0 | 0.3 SOL |
| 10 players, 1 winner | 1 SOL | 0 | 1 SOL |
| 10 players, 2 tied winners | 1 SOL | 0 | 0.5 SOL each |
| 5 funded, 1 no-shot, 3 tied winners | 0.5 SOL | 0.1 SOL | 133,333,334 + 133,333,333 + 133,333,333 lamports |
| 3 funded, 2 valid | 0.3 SOL | 0.3 SOL | None; cancelled |
| 4 players all tie | 0.4 SOL | 0 | 0.1 SOL each |
| 10 funded, oracle invalid | 1 SOL | 1 SOL | None; cancelled |

Gross payout includes winner's original entry. For the ten-player single-winner example the winner's net balance change is +0.9 devnet SOL before transaction/storage costs. Do not describe the gross payout as profit or market-generated return.

### 3.5 Accounting invariants and reconciliation

- Tracked gross equals N × D, not raw vault balance. Unsolicited SOL does not increase prize pool or create an entry.
- Once terminal: sum(entitlements) = gross; claimed_total + outstanding_liabilities = gross. No claim before terminal state. Winner bitmap is a subset of valid bitmap.
- Vault balance must cover remaining tracked obligations plus required storage reserve. Before terminalization, obligations equal all tracked deposits. If reserve requirements change, sponsor tops up independently.
- No operator withdrawal, liability sweep, cross-round funding, forfeiture or expiry. Close vault only after all positive entitlements are paid; return rent and any documented unsolicited surplus to original vault rent payer, never while liabilities remain. Preserve terminal records to prevent replay.
- Transaction fees, priority fees, provider charges and storage deposits are external operating costs [S2]. Budget them using actual RPC estimates and independent operator balances; no fee deducted from prize pool.
- Reconciler checks actual account balances, entry records, terminal entitlements, claim flags and finalized signatures. On mismatch, alert and pause new rounds, preserve existing claims/refunds. Never repair balances by editing database rows.

## 4. Round lifecycle and cross-layer sequence

| State | Transition and requirement |
|---|---|
| OPEN | Accept entries for 60 seconds or until 20 seats; if fewer than 3 at deadline cancel. |
| PREPARING | Seal funded roster; request one VRF result; initialize private shot records; preparation timeout 90 seconds. |
| SCHEDULED | Freeze selected pair and schedule t0 at least 15 seconds ahead; validate PER readiness before t0. |
| ACTIVE | From t0 inclusive to t12 exclusive; record exact opening snapshot and allow acknowledged private shot updates. |
| LOCKED | From t12 inclusive to t18 exclusive; reject any edits; keep targets confidential. |
| SETTLING | From t18 to t18+120s exclusive; validate evidence, return all private records, compute result; no early reveal. |
| FINALIZED | Immutable outcome and entitlements; claims allowed. |
| CANCELLED | Full entry refunds; permissionless after applicable timeout. Terminal and irreversible. |

All times are proposed engineering defaults from master PRD. Use authoritative program/rollup clocks and a shared scheduled timestamp, not browser time. At exact settlement deadline cancellation takes precedence. Cancellation must not depend on PER or oracle availability. A settled round cannot later cancel. Keep claims separate from active-round scheduling so an offline winner cannot indefinitely stop the arena. For v1 only one market round active at a time; independent historical vaults may retain liabilities.

```mermaid
sequenceDiagram
  participant W as Player wallets
  participant B as Solana Orbshot
  participant K as Coordinator
  participant M as MagicBlock PER/VRF
  participant O as Pyth evidence
  W->>B: Signed join (native devnet SOL)
  K->>B: Seal roster / request VRF
  B->>M: Verified randomness and private setup
  M-->>B: Pair result / readiness
  K->>B: Fixed schedule t0/t12/t18
  K->>O: Retrieve signed t0 evidence
  W->>M: Submit or replace up to 2 shots
  Note over M: t12: lock predictions
  Note over B,M: t18: market closes
  M-->>B: Canonical private records returned after t18
  K->>O: Retrieve signed t18 evidence
  O-->>K: Signed exact-time payload
  K->>B: Submit proofs and finalize
  B-->>W: Immutable result and entitlements
  K->>B: Sponsored claim_for (or direct player claim)
  B-->>W: Native SOL payout to fixed wallet
```

At any preterminal failure, the base program's applicable timeout path cancels and creates refund rights. A delayed callback or returned prediction cannot revive a cancelled round.

## 5. Market evidence and accuracy

Use authenticated live price feeds through MagicBlock public ER for the orb. Use separate verified signed historical evidence for money settlement. Pyth documents exact-time signed payload requests aligned to the fixed-rate channel [P1]; the proposed channel is 200ms and t0/t18 are integer Unix seconds aligned to that channel. Request both frozen feed IDs and required signed price, exponent, confidence and update-time fields. Verify authorized signer, exact snapshot timestamp, feed identity, positive mantissa, frozen exponent, freshness and confidence within immutable policy. Initial max age 1s, max confidence/price 100 bps; exact constraints and verifier availability are Phase 0 gates. Missing data means retry identical request within deadline, not substitute latest price. If no acceptable proof, cancel. No backend signature is a substitute for oracle authentication.

A versioned pre-calibrated per-asset grid width is frozen before deposits. Use continuous normalized coordinates, not the displayed cell alone. Integer scoring matches the master PRD:

```
U = 1_000_000                  # micro-cells per cell
R = 1_000_000_000              # fractional return in ppb
x = trunc_toward_zero((closeA-openA)*R*U/(openA*stepA_ppb))
y = trunc_toward_zero((closeB-openB)*R*U/(openB*stepB_ppb))
center(cell) = ((cell % 9 - 4)*U, (4 - floor(cell / 9))*U)
error(cell) = abs(center.x-x) + abs(center.y-y)
wallet_score = min(error of that wallet's 1 or 2 distinct cells)
winners = every valid wallet with minimum wallet_score
```

Use checked i128 intermediates, frozen exponent and bounded inputs. No floating-point, clipping, random tie-break or earliest-input advantage. Same cell or equal distance produces ties; one payout share per wallet. No exact hit still yields nearest winner; overflow uses actual coordinate; zero movement is valid. Pair selection uses one validated VRF request bound to round/config and deterministic unbiased selection without replacement. Target four to six volatile assets; certify feeds before enabling. BTC/ETH/SOL reduced-pool fallback only if documented, not a false four-feed claim.

## 6. Onchain interfaces and backend boundaries

| Account | Purpose |
|---|---|
| Config/Registry | Versioned asset IDs, oracle authority, grid scales, defaults and program policy |
| Round PDA | Frozen config, roster, timings, pair, state, accounting, winner/claim status |
| Vault PDA | Program-owned native lamports, isolated per round |
| Entry PDA | Original wallet, fixed seat, deposit, eligibility and claim flag |
| Shot PDA | Wallet-scoped delegated private cell IDs and accepted revision; no SOL custody |
| Snapshot/Result records | Verified price evidence and final per-seat score/entitlements (may be embedded in Round/Entry) |

Core base instructions: `create_round`, `join_round`, `seal_lobby`, VRF request/callback, `schedule_round`, `mark_ready`, `submit_snapshot`, `register_reveal`, `finalize_round`, `cancel_expired_round`, `claim_for`, `close_vault`. Private instructions initialize and authorize shot accounts, accept or replace cells, freeze inputs and return records after close. Exact instruction names and layouts follow the master IDL design; verify canonical PDA seeds, owner, discriminator, round binding, session scope, roster completeness and original account restoration on every relevant path. No generic admin withdrawal instruction.

Backend uses Node.js/TypeScript, Fastify, PostgreSQL, optional Redis fanout, Docker Compose, metrics and tracing. Use separate least-privileged keys for deployment, orchestration and transaction sponsorship; never request user secret keys. Public REST exposes round discovery, signed/unsigned transaction workflows, result, entry and claim state; WebSocket streams phase, public market ticks, roster count and final outcome. Private shot writes go directly to PER using authorized wallet/session; no backend logging, public subscriptions or cached plaintext. Public result contains config hash, pair/VRF proof reference, opening/closing evidence references, canonical shots after permitted reveal, scores, tie rule, gross/refund/payout amounts and signatures. Rebuild indexes from chain; idempotent jobs keyed by round/action/seat; retry reads before resubmission and reconcile finalized state. Expose pending vs finalized claims distinctly.

## 7. Failure modes and security requirements

| Failure or attack | Required handling |
|---|---|
| Too few funded players | Timeout cancellation, original entries refundable |
| Duplicate join or insufficient SOL | Atomic reject; no duplicate seat or partial debit |
| No shot vs missing private record | Verified empty record gets refund; missing record blocks finalization and leads to timeout cancellation |
| Disconnect after accepted shot | Last authoritative revision counts; no reliance on client state |
| After-deadline update / third or duplicate cell | Program rejects; previous valid revision remains |
| Early reveal / account substitution / stale session | Reject, verify permissions and provenance; test logs and unauthorized RPC |
| Oracle stale, wrong timestamp/feed, invalid signature | Reject; retry fixed snapshot or cancel |
| VRF fails / PER unavailable | Timeout and base refunds; never reroll or substitute backend RNG |
| RPC failure / ambiguous send / worker restart | Read canonical state, retry idempotently, do not double pay |
| Partial score computation | No entitlements claimable until atomic terminal finalization |
| Cancel and finalize race | Mutually exclusive terminal transitions, timeout wins at boundary |
| Duplicate claim / malicious recipient | Atomic claim flag and fixed original wallet; no double payment |
| Unsolicited vault SOL / reserve shortfall | Separate surplus/reserve accounting; reconcile and sponsor top-up |
| Operator offline | Direct permissionless cancel/claim via published IDL and RPC |
| Sybil wallets or no-shot griefing | Disclose risk; minimum three valid seats; monitor; do not invent one-human guarantees |

## 8. Release gates and acceptance criteria

1. Three independent devnet wallets fund one isolated vault; actual tracked balance and entry records reconcile to the lamport. A winner receives native devnet SOL at original wallet, verified in Explorer.
2. Golden fixtures for ties, dust, zero shots, insufficient valid seats, zero movement, out-of-grid and unequal axis widths match Rust and TypeScript. All accounting invariants hold under property tests.
3. Real MagicBlock VRF selects a certified pair, no reroll; actual PER permissions prevent other users reading or modifying targets prior to t18. Canonical returned state and clock/deadline behavior are proven on devnet.
4. Actual Pyth signed historical payload and verifier on devnet validate both exact timestamps and required signed fields. Document feed mapping, API entitlement, signer and verifier program IDs. No mocked verifier in release demonstration.
5. Fault injection: unavailable oracle/PER/worker, duplicate messages, partial settlement, wrong recipient and timeout race. All deposited seats receive correct recoverable entitlements; refunds work with API and PER stopped.
6. Measured 3- and 20-wallet runs with transaction size, compute, latency, confirmation, storage and sponsor costs recorded; use staged score processing if a single transaction cannot fit, never staged payouts before terminalization.
7. Devnet-only network/genesis validation, pinned dependency versions, published config/IDL/program IDs, auditable release and monitoring. No mainnet build, real-money deposits, redemption, or production security claims.

Prior reference model QA passed 16 fixed coordinate/settlement vectors and 10,000 randomized accounting tests, as recorded in the master PRD. This does not validate actual blockchain instructions, custody, provider integrations or performance. Phase 0 live proofs are release blockers. Devnet may reset or be unavailable.

## 9. Official engineering references

These official resources support architecture choices; the native SOL custody and cross-layer settlement described here are Orbshot-specific designs, not guarantees supplied by the examples.

- [S1] Solana [account modification rules](https://solana.com/developers/docs/core/accounts/modification-rules) — program ownership and lamport debits.
- [S2] Solana [fees](https://solana.com/developers/docs/core/fees), [rent](https://solana.com/developers/docs/core/rent) — independent cost/reserve accounting.
- [S3] Solana [developer docs](https://solana.com/docs), [RPC](https://solana.com/docs/rpc/http), [faucet](https://faucet.solana.com/), [devnet Explorer](https://explorer.solana.com/?cluster=devnet).
- [M1] MagicBlock [documentation](https://docs.magicblock.gg/) and [sealed-bid auction](https://docs.magicblock.gg/pages/templates/sealed-bid-auction) — confidential execution and settlement pattern; that example uses SPL tokens, unlike Orbshot.
- [M2] MagicBlock [real-time oracle repository](https://github.com/magicblock-labs/real-time-pricing-oracle), [VRF](https://github.com/magicblock-labs/solana-vrf), [session keys](https://github.com/magicblock-labs/session-keys), [integration examples](https://github.com/magicblock-labs/magicblock-examples).
- [P1] Pyth [signed prices at an exact timestamp](https://docs.pyth.network/api-reference/on-chain-updates/signed-price), [Solana verification](https://docs.pyth.network/pro/use-prices-on-blockchain/solana), [payload reference](https://docs.pyth.network/pro/payload-reference).
- [A1] [Anchor framework](https://www.anchor-lang.com/) — accounts, constraints, IDL and tests.

**Final engineering principle:** Market prices determine who wins; funded entry lamports determine how much is owed; only Solana program rules authorize the transfer. MagicBlock enables confidential real-time play, and the backend enables reliable operations without custody.

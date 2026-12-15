# orbshot. | Mainnet Protocol & ORE Integration PRD

**Document:** ORB-ENG-003 · **Version:** 2.0 · **Date:** 15 December 2026  
**Status:** Implementation specification; not approved for mainnet deployment  
**Repository:** https://github.com/anindhabiswas25/orbshot  
**Audience:** Solana protocol, MagicBlock, backend, SDK, security and infrastructure engineers  
**Scope:** Full optimized contract implementation, ORE adapter, money flow, services, migration, validation. No frontend redesign.

## 0. Engineering mandate and source boundary

Implement this PRD against the actual checked-out repository. It supersedes the devnet-only restriction of `ORBshot_PRD.md`, `Orbshot_Money_Flow_and_Architecture_PRD.md` and `Orbshot_Backend_Blockchain_Completion_PRD.md` for the **future mainnet architecture** only. Existing devnet deployment remains operational and separate until all release gates pass. All prior market invariants, security requirements, real-data policy and unresolved verification items remain binding unless explicitly changed here. No unnecessary rebuild of working backend components. Do not introduce a new production token, simulated market activity, artificial ORE issuance, or mock production balances.

The earlier PRDs were available and reviewed; the current GitHub source was not retrievable in this session. No actual ELF size, program version, current commit, deployed binary, or integration compatibility is claimed. There is no Solana/Rust toolchain in this authoring environment. This document specifies **all contract responsibilities and acceptance tests**, rather than pretending to provide a compiled drop-in replacement for unavailable source. Claude Code must implement the entire production program in the repository, not merely add a toy contract or rewrite business logic without provider integrations.

### 0.1 Framework decision: Anchor and Pinocchio

The requested “Panichos” framework is interpreted as **Pinocchio**. Anchor and native Pinocchio are different runtime approaches. Anza's Pinocchio is a low-level Rust library designed for lean Solana programs [S1]. MagicBlock publishes `ephemeral-rollups-pinocchio` and a private-counter Pinocchio example [S2–S3]. Anchor v2 uses a leaner runtime but official docs currently label it alpha; example size reductions do not establish Orbshot's achievable savings [S4].

**Implementation decision:** maintain Anchor-compatible developer workflow, IDL and typed clients; benchmark an optimized stable Anchor implementation against a native Pinocchio implementation of the same complete security/functional surface. Start from the stable Anchor branch for requested Anchor compatibility; prefer native Pinocchio for the production runtime if its complete integration, security and cost gates pass. If not, ship optimized stable Anchor after approval. Do not ship alpha Anchor v2 to mainnet merely for its size; evaluate it experimentally, reconsider only after stable release, SDK compatibility and audit. If the requirement is strictly Anchor macros, select the stable Anchor candidate and document the cost difference. Only one selected core binary ships. Do not maintain two production engines or mix incompatible account types in one binary. Use a common Rust arithmetic/spec test suite and IDL-compatible wire format where practical. Native Pinocchio IDL via explicit schema/Codama or equivalent; do not claim native Pinocchio is Anchor-generated code. Pin dependency versions and lockfiles after compatibility spikes; no guesswork about versions.

## 1. Product contract and non-goals

| Rule | Mainnet design |
|---|---|
| Market arena | 9×9, 81 cells; 4–6 certified assets, random distinct pair |
| Market round | 18s by default: input [t0,t0+12s), locked until t0+18s; may add independently calibrated 24s mode later |
| Participants | 3–20 distinct funded wallets; minimum 3 valid shots for market settlement |
| Entry | Proposed 0.10 SOL reference denomination; configurable immutable round rules, not launch price |
| Market shots | 1 or 2 distinct cells, included in entry; neither extra spending nor ORE changes scoring |
| Mining | Optional explicit opt-in; first two shots eligible plus up to three mining-only selections; max 5 distinct cells |
| Mapping | Exactly 25 uniformly selected distinct Orbshot cells mapped one-to-one to official ORE IDs 0–24; 56 unmapped |
| Official mining | Real authorized mainnet SOL deployment to official ORE; ORE decides winner and reward; no independent treasure VRF for final reward |
| Mining schedule | At most one Orbshot mining-enabled round per official ORE round initially; one position per wallet per official round |
| Market-only | Continues independently at 18s; never delayed by ORE settlement |
| Fees | Zero Orbshot market/mining fee initially; disclose protocol, network and rent costs separately |
| Custody | Separate program-controlled market escrow and mining reserve; never delegate monetary vaults to PER |
| Recovery | Market permissionless cancellation/claims; mining undeployed funds released; deployed capital recovered only via official settlement |

Do not promise fixed ORE issuance, guaranteed profit, fixed official cycle length or minimum SOL recovery. Do not let additional paid picks improve market rank. All real-value release requires independent audit, provider support and applicable launch-market compliance review. No devnet-to-mainnet conversion or redemption. Mainnet and devnet configs, RPCs, signing domains and accounts remain isolated.

## 2. Source-backed ORE integration boundary

Official ORE docs describe a 25-tile board with one winning tile, SOL deployment, split/solo rewards and protocol charges [O1–O2]. The source exposes `Deploy`, `Automate`, `Checkpoint`, `ClaimSOL`, `ClaimORE` and `Reset` [O3–O9]. The inspected Deploy source reads a 25-bit mask, uses slot-based board windows, checks authorization, requires prior checkpoint and skips already-used squares. A new round window may start on first deployment. Source is not proof of the current deployed code. Confirm actual mainnet IDs, mint, executable owner, programdata upgrade authority, configuration and reviewed code hash before building the CPI interface. Never copy program IDs from third-party dashboards.

Official docs describe normal SOL returns of 99% on a winning tile and 89.1% on a losing tile. These are illustrative current rules, **not Orbshot's accounting constants**. Read actual returned amounts; official rounding, admin charges, entropy failures, checkpoint, refining and auto-return semantics can alter outcomes. A winning tile is not necessarily an ORE award to every participant: solo/split, Motherlode and allocation rules remain entirely official. Claimable vs actually received SOL/ORE are different states. Never assume 1 ORE per round or 10% fee forever. Pin supported protocol version and halt new mining admissions when it changes until reviewed. Ordinary public transaction access is not evidence that Orbshot's exact PDA/CPI integration works.

## 3. Architecture and deployment topology

```mermaid
flowchart TD
 W[Wallet + typed SDK] -->|join + optional allowance| C[Orbshot Core / Solana L1]
 W -->|scoped signer, private updates| P[MagicBlock PER]
 P -->|canonical sealed data after t18| C
 V[MagicBlock VRF] --> C
 PY[Pyth signed exact-time prices] --> C
 C --> M[Market vault and entitlements]
 C --> A[Mining adapter module]
 A -->|validated CPI with round + miner identity| O[Official ORE program]
 O -->|checkpoint and claim| A
 A --> R[Mining return / original wallet]
 C --> I[Indexer + reconciler]
 O --> I
 I --> DB[(PostgreSQL + durable proofs)]
 DB --> API[REST / WebSocket]
 CO[Market coordinator] --> C
 OC[ORE coordinator] --> A
```

One Orbshot executable by default, with logical modules and separate PDAs. Reuse deployed Solana System/Token programs, MagicBlock delegation/permission/VRF and Pyth verifier; do not redeploy them. If measured trade-offs warrant a separate ORE adapter executable, compare **total** programdata, account reserve, transaction and audit costs against single binary. Split only for independently audited upgrade isolation or genuine aggregate savings, not cosmetic modularity. Avoid separate executable for each vault, scoring, VRF or fee operation. Feature flags can exclude mining from a market-only build; build both candidates with real features before claiming cost savings. Do not deploy separate unused feature programs to mainnet.

Trust: base Solana decides funds, state and entitlement; PER provides confidential execution under TEE/permissions, not ZK; signed Pyth evidence decides price; official ORE decides mining outcome. Backend cannot withdraw, redirect, invent a mapping/outcome, fabricate proof or reset a random draw. Upgrade governance is an explicit risk. Database never authoritative for money.

## 4. End-to-end timing and synchronization

### 4.1 Two clocks, one linked round

Example planning window: official 300 slots + 60 slots intermission has been independently reported [O10], but use live Config/Board/Clock and actual slot progress, never a hard-coded 64/77 second timer. Wall clock conversion varies. ORE may be waiting for first deployment: v1 admits mining only once an active official round is observed with confirmed start/end slots. Do not start the global ORE round merely to run our lobby. Market scheduling remains independent.

```mermaid
sequenceDiagram
 participant W as Wallet
 participant C as Orbshot L1
 participant P as PER
 participant V as VRF
 participant O as Official ORE
 W->>C: Join market + opt-in mining allowance
 C->>P: Ready scoped private account
 Note over C,O: Pin ORE round ID and sufficient deadline margin
 Note over W,P: t0 to t12: market and optional mining picks
 W->>P: Session signed revisions
 Note over P: t12: irrevocably lock accepted selections
 Note over P,C: t18: market closes; reveal permitted
 P->>C: Commit canonical final picks
 C->>V: One bound mapping request (or prior confidential committed draw)
 V->>C: Authenticated mapping entropy
 C->>O: Deploy authorized mapped positions before safe cutoff
 C->>C: Verify Pyth and finalize market independently
 O->>O: Official round closes and resets
 C->>O: Checkpoint / claim actual SOL and ORE
 C->>W: Release unused funds and verified recovered assets
```

**Privacy correction:** public ORE transactions and mapping can reveal selected cells. Never expose mapping plus per-player deployed masks, or commit public shot data, before t18. Simplest v1: request mapping VRF after t18 and finalized canonical reveal, then submit ORE deployments. No request/reveal/retry path that permits changing selections afterward. Earlier confidential mapping may be considered only with demonstrated end-to-end secrecy. This intentionally leaves less ORE time than a t12 deployment; safety outweighs speed. No backend-chosen map, public mapping before lock, or user cancellation based on the map.

Admission gate: `ore_remaining_slots > ceil((lobby_remaining + 18s + reveal_p99 + vrf_p99 + deploy_p99 + retry_budget + safety)/conservative_slot_seconds)` with units tested and conservative conversion estimated from live slots. Include full PER return, account setup, transaction scheduling and peak 20-user contention. At runtime check actual official slot and ID onchain; do not rely on seconds estimate. Set explicit `deploy_cutoff_slot < ore_end_slot` and reserve margin. If insufficient time, market-only. Initial trial can reserve e.g. 45 seconds of wall-clock budget **after lobby ready**, subject to benchmark; never promise that 45 seconds is sufficient. If no reliable window fits, skip mining for that official round. Record reason and do not charge. Only one mining-enabled market round per official ORE round, canonical registry prevents race. Market can continue while older mining positions settle. No binding to next ORE round without new authorization. 24s mode only after calibration and measured user need; do not lengthen market to match the entire official ORE window.

## 5. Financial flow and accounting

### 5.1 Pre-authorized capital, not a block purchase

Define `D` market entry (example 100,000,000 lamports), `A` separately reserved player mining capital, `p` fixed per mapped cell (example 10,000,000 lamports), and `Fmax` separately disclosed maximum fee/rent budget. At most five slots, `A <= 5p`; cap selected eligible player-funded slots by A. No automatic rollover of unused reserve to future rounds. Player can opt out; first two market picks remain free of incremental market charges, but not free official mining. Genuine free mining requires separately funded sponsor account with explicit cap; **default v1 player-funded opt-in**, no sponsor dependency. If sponsor mode enabled later, immutable per-slot funding source and return ownership (sponsor recovers SOL, user gets earned ORE if policy says so); do not pool sponsor capital with user reserves or use market escrow. Never advertise sponsor mining before funds reserved. Network fees and rent are not part of prize pool or refundable mining principal.

Market and mining amounts may be deposited in a single wallet approval transaction, but different vault PDAs and ledger liabilities. Session signer only modifies picks/revision; cannot fund, claim, change cap or beneficiary. All user-funded charges must be authorized in advance. ORE deployments only after accepted picks and mapping, no per-tap payment. No wallet popup during 12s selection. Do not pre-charge unmapped tiles, duplicate tiles or failed deployments.

### 5.2 Worked examples (SOL, before fees)

Player authorizes D=.10 and A=.05, selects five cells, three map to official tiles. Actual accepted deployment X=.03. Release .02 immediately once deployment set is irrevocably terminal (can claim later). Official round pending .03. Market pool remains intact.

| Official result | X | Unused | Illustrative actual recovery R | Total mining returned | Mining loss | ORE |
|---|---:|---:|---:|---:|---:|---|
| No mapped cells | 0 | .05 | 0 | .05 | 0 | 0 |
| 3 losing tiles | .03 | .02 | .02673 | .04673 | .00327 | 0 |
| 1 winning, 2 losing | .03 | .02 | .02772 | .04772 | .00228 | Official actual allocation |
| 2 deployments confirmed; third rejected | .02 | .03 | actual claim | .03+R | .02−R | actual allocation |
| All deployments fail or cutoff missed | 0 | .05 | 0 | .05 | 0 | 0 |
| Confirmed but provider delayed | .03 | .02 | pending | .02 currently | pending | pending |

No ORE earned does not imply no SOL returned. If official mining has already taken place, Orbshot cannot promise the full principal back or reverse it. Market loss/refund and ORE outcome are independent, including after official deployment. If market fails before authentic picks become available, cancel undeployed mining. If market later cancels due to oracle failure, settled mining remains valid. If lobby never starts, refund both. No mandatory fee retained by Orbshot on losing tile; protocol's actual charge is not platform revenue.

### 5.3 Ledger equations and finality

Use checked integers (lamports, actual ORE mint base units, u128 intermediates). Track each player+round position: `A = unused_released + unused_claimable + confirmed_deployed + still_reserved`; confirmed_deployed may never be counted again as refundable reserve. On mining terminal `A = U + X`, `mining_sol_entitlement = U + actual_recovered_SOL` (fees separate); `ORE_entitlement = actual_attributable_net_ORE_received`. `paid + outstanding = entitlements` per asset. Recovery can exceed principal under future rules; do not subtract unchecked or force loss nonnegative. Mark deployed only on confirmed canonical position increase attributable to the authorized instruction; record actual mask (ORE may skip), not requested mask. For CPI route, atomic checked before/after state and reserve movement. For user-direct route, reconcile finalized actual position and transfers without claiming custody. No double liability for auto-return directly to recipient. Do not use balance deltas alone without instruction ownership/provenance; unsolicited donations excluded. Retry unknown confirmation only after canonical read, transaction/blockhash status and round state. No blind duplicate send. Reserve of program accounts separate from user principal; rent recovery goes to original rent payer. Market equation unchanged: N×D = no-shot refunds + winner pool; split rank-one ties in seat order; cancellation returns D each. Track network fees, priority fees, account rent, ORE automation/refining fees separately, exact fee payer. 

## 6. Complete contract implementation specification

### 6.1 Module tree (proposed paths, adapt to actual repo)

```
programs/orbshot/src/
  lib.rs                 # one entrypoint and dispatch; Anchor or Pinocchio candidate
  state/{config,round,entry,shot,mining_epoch,mining_position}.rs
  ix/{config,lobby,session,private_shots,vrf,oracle,market_settlement,claims}.rs
  ix/{mining_admission,mapping,ore_deploy,ore_recover,mining_claims,close}.rs
  adapters/{magicblock,pyth,ore,system,token}.rs
  math/{market,mapping,ledger}.rs
  checks.rs              # shared account owner, seeds, auth, phase and CPI validation
  error.rs               # stable compact numeric codes
  events.rs              # minimal versioned canonical events
crates/orbshot-spec/      # host test vectors, no provider SDK dependency
packages/sdk/            # typed clients, ABI/IDL + direct recovery
services/worker/         # current market coordinator and new ORE jobs
services/api/            # current REST/WS and mining read models
```

### 6.2 State layout and PDA design

Use explicit discriminator/version, fixed length fields, checked length/owner before decoding. Store bumps or derive canonical bump at creation and verify canonical seeds. Use safe POD with checked alignment or explicit LE serialization; no unsafe cast of attacker-controlled accounts. `u8` cells (0–80), sentinel 255, `u32` roster bitmap (20 seats), `u32` ORE mask (low 25 bits only), `u64` amounts/slots, i64 timestamp, immutable rule hash. Prefer storing exactly five cell IDs instead of 81-entry arrays. Use round-level scores/winner bitmap and recompute fixed seat share; no duplicated payout arrays if unnecessary. Account sizes are **targets** below excluding framework discriminator/padding unless stated; generate measured manifest from actual layout and rent quote, not unsafe truncation.

| Account / seeds (prefix + identifiers) | Required fields / role | Target payload |
|---|---|---:|
| Config `[config,version]` | authority/governance, registry hash, external program IDs/version policy, fee/rule limits, pause flags; immutable version for funded rounds | 256–768 B |
| Round `[round,id]` | version, rule binding, pair/feed IDs, steps, start/lock/close/deadline, phase, roster/reveal/valid/winner/claim bits, counts, evidence references, pool/claimed, rent payer | 320–768 B |
| MarketVault `[mv,round]` | native SOL reserve and canonical identity; no arbitrary withdrawal | 0–48 B data |
| Entry `[entry,round,wallet]` | wallet, seat, deposit, rent payer, claim status or derivation from round bitmap, eligibility | 80–144 B |
| PrivateShot `[shot,round,wallet]` | session binding, revision, 2 market+3 mining cell IDs, counts, immutable freeze state, round/wallet linkage | 96–192 B |
| PrivateRoundHeader `[ph,round]` | t0/t12/t18, rule hash, version/validator binding | 64–160 B |
| MiningEpoch `[me,official_round_id]` | one linked market round, official program/config identity, slot cutoff, VRF request binding, 25-byte map, status/counters | 160–320 B |
| MiningPosition `[mp,round,wallet]` | canonical beneficiary, official miner binding, funding source, reserve/deployed/recovered/paid amounts, masks, ORE units, fee budget, state, rent payer | 200–384 B |
| MiningVault `[minv,round]` | isolated native reserve, per-position liabilities checked | 0–48 B data |
| ORE authority `[oa,wallet]` | reusable PDA authority only if official program accepts; isolate identity and no arbitrary transfer | measure |
| ORE ATA / miner / automation | official canonical accounts; reuse where supported; actual sizes/fees measured from pinned source | external |

Vault may be program-owned zero-data PDA with secure owner/seed checks and controlled debit, or system-owned zero-data PDA with narrowly scoped signed system CPI; validate exact strategy and rent behavior. Never let a delegated account hold funds. Keep separate rent reserve and liabilities. Account closure must preserve anti-replay via monotonic round IDs and terminal record or tombstone. Do not close position/authority if claims, auto-return balances or pending official checkpoint remain. Shared reusable per-wallet miner is preferred over one new miner per game if official accounting supports safe reuse; no mixing outstanding official positions without attributable evidence. 

### 6.3 Instruction interface (all must be implemented and tested)

| Instruction / domain | Authorized input and transition | Essential guard |
|---|---|---|
| `init_config`, `publish_config`, `pause_admission` / L1 | governance creates immutable policy; pause new entries | cannot change funded rules, stop claims, seize balance |
| `create_round`, `join_round`, `seal_lobby` / L1 | create, atomic entry transfer, canonical seat | config/round/owner, exact D, no duplicate, 3–20 |
| `request_pair`, `pair_callback`, `schedule_round`, `mark_ready` / L1 | authenticated VRF pair, freeze time and readiness | one request; callback origin/nonce; no reroll; readiness proven |
| `init_private`, `delegate_private`, `set_session`, `revoke_session` | owner auth; correct PER permission/validator and session | round and wallet scope, action/expiry, no vault delegation |
| `replace_shots` / PER | full list of 1–2 market + 0–3 mining cells; monotonic revision | t0<=clock<t12; distinct 0–80; mining opt-in/cap; no public invocation |
| `freeze_shots`, `commit_return`, `register_reveal` | canonical freeze; publish only at/after t18 | no early disclosure; ownership restoration; exact seat and full record |
| `submit_open`, `submit_close` / L1 | verify provider payload for exact t0/t18 | feed IDs, exponent, signer/quorum per pinned provider, time/quality, no substitution |
| `finalize_market`, `cancel_market_expired` | compute deterministic winner set or full refunds | all mandatory records, min valid, terminal CAS, deadline priority |
| `claim_market_for`, `close_market` | pay fixed original wallet; reserve close | terminal/claimed flag/amount; no expiry; rent only after all liabilities |
| `bind_mining_epoch` / L1 | bind live official round + slots + one Orbshot round | active start, unique canonical ID, margin and frozen config |
| `reserve_mining`, `disable_mining_before_lock` | owner funds A; opt-out releases if permitted before lock | fixed p, max 5, fee budget, same round; no change after lock |
| `request_mapping`, `mapping_callback` | one authenticated draw after canonical lock and t18; store 25 mappings | domain/round/ORE ID/nonce; exact VRF owner; no rerolls |
| `deploy_position` | derive mask from sealed record and map, spend at most A, official CPI | pinned accounts/owners/config/slot, position, actual mask/amount; idempotent |
| `finalize_deployments`, `expire_undeployed` | mark missing/skipped tiles terminal, make unused reserve claimable | no transfer in flight; cutoff and canonical position checks |
| `checkpoint_position`, `recover_sol`, `recover_ore` | official checkpoint/claims; record actual attributable deltas | exact official round/miner, authority, actual recipient/mint, replay protection |
| `claim_unused_for`, `claim_mining_sol_for`, `claim_ore_for` | pay beneficiary fixed at join | no duplicated direct auto-return, actual recovered balances, atomically mark paid |
| `close_mining_position`, `close_mining_epoch` | release rent only; archive/tombstone | all reserves and recovered liabilities resolved; no pending protocol claims |

User opt-out before lock must not permit selectively canceling after randomness. If reserve joined alongside market entry, atomic join ensures allowance state exists before gameplay. Use separate instruction if user chooses later only before start. If ORE route fails certification, mining stays disabled, market functions fully. Do not implement callable placeholders that return success. All mutations validate accounts independently; no blind `remaining_accounts`, arbitrary CPI target, unrestricted admin withdraw, arbitrary external program, `unwrap` or panics on user data. Explicit stable error codes (WrongOwner, WrongPda, WrongSigner, InvalidPhase, Deadline, Replay, InvalidProof, InvalidMask, InsufficientReserve, VersionMismatch, PendingExternal, AlreadyClaimed).

### 6.4 Market scoring parity

Preserve existing reference scoring: U=1e6 microcells; R=1e9 ppb. x=trunc0((closeA−openA)×R×U/(openA×stepA_ppb)), analogous y. Cell center x=(cell%9−4)×U; y=(4−floor(cell/9))×U. Score=min Manhattan distance of 1–2 market shots to continuous x,y, no clipping. Checked i128 math and frozen exponent. Every equal best score ties; deterministic remainder by seat. Explicit no-shot record refunded, missing canonical record cancels at deadline. No extra mining cell scored. Use existing Pyth verified message contract instead of heavy homegrown cryptography; pin exact verifier interface and preserve exact-time policy [P1].

### 6.5 Mapping algorithm and wire interface

Freeze domain `orbshot:ore-map:v1` + program ID + cluster genesis binding + Orbshot round ID + official round ID + rules hash + VRF output. Use cryptographic hash expansion with counter and unbiased rejection sampling of integers; partial Fisher–Yates over `[0..80]`: for i=0..24 choose j uniformly in [i,80], swap; map official tile i to array[i]. Use u32 rejection bound `limit=floor(2^32/range)*range` computed as u64; reject x>=limit; bounded iterations fail closed, never draw a new seed. Store 25-byte array and canonical hash, no 81-element persisted table. Derive mask by scanning 25 tiles against at most five unique picks. Bit i = 1 iff mapped cell selected. No modulo bias, no duplicate mapping or official tile, no mapping manipulation. Publish proof and test cross-language golden vectors. Mapping alone does not create mining position. ORE randomness remains separate.

### 6.6 ORE authorization spike (release blocker)

Preferred: a scoped per-wallet Orbshot PDA signs official CPIs via `invoke_signed`, controlling a canonical official miner, with only the frozen mining position authorizing deployment. Test actual ORE program's signer/authority and account creation rules (including system-owned funding source), discretionary automation behavior, exact CPI account order, `Deploy` mask and amount, first-round entropy accounts, duplicate skip semantics, direct/auto-return SOL destination, checkpoint payer, `ClaimORE` mint and token destination. Confirm program-controlled authority is accepted for both claims and any needed automation; do not assume PDA works because `is_signer` exists. If CPI cannot be proven, fallback to user-owned official miner and ORE's authorized automation **only** if bounded executor rights, exact amount/mask and per-round spend cap can be enforced; do not let backend use an unrestricted automation balance. In fallback, use actual direct wallet recovery, no extra Orbshot custody or duplicate claims. If neither route satisfies enforceable spending/ownership and recovery, disable mining; no unsafe third-party hot wallet or pooled omnibus authority. Publish compatibility report and ask ORE maintainers about supported contract version and CPI. No automatic continuous mining on behalf of player.

### 6.7 State machine and critical transitions

Market: `LOBBY -> SEALED -> READY -> LIVE -> LOCKED -> REVEAL -> FINALIZED | CANCELLED -> CLOSED`. Mining epoch: `BOUND -> LOCKED -> MAPPED -> DEPLOYING -> DEPLOY_CLOSED -> SETTLEMENT_PENDING -> RESOLVED -> CLOSED`, with `CANCELLED_UNDEPLOYED` possible before any irreversible deployment. Per-position: `RESERVED -> NO_MATCH / PARTIAL / DEPLOYED / EXPIRED -> CHECKPOINT_PENDING -> CLAIM_PENDING -> RECOVERED -> PAID`. Separate unused claim flag available after deployment closure even while official claim pending. Don't mark externally deployed position cancelled/refunded. Concurrent claims/checkpoint retries serialize through writable position and canonical expected state. Return destination immutable. ORE account may be mutated by third parties under official rules: monitor actual state and stop reuse until reconciled. Official round expiry/forfeiture is an external risk; redundant checkpoint service must finish well before actual expiry, not promise absolute recovery beyond ORE rules. Direct recovery instructions work without Orbshot API; preserve audited program and official account access. Governance can pause new admission on external upgrade, but cannot erase liabilities; document reviewed recovery paths.

## 7. Deployment size and compute optimization program

### 7.1 Baseline before changing source

Create `artifacts/mainnet-baseline.json`: git SHA, toolchain versions, dependency graph, feature flags, every deployed `.so` byte count and SHA256, allocated ProgramData bytes, actual deployment/upgrade authority, actual account data lengths, rent-exempt quotes, fee estimates, instruction CU p50/p95/max, serialized transaction bytes, account count, cold/warm setup, p95 PER acknowledgment, and complete round lifecycle durations. Record both market-only and full mining-enabled feature sets. Never compare a stub against a fully functional old program. Preserve existing deployed devnet IDs during experiments. Build experimental candidates under fresh local/devnet IDs. Reproduce previous tests before migration.

Suggested Linux commands (adjust workspace and pinned toolchain; these do not deploy):

```bash
set -euo pipefail
mkdir -p artifacts
 git rev-parse HEAD | tee artifacts/git-sha.txt
rustc --version; cargo --version; solana --version; anchor --version
cargo tree --edges normal -p orbshot > artifacts/cargo-tree.txt
# Use the pinned stable Anchor workflow for Anchor builds; use cargo build-sbf for native.
anchor build
# For a separate Pinocchio candidate workspace: cargo build-sbf --manifest-path <manifest>
find target/deploy -name '*.so' -type f -exec wc -c {} \; | tee artifacts/elf-sizes.txt
find target/deploy -name '*.so' -type f -exec sha256sum {} \; > artifacts/elf-sha256.txt
# Read-only mainnet rent query; no funds or signing needed.
for elf in target/deploy/*.so; do
  bytes=$(wc -c < "$elf")
  printf '%s: %s bytes\n' "$elf" "$bytes"
  solana --url https://api.mainnet-beta.solana.com rent "$bytes"
  solana --url https://api.mainnet-beta.solana.com rent "$((bytes+45))"
done
```

The +45 example models ProgramData metadata for the upgradeable loader; verify loader type, allocation and metadata against current tooling. Quote program account, buffer peak requirement, ProgramData max allocated size/headroom and fees separately. Do not simply use ELF bytes as the wallet's total requirement. Do not upload secrets or keypair files. Pin reproducible build toolchain and compare deployed bytes independently before signing release.

### 7.2 Optimization order and code rules

1. Remove dead instructions, redundant account types, unused features and obsolete test/admin code from release builds; tests stay in host/devnet packages. Keep every validation and recovery path. Use `cargo tree -e features` and ELF symbol analysis to identify transitive bloat. No unverified fork merely to save bytes.
2. Prefer one lean release program. Use native Pinocchio CPI/account types when that candidate is selected. For Anchor use stable supported feature set, no blanket dependencies. For both, avoid pulling full ORE/Pyth SDK into SBF if a reviewed exact wire decoder and CPI binding are sufficient. Keep external program verification and instruction integrity; compare reduced interfaces byte-for-byte against pinned official SDK fixtures. Never remove signature verification, signer/quorum checks or account-owner checks.
3. Use common validation helpers, compact errors, fixed layout and bounded arrays, no heap allocations in hot paths where practical, no `format!`/verbose production strings or duplicated generic instantiations. Minimal events with version/action/round/seat/amount; archive detailed evidence offchain with immutable references. Measure log removal's effect; do not delete financially necessary events.
4. Benchmark `[profile.release]` combinations `opt-level="z"` and `"s"` (also 3 for CU comparison), `lto="fat"` or thin as supported, `codegen-units=1`, `panic="abort"` and supported stripping options. Keep overflow checks enabled; use explicit checked arithmetic regardless. Some SBF toolchains override flags; confirm actual compile options. Never blindly strip loader-required ELF sections or deploy a host binary. Run tests for each candidate; choose Pareto-optimal size vs CU.
5. Store per-round rule version instead of copying static config, but preserve immutability and availability. Reuse official miner/ATA where safe; use lazy creation only before deadline. Close transient accounts when liabilities resolved. Use 20-bit roster/claim maps, 25-bit ORE mask, five `u8` cells. Avoid 81-cell account arrays, per-cell PDAs, per-tap base transactions, repeated realloc and rent leaks. Never combine unrelated vaults for rent savings.
6. Batch read-only evidence verification, use bounded staging if 20 reveals exceed transaction limits, no partial payout until terminal. Benchmark versioned transactions/address lookup tables only for stable account sets; address lookup tables do not reduce ELF size. Measure actual onchain fees with simulation and finalized receipts. Minimize writable shared state and avoid global config write locks. Payout per wallet rather than one giant payout transaction; support sponsored batching when safe.
7. Optimize backend/API costs: retain existing worker, indexer, market gateway and API; add ORE job types rather than six duplicate services. Use shared public streams, bounded RPC subscriptions, cached read models with slot freshness, retry jitter and batched account reads, separate health budgets. No polling storm, hot wallet custody or weak commitment for money.

### 7.3 Cost budget in SOL

Official Solana deployment docs currently give an October 2026 example with 5,080 lamports per byte [S5]. Use **live mainnet rent RPC** as authority. Illustrative marginal ProgramData payload deposits only (1 KiB=1024 bytes; excludes metadata, reserve overhead, program account, upload buffer, fees and headroom):

| Compiled executable payload | Approx SOL at example rate |
|---:|---:|
| 100 KiB | 0.5202 |
| 200 KiB | 1.0404 |
| 300 KiB | 1.5606 |
| 500 KiB | 2.6010 |
| 750 KiB | 3.9014 |
| 1 MiB | 5.3268 |
| 2 MiB | 10.6535 |

At that rate, reducing a 1 MiB payload to 300 KiB reduces the illustrative storage allocation by ~3.766 SOL (~70.7%). This is a scenario, **not our measured program**. Rent-exempt allocation is locked capital, distinct from transaction fee expenditure; recovery depends on supported account closure and governance. Never close executable with unresolved funds. Upgrade buffer creates temporary peak capital needs. Keep deliberate upgrade headroom; unnecessary headroom ties up SOL. Mainnet budget also includes account rent for every active round/entry/PER account/official miner/ATA, transaction/priority fees, MagicBlock and Pyth access, RPC, operations, independent audits and any chosen sponsorship. Player principal and mining reserve are not deployment budget.

Release target: at least 50% reduction in aggregate new executable bytes vs equivalently functional baseline if feasible; aspirational <=300 KiB total executable, not a mandatory arbitrary limit. Produce actual baseline→candidate diff and budget. No reduction claim until measurement. Require no regression in financial/security tests, no increased p95 shot latency, no deadline failures introduced. If target is missed, document top dependencies and next actions, then approve based on measured total cost and security, not size alone. Record three alternatives (optimized stable Anchor, native Pinocchio, experimental Anchor v2 if available) and why selected. Do not automatically migrate onchain account layouts just to trim sizes.

## 8. Backend, SDK and API implementation

Retain existing market gateway (real financial stream, quality and verified baseline), round coordinator, oracle evidence worker, indexer, PostgreSQL and reconciler. Add ORE module to existing worker with independently restartable concurrency pools, deadline priorities and credentials; no new custodian. Read-only ORE watchers consume confirmed/finalized program accounts and upgrade signals; do not infer official round from web countdown. Scheduled tasks are driven by canonical state, not in-memory timer alone.

| Job | Idempotency key / required behavior |
|---|---|
| `ore.watch` | official program + slot; monotonic state, rollback reconciliation |
| `ore.admit` | official round ID; exclusive binding to eligible market round |
| `ore.mapping` | market round + VRF request ID; reconcile canonical request before retry |
| `ore.deploy` | official round + wallet + position ID; check actual deployed mask and cutoff |
| `ore.close_deployments` | position; release unused once actual state known |
| `ore.checkpoint` | official miner + official round; prioritize expiry margin, permissionless recovery |
| `ore.claim_sol`, `ore.claim_ore` | position + asset + canonical state; reconcile actual transfer and auto-return |
| `ore.reconcile` | position + finalized slot; check all ledgers, alert and pause on mismatch |

Use DB uniqueness, leases with fencing, transactional outbox, at-least-once delivery with onchain idempotence. No exactly-once promise from queues. Store official board snapshots, program/config hash, VRF request/signature, sealed shot references, mapping hash, deployment signatures, requested and actual masks, actual amount, checkpoint and claim proofs, finalized SOL/ORE amounts and fee/rent records. Never store plaintext private picks in public DB/log before t18. Chain index rebuild must reproduce all liabilities. Use separate read RPC, private PER RPC and transaction sender, provider fallback with genesis validation. Alert on official program upgrade, remaining slot margin, stuck confirmations, checkpoint backlog, unexpected auto-return, imbalance, oracle staleness, PER failure, keeper budget and authority changes. Admission pause affects new positions only.

### 8.1 Public API and typed SDK

Proposed additive routes, adapt existing versioning: `GET /v1/ore/status` (active ID, observed slot, start/end, estimated time and quality, supported config); `GET /v1/rounds/:id/mining` (eligible/disabled reason, max allowance, mapping/proofs only after t18); `POST /v1/rounds/:id/transactions/join` (unsigned wallet tx, immutable amounts and fee quote); `GET /v1/wallets/:wallet/mining-positions`; `POST /v1/mining/:position/transactions/claim-unused`, `/claim-sol`, `/claim-ore`, `/recover`. No arbitrary recipient input. Return unsigned transactions for owner authorization when necessary or permissionless sponsored claim instructions. SDK direct RPC fallback must build same canonical instructions without API. Provide generated IDL/ABI, program IDs by cluster, layout/seed helper, decimal-string amount handling, mask verification and reference mapping verifier. Mainnet writes disabled by default; enforce explicit network config and genesis check. No keys sent to API.

WebSocket events: `ore.round.observed`, `ore.admission.changed`, `mining.locked`, `mining.mapping.revealed` (after t18), `mining.deployment.confirmed`, `mining.unused.claimable`, `mining.checkpointed`, `mining.recovery.confirmed`, `mining.claim.finalized`, `mining.expired_undeployed`, `mining.error`. Include version, event ID, round/position, slot, commitment, monotonic sequence, source timestamp; authenticated owner channel for private state, no opponent targets prior to close. Distinguish local optimistic, PER accepted, L1 confirmed and finalized. Reconnect with cursor and full canonical snapshot if gap. Market winner may be displayed separately while mining pending. Mining position view must show reserved, actually deployed, released, recovered, fees and reward, not “lost” before checkpoint. Provide two independent clocks; no UX promise of immediate official ORE result.

## 9. Security and adversarial matrix

| Risk | Required mitigation / test |
|---|---|
| Forged account / CPI / signer | owner, executable, address, discriminator, length, seed, bump, authority, mint and relation validation on every instruction; wrong-account tests |
| Escrow theft | immutable original wallet, no generic withdrawal, segregated lamports/reserves, checked transfers; unauthorized and substituted vault tests |
| Mapping manipulation | one request, immutable domain, unbiased sample, no pre-lock disclosure, fail closed; adversarial callback/reroll/replay tests |
| Privacy leak via ORE mask | deploy after t18, no pre-close public commits, inspect RPC/history/logs/WS and unauthorized PER clients |
| Late shot or cross-round session | authoritative PER clock, expiry/action/round scope and revision; boundary and revoked signer tests |
| Oracle attack | exact signed evidence, timestamp/feed/quorum checks, exponent bounds, no substituted latest or backend signature |
| Double deployment/refund | actual mask, canonical onchain state, atomic transitions, no ambiguous send replay; simulate duplicates and partial ORE skips |
| External ORE upgrade | pinned version/config monitoring; pause new admission; audit recovery, preserve liabilities; upstream governance documented |
| Checkpoint expiry | redundant high-priority workers, independent user/keeper recovery, alerts early; test delayed worker and expiry semantics |
| ORE claims/auto-return | prove actual recipient and asset deltas; no double credit, no pooled unallocated rewards; test third-party checkpoints and direct returns |
| Rent/fees insolvency | separate capped fee/rent budget, canonical rent payer, no borrowing prize money, verify lamport conservation |
| Timeout vs settlement race | immutable terminal CAS and deadline precedence; external deployed capital cannot use market cancellation |
| Upgrade/admin abuse | multisig and timelocked policy where supported; freeze admissions/drain funded rounds before upgrade; publish review/hash; no arbitrary sweep |
| Dependency / provider failure | fail closed on admission, preserve market-only path and direct recovery; reproducible lockfiles and audit |

Security release requires independent audit of exact compiled candidates, provider adapter assumptions, all value-handling instructions and migration. Threat model includes network congestion, compromised coordinator, TEE trust, external oracle/ORE governance, Sybil/collusion and replay. No assertion of risk-free returns or absolute recovery from external failure.

## 10. Testing, performance, and release criteria

1. Host tests: preserve original 16 scoring/settlement vectors and randomized conservation; test negative/zero returns, max values, tie dust, out-of-grid, no-shot/missing evidence; randomized mapping distinctness/range and golden vectors, distribution sanity (not a proof of RNG); exact wire format and mask tests; independent market/mining conservation and duplicate claims.
2. Local execution: LiteSVM/Mollusk or compatible harness and actual official localnet program deployment/clone [O11]. Real instruction CPIs, wallet/PDA permissions, exact official fixture accounts and entitlement checks. Test zero through five selections, no mapped tiles, partial accepted mask, winner/no winner, solo/split, auto-return on/off, prior checkpoint, expired window, official round rollover and upstream errors. Test fixtures are not shipped runtime. Verify no secrets in logs.
3. Devnet: current market stays test SOL; if no official ORE public test deployment, run integration locally against pinned ORE source or authorized isolated test environment. Label assets unofficial test assets, no redemption. No faux mainnet result. Execute actual MagicBlock PER/VRF/session and Pyth flows, prove mainnet availability/config compatibility separately. Reproduce minimum 3/maximum 20 participant scenarios and 100 spectators, multiple rounds, real prices, permissionless market refunds with services stopped. Run 30+ repeated rounds across latency conditions; report percentile and failures, not a single demo.
4. Mainnet readiness: independent audit, signed-off budget, provider compatibility, exact ORE code/version, launch-market approval, operations/runbook, governance and dry-run upgrade. Only after explicit authorized launch decision, use tightly capped controlled-value canary; no public value at risk before gates pass. Verify actual live transaction/claim and explorer proofs; do not declare verified from local tests. Canary failure stops mining admission and retains market recovery.

| Gate | Acceptance |
|---|---|
| Contract cost | aggregate size and peak deployment SOL measured; both complete candidate comparisons; target 50% reduction or documented approval |
| Financial correctness | all deterministic and randomized conservation tests pass; actual transfers reconciled per asset, no double claims, market unaffected by mining |
| Privacy | zero unauthorized pre-t18 disclosure in adversarial tests including ORE transaction history |
| Prediction latency | previous target p95 <=500ms; report p50/p95/p99 and actual accepted timestamp under load; no relaxation of deadlines |
| Market streaming | >=5 Hz target, source timestamp freshness measured; no provisional-as-authoritative baseline |
| ORE deployment | all accepted test positions land before configured safe cutoff or unused funds released; measure reveal+VRF+deploy p99, choose admission margin from data |
| ORE checkpoint | no eligible test position missed before upstream expiry; redundant worker outage/recovery exercised |
| Reliability | API/worker outage, RPC failover, index rebuild, lost acknowledgments, external upgrade and partial deployments tested; no unresolved accounting mismatches |
| Binary provenance | reproducible build SHA, program ID, schema/IDL, loader allocation, dependency versions and auditor-reviewed bytecode |

CI rejects changed account layout/discriminator without migration version, secret exposure, size regression >5% without review, failed invariants, unpinned dependencies and test failures. Track CU/transaction/account counts and complete end-to-end cost per accepted market and mining position. Size gates compare like-for-like builds. Mainnet deployment cannot be triggered by ordinary CI.

## 11. Migration and engineering work plan

| ID | Priority | Task / completion evidence |
|---|---|---|
| M00 | P0 | Inspect actual SHA, map previous PRD compliance, capture current `.so` sizes/rent/CU; do not rewrite working services |
| M01 | P0 | Prototype complete external bindings for Pinocchio and stable Anchor; prove MagicBlock PER, VRF, session, Pyth and official ORE local CPI/claim parity |
| M02 | P0 | Port all core instructions/state/validation, preserve ABI and scoring; measured binary, CU and tests vs baseline |
| M03 | P0 | Add mining reserves, mapping, epoch registry and deploy/recovery instructions; actual official protocol localnet evidence |
| M04 | P0 | Timing admission, post-close privacy, independent settlement, failure handling and direct recovery; fault tests |
| M05 | P0 | Worker/indexer/SDK/API additive integration and financial reconciliation; rebuild index from chain |
| M06 | P0 | Full adversarial/benchmark suite, candidate selection, cost report, upgrade and audit readiness |
| M07 | P0 | Governance, audit, provider and launch-market gates; authorize controlled canary only afterward |
| M08 | P1 | Optimize account reuse, batching, runtime throughput; evaluate additional mining-enabled rounds only after attribution proof |
| M09 | P2 | Optional 24s calibrated mode, sponsor-funded included mining, fee policy after separate approval |

Migration strategy: new versioned program on mainnet (no existing mainnet state assumed). Devnet shadow candidate under fresh ID, no funded-account conversion or redelegation midround. Keep old program claims/refunds available until liabilities paid. If an upgrade in place is eventually required, drain active/delegated rounds, preserve legacy schema decoders and claims or explicit audited migration, verify every lamport and token liability before/after, immutable replay tombstones, upgrade governance and rollback plan. A binary rollback must never invalidate new state; prefer pause+recovery. Do not move player funds between networks. Preserve existing user-facing SDK where feasible; version breaking changes explicitly.

## 12. Claude Code implementation handoff

Use this file as an implementation mandate, with the three existing PRDs and current repository as source of truth. First return M00 baseline and framework compatibility matrix. Then implement complete optimized contract, not partial snippets: all existing market handlers, new mining handlers, validated CPI adapters, state, errors, IDL, SDK and integration tests. Keep working devnet program untouched until new candidate passes. Produce `artifacts/mainnet-cost-report.json` with actual per-program sizes, rent quotes and fee assumptions; `artifacts/compatibility.json` with provider versions and proof signatures; `docs/mainnet-runbook.md` with direct recovery and release gates; test logs and reproducible commit/build SHA. No live mainnet deployment, real SOL spending, or authority changes without explicit approval. Do not hide unsupported ORE CPI or MagicBlock/Pyth integration behind mock success. Mark unproven items blocked and keep mining disabled while market-only works. Provide a file-level diff summary, actual test outcomes and remaining issues. All requirements are binding unless product owner approves a documented change.

## 13. Official engineering resources (checked 15 Dec 2026)

- [S1] Anza Pinocchio: https://github.com/anza-xyz/pinocchio — low-level Rust runtime and version history.
- [S2] MagicBlock SDK: https://github.com/magicblock-labs/ephemeral-rollups-sdk — native Pinocchio integration.
- [S3] MagicBlock examples: https://github.com/magicblock-labs/magicblock-engine-examples — Anchor and native examples; verify relevant exact feature support.
- [S4] Anchor docs: https://v2.anchor-lang.com/docs/ ; https://www.anchor-lang.com/docs/updates/release-notes/2-0-0-rc-2 — alpha status and illustrative runtime benchmarks, not Orbshot measurements.
- [S5] Solana deployment: https://solana.com/developers/docs/programs/deploying ; https://solana.com/developers/docs/core/programs/program-deployment — rent and loader mechanics.
- [S6] Solana examples: https://github.com/solana-foundation/program-examples — cross-framework implementation patterns.
- [S7] Session keys: https://github.com/magicblock-labs/session-keys — scoped secondary signers; additional cap enforced by Orbshot.
- [P1] Pyth Solana verification: https://docs.pyth.network/pro/use-prices-on-blockchain/solana — validate exact deployed verifier and signed message format/quorum; retain prior exact-time policy.
- [O1] ORE mining: https://ore.com/learn/how-mining-works — official grid, rewards and normal SOL return rates.
- [O2] ORE pro mode: https://ore.com/learn/pro-mode — tile selection and solo/split options.
- [O3] ORE protocol: https://github.com/regolith-labs/ore — source, instructions, license and deployment docs.
- [O4] Deploy: https://github.com/regolith-labs/ore/blob/master/program/src/deploy.rs — mask, authority, slot window and checkpoint constraints.
- [O5] Automate: https://github.com/regolith-labs/ore/blob/master/program/src/automate.rs — automation authority and configuration.
- [O6] Checkpoint: https://github.com/regolith-labs/ore/blob/master/program/src/checkpoint.rs — actual reward/return attribution and expiry.
- [O7] Claim SOL: https://github.com/regolith-labs/ore/blob/master/program/src/claim_sol.rs ; Claim ORE: https://github.com/regolith-labs/ore/blob/master/program/src/claim_ore.rs — signer, payout and actual state.
- [O8] Reset: https://github.com/regolith-labs/ore/blob/master/program/src/reset.rs — official settlement.
- [O9] Instruction ABI: https://github.com/regolith-labs/ore/blob/master/api/src/instruction.rs — pin and verify official ABI.
- [O10] Independent timing observation, not authority: https://www.hashmine.art/docs — 300 + 60 slots; read live official board/config instead.
- [O11] Localnet: https://github.com/regolith-labs/ore/blob/master/localnet.sh ; https://github.com/regolith-labs/ore-starter-app — local testing and builder client. No verified official public devnet deployment established.
- [O12] ORE mint: https://github.com/regolith-labs/ore-mint — actual mint and base units; verify against official deployed config.

**End state:** one fast market arena, optional actual official ORE mining, verifiable 25-to-81 mapping, independent native SOL accounting, no fabricated rewards, measured minimal deployment footprint, and no compromise to privacy or financial recovery.

### Appendix A — Offline executable reference

Companion `orbshot_mainnet_reference.py` defines an exact candidate SHA-256 mapping wire format (32-byte program/genesis/rules/entropy; little-endian u64 IDs; little-endian u32 hash expansion counter), mask validation, market entitlement split and mining reserve accounting. Use the bytes and golden vectors generated from it as a starting specification; align with the actual VRF output format explicitly, version any changes, and reproduce in Rust/TypeScript. Three host test groups including 10,000 randomized accounting/mapping/market cases passed on authoring. The model is not a Solana program, does not verify oracle/VRF signatures or execute CPIs, and cannot establish onchain safety. Preserve sealed records and mining positions until all dependent deployment/recovery processing is complete even if market claims finish earlier. No production runtime imports this model.

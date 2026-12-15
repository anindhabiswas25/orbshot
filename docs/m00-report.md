# ORB-ENG-003 M00 report: baseline, framework selection, ORE feasibility

Date: 2026-12-16. Repository commit `8891e10` (program source unmodified).
Scope: measurement and isolated prototypes only. No production code was
changed, nothing was deployed, no SOL was spent, no authority was touched.
Mainnet was accessed read-only (rent quotes, program and account dumps).

**Recommendation: Native Rust with Pinocchio for the mainnet program.** Every
critical integration that can run on a local SVM passed. The Pinocchio
prototype is 13% of the Anchor prototype's size for the same surface. Its
median compute is lower on 16 of the 18 measured instructions (1.2–17×). The
two exceptions are within PDA-retry noise: session selection on one ORE
binary, and the ORE checkpoint, which is executed entirely by ORE.
Optimized stable Anchor cannot meet the size target: its prototype is
418 KB with half the instruction surface. The official ORE integration is
feasible through a per-wallet PDA authority. It is proven locally against
both the pinned source build and the actual mainnet binary. Live timing
against the official deadline is not proven yet, so mining stays blocked.

## 1. Measured baseline (current program)

| Item | Value | Source |
|---|---|---|
| Commit | `8891e10e4747c6eea94d9b74f8e5696b37eeb43c` | `git rev-parse HEAD` |
| ELF | 735,592 B (`.text` 703,440, `.rodata` 31,632), SHA-256 `3b77bba8…9428`, identical to the devnet deployment | `target/deploy/orbshot.so` |
| Largest `.text` contributors | Anchor account validation 192 KB, MagicBlock SDK 89 KB, handlers 85 KB, `core::fmt` 73 KB, Borsh 57 KB, error tables 34 KB | `target/m00/size_attr.json` |
| Dependencies | 454 crates (normal edges) | `cargo tree -p orbshot` |
| Deploy capital (mainnet rent) | peak 3.793 SOL (buffer 1.895 temporary + ProgramData 1.895 locked) | `artifacts/mainnet-cost-report.json` |
| Compute, 20-seat round | e.g. `join_round` 22.7–31.7k, `submit_snapshot` 43.7–45.2k, `delegate_shot` 39.7–74.2k, `mark_ready×10` 71.7–72.0k | `artifacts/performance-baseline.json` |
| Rent left behind per 20-seat round | 20,798,275 lamports (entries 15.7M player-paid, round 3.1M, evidence 2.0M) | same |
| Round latency (devnet) | cycle 125–130 s for 18 s of play (about 14%); orb first coordinate t0 + 4,231 ms; settle 7–13 s after t_end | audit section 7 |
| CI | latest `main` run failed in gitleaks: a false positive on the baseline's `"openapi"` SHA-256 | run 49585423106 |
| Security | F-1 single upgrade/admin key, F-2/F-3 rent leaks, F-4 proxy rate-limit, F-5 CLI recovery depends on the API | audit section 6 |

## 2. Prototypes and results

Both prototypes implement the same 12 instruction shapes: round init,
join with separate escrow and mining reserve, owner-or-session selection,
Pyth verification, VRF request and callback with the 25-of-81 mapping,
delegate, commit+undelegate, ORE deploy, SOL settlement, ORE claim, and
market claim. They also share 1-byte instruction tags and account order.
The harness (`prototypes/harness/tests/m00.rs`) drives one complete
market-plus-mining flow against real binaries: delegation, VRF and Pyth
(devnet fixtures), and ORE plus its entropy and mint programs. It was run
5 times against the pinned ORE source build and 5 times against the
mainnet-deployed ORE binary.

| | Pinocchio | Anchor 1.2.2 (zero-copy) | Baseline |
|---|---|---|---|
| ELF bytes | **56,400** | 418,712 (cdylib-only LTO, earlier build: 451,432) | 735,592 |
| `.text` | 53,192 | 393,864 | 703,440 |
| Dependency crates | 58 | 455 | 454 |
| `init_round` CU | 3,066 | 8,913 | (create_round 25,768) |
| `join` (mining) CU | 8.8–29.8k | 14.1–26.1k | (join_round 22.7–31.7k) |
| `set_selection` owner / session | 0.5k / 2.1–11.1k | 2.2k / 4.0–10.0k | (replace_shots 7.1–11.6k / 9.2–16.7k) |
| `verify_price` CU | 14,412 | 19,260 | 43,699 (two feeds) |
| VRF request / callback CU | 10,313 / 2,150 | 16,901 / 3,091 | 24,355 / 10,322 |
| `delegate_entry` CU | 19.3–29.8k | 37.7–64.7k | (delegate_shot 39.7–74.2k) |
| `ore_deploy` CU (incl. ORE) | 29.4–54.7k | 36.9–63.9k | — |
| `ore_settle_sol` CU | 11.9–24.5k | 17.4–32.4k | — |
| `ore_claim_ore` CU | 45.4–58.0k | 56.8–69.4k | — |
| `claim_market` CU | 387 | 2,305 | (claim_for 15,441) |

The CU ranges are mostly `find_program_address` retries caused by random
keys, about 1.5k CU per extra bump. The production port stores canonical
bumps. Full per-instruction data, with min/median/max for both ORE binaries,
is in `artifacts/performance-baseline.json` → `prototype_comparison`.

Integration status (`artifacts/compatibility.json`):

| Integration | Pinocchio | Anchor |
|---|---|---|
| SOL escrow, separate mining reserve, settlement, double-claim refusal | PASS | PASS |
| Compact serialization (Round 184 B, Entry 160/168 B) | PASS | PASS |
| Session-key authorization (+ wrong-owner, over-long token refused) | PASS (prototype bug found and fixed: V2 seed prefix) | PASS |
| Pyth Lazer: Ed25519 precompile + verifier CPI + exact timestamp | PASS | PASS |
| MagicBlock VRF request (real program) and scoped-identity callback | PASS | PASS |
| ER delegation (real delegation program) | PASS | PASS |
| ER commit+undelegate, PER permission | NOT TESTED (compiled; needs an ER validator) | NOT TESTED |
| Official ORE CPI: Deploy (with entropy CPI), Checkpoint, ClaimSOL, ClaimORE | PASS on both ORE binaries | PASS on both ORE binaries |
| 25-of-81 mapping: SBF output == host reference == Python model | PASS | PASS |

### Framework decision

| Criterion | Pinocchio | Optimized stable Anchor |
|---|---|---|
| Size target (< 300 KiB and ≤ 50% of baseline) | Prototype 7.7% of baseline; full program estimated 120–200 KB | Prototype already 57% of baseline at half the surface; full program estimated 760–900 KB |
| Compute | Lower median on 16 of 18 instructions (1.2–17×); the other two are within PDA-retry noise | Higher; Anchor validation and Borsh |
| Compatibility | All local integrations pass; MagicBlock ships `ephemeral-rollups-pinocchio` (ER, VRF, ACL) | All pass; same SDK as production |
| Maintainability | Manual account checks; no generated IDL (Codama schema needed) | Macros, generated IDL and clients |
| Security | Every check is explicit and must be reviewed. The prototype had six bugs: the session seed and unchecked miner address (caught by the harness); and, caught by security review after the first commit, an unchecked authority PDA in settlement, a market-only entry able to sweep a mining reserve, an unpinned VRF queue, and permissionless delegation. Anchor's seeds and address constraints had prevented three of them. All six are fixed with regression tests | Constraints are declarative; less code to audit per handler |

Pinocchio is selected because it is the only option that meets the size and
cost targets without removing checks. Its maintainability and security cost
is real and is paid back with three measures. First, a shared `no_std`
spec crate for scoring and ledger math. Second, an explicit
account-validation layer, with one checked loader per account type and
stored bumps. Third, the LiteSVM adversarial suite that already caught both
prototype bugs, extended to every handler.

## 3. ORE feasibility (`artifacts/ore-feasibility-report.json`)

| Question | Answer | Status |
|---|---|---|
| Can an Orbshot PDA be an authorized miner via CPI? | Yes. A system-owned `["ore-auth", wallet]` PDA signs Deploy and is the Miner's authority | Proven locally |
| Deploy, checkpoint, claim SOL, claim ORE? | All four, plus a real Reset and the entropy CPI on a round's first deploy | Proven locally |
| Independent attribution per player? | Yes, with one authority PDA per wallet. Two players on the same winning tile settled separately; ORE's own sampling picked the top miner | Proven locally |
| Recovery without the backend? | Yes. Checkpoint is permissionless (an unrelated key did it), and Orbshot settlement and claims accept any signer and pay only the wallet | Proven locally |
| Automation as fallback? | Not recommended. Its mask is fixed at setup, or chosen by the executor key, while Orbshot's mask exists only after t18 | Analyzed from source |
| Duplicate tiles? | ORE silently skips tiles the miner already holds and charges only new ones | Proven locally |
| Actual returned SOL / ORE? | Bit-exact with the formula: 1% admin per tile, and 10% of the rest on losing tiles. ORE has a 10% refining fee at claim (1.0 → 0.9 ORE observed) | Proven locally |
| Checkpoint expiry? | After `closes_at` (≈ 24 h) a position forfeits everything (26,730,000 lamports lost in the test) | Proven locally |
| Post-t18 deadline? | Official window is 300 slots (≈ 120 s) plus 60, and opens on anyone's first deploy. Orbshot needs t18 + VRF + parallel deploys before `end_slot`. Out-of-window reserves are released | **Partial: live timing not proven** |

Requirements the spike added to the design:

1. The reserve must include ORE's one-time setup (2,276,000 lamports; not recoverable).
2. At most one open mining position per wallet.
3. The ledger is built from actual lamport and position deltas.
4. Settlement checks the canonical Miner PDA.
5. The authority's balance is always 0 or rent-exempt (≥ 329,600 lamports).
6. The cranker fronts the token-account rent for ORE claims.
7. New mining is halted if ORE's hash or configuration changes.

The deployed ORE binary differs from the public source build (418,528 B
against 303,392 B). Both pass, but the integration is pinned to the deployed
hash.

## 4. Tests run (actual results, 2026-12-16)

| Suite | Result |
|---|---|
| `cargo test -p orbshot` (existing 51 + new `m00_baseline`) | 52 passed, 0 failed |
| `cargo test -p ore-map` (24 golden vectors vs the independent Python model, 10,000 randomized mapping + ledger cases, conservation) | 8 passed |
| `python3 prototypes/reference/mapping_reference.py` | vectors reproduced |
| `prototypes/scripts/m00-run.sh` (harness, both frameworks per run) | 10/10 runs passed (5 × ORE source, 5 × ORE mainnet) |
| gitleaks 8.24.3 over the failing CI range with the new `.gitleaks.toml` | 0 findings (old config: 1, reproducing CI) |
| TypeScript suites | not re-run in M00 (no TS changed); last run 95/95 per the audit |

## 5. File-level implementation plan (M01–M03, after review)

The devnet program `programs/orbshot` stays untouched and deployed until the
candidate passes every release gate in `docs/mainnet-runbook.md`.

**New on-chain crates**

| Path | Contents |
|---|---|
| `crates/orbshot-spec/` (`no_std`) | Port of `programs/orbshot/src/{math,pair,rules}.rs` plus `prototypes/ore-map`: scoring, pair selection, mapping, ledger identities. Used by both programs and every test, which guarantees scoring parity. The existing `fixtures/scoring_vectors.json` must pass unchanged |
| `programs/orbshot-core/src/lib.rs` | Pinocchio entrypoint and 1-byte dispatch; undelegate callback |
| `…/src/state/{config,rules,round,entry,shot,evidence,mining}.rs` | Fixed-layout POD with tag, version and **stored bumps**. Round, Evidence and Entry are closable (rent-leak fix F-2/F-3). Entry rent is sponsor-paid by default |
| `…/src/validate.rs` | One checked loader per account type (owner, length, tag, PDA via stored bump), signer and writable helpers |
| `…/src/ix/{admin,lobby,pair,oracle,shots,reveal,settle,claim,close}.rs` | All 26 existing handlers, ported with the same rules and error semantics |
| `…/src/ix/mining/{join,map,deploy,checkpoint_settle,claim_ore,release}.rs` | Prototype logic hardened: board-window admission check, ORE hash/config pin, one-position rule |
| `…/src/cpi/{ore,pyth,vrf,er,acl,session}.rs` | Validated adapters. Program IDs, layouts and sizes are pinned in one place |
| `programs/orbshot-core/idl/` | Codama schema → IDL JSON, with a wire-compatibility test for the SDK |
| `programs/orbshot-core/tests/` | Port of `escrow/step4/step5/properties/vectors`, plus the prototype harness flows. Adversarial cases for every handler: substitution, signer, replay, deadline, overflow |

**Off-chain changes** (existing services are kept; only additions)

| Path | Change |
|---|---|
| `packages/sdk/src/client/` | v2 instruction encoders; session create/revoke helpers; permissionless settlement, claim and checkpoint builders (audit gap) |
| `packages/cli/src/main.ts` | Recovery commands that work without the API (F-5): claim, settle, ORE checkpoint, release |
| `services/worker/src/` | Mining planner (board-window margin, VRF after t18, parallel deploy cranks, checkpoint after Reset, T−6 h expiry pager, ORE hash monitor). Lobby pipelining and a shorter start lead for the 14% utilization; 4.2 s orb delay fix in the gateway baseline path |
| `services/api/src/app.ts` | `trustProxy` and limiter fixes (F-4); sponsor-paid join |
| `migrations/` | Mining tables; `entries(wallet)` and `chain_events((data->>'roundId'))` indexes |
| `infra/` | Alertmanager; multisig/timelock rehearsal scripts (devnet, new program ID) |
| `.gitleaks.toml` | Already changed in this working tree (CI repair) |

**Milestones**

- **M01:** promote `ore-map` into `orbshot-spec`, build `validate.rs` and the
  CPI adapters, and run devnet proofs of the Pinocchio path (VRF
  fulfilment, ER commit+undelegate, PER ACL). This is G3.
- **M02:** port all handlers and run the full suite, with binary, CU and
  rent compared against this baseline.
- **M03:** mining handlers and the worker planner; a mainnet-fork timing run
  (G4); then the audit.

## 6. Remaining blockers

1. **Live ORE timing (G4).** No proof yet that t18 → VRF → deploys lands
   before `board.end_slot` on mainnet. Mining stays disabled until a
   fork or live run shows it.
2. **ER commit+undelegate and PER permission on Pinocchio (G3).** These are
   compiled but cannot run on LiteSVM. They need a devnet deployment of the
   prototype, which M00 did not do because it is localnet-only.
3. **ORE deployed-binary provenance.** The mainnet hash is not reproducible
   from the public source, and the program is upgradeable by a single
   external key. We depend on the hash pin plus the pause-on-change rule.
4. **Non-recoverable ORE setup cost** (0.002276 SOL per mining wallet). This
   is a product and disclosure decision.
5. **Pinocchio IDL.** A Codama schema and wire-parity tests are needed before
   SDK work.
6. **Governance, audit, verified build and compliance** (G6–G9): not started.
7. **Prior audit P0s** (rent leaks, 14% utilization, 4.2 s orb delay,
   F-4/F-5): designed into the plan above and not fixed in M00. The CI
   gitleaks fix is in the working tree, uncommitted.

## 7. Files added or changed in M00

| Path | Status |
|---|---|
| `.gitleaks.toml` | modified: allowlist the `"openapi"` digest line only |
| `programs/orbshot/tests/m00_baseline.rs` | new, test-only baseline measurement |
| `prototypes/` (`ore-map`, `pino-proto`, `anchor-proto`, `harness`, `reference`, `scripts`, `fixtures/ore`) | new, isolated; not in the production workspace |
| `artifacts/{performance-baseline,mainnet-cost-report,compatibility,ore-feasibility-report}.json` | new, generated by `prototypes/scripts/m00-artifacts.py` |
| `docs/mainnet-runbook.md`, `docs/m00-report.md` | new |
| `docs/audit/2026-12-15-engineering-audit.md` | new (previous session) |

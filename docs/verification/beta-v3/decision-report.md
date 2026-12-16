# Decision report: private mainnet beta (rules v3)

Date 2026-12-16. Candidate `b228bce0544d` (code tree clean). ELF 133,824 B, sha256
`709c75e27f3dd85003e3f9e30f1645956ced32f2a2cfbd12a3992f3f0e232539`.
Statuses are PASS / FAIL / BLOCKED / NOT RUN. Mainnet writes: **NOT RUN**. Real SOL spent: **0**.

## Verdicts

| Area | Verdict | Basis |
|---|---|---|
| Local financial correctness | **PASS** | `scripts/beta-evidence.sh` green: fmt, clippy `-D warnings` for both feature sets, every Rust and TS suite. 100-game rehearsal (25 each at 2/3/4/5 seats) plus fixture plus capacity-20, run on the ORE source build and on the byte-exact mainnet ORE binary: 100 completed, 0 cancelled, 375 ledger rows, **0 unexplained lamport or token rows**; seat six rejected; directive fixture values asserted exactly. |
| Live privacy | **BLOCKED** | One uninterrupted devnet run: 18 PASS, 2 BLOCKED (MB15 exact oracle re-delivery cannot be induced live; MB16 needs official ORE, which is not on devnet). p95 first verified coordinate 993 ms (target ≤ 1 s, PASS by 7 ms, n=7). **p95 edit acknowledgement 870 ms FAILS the 500 ms target** (p50 445 ms). |
| Official ORE compatibility | **PASS locally / NOT RUN live** | The mainnet ORE, entropy and mint dumps equal the live programs; account layouts match. Every mining path passes against the deployed binary in LiteSVM. Finding: the deployed ORE is not reproducible from public source `0dcb5c73`. Live mainnet mining is not authorized. |
| Affordability (A23 < $20) | **PASS, target missed** | $18.90 / $19.04 / $19.33 for 5 / 10 / 20 allowlisted wallets at $53.63/SOL (Kraken, 2026-12-16T16:13:33Z), mainnet rent 2,575 lamports/byte read-only. Break-even ≈ $56.34/SOL at 10 wallets, so the ceiling is breached at about +5 % SOL. **The $17–18 target is not met.** |
| Owner-review readiness | **READY FOR REVIEW** | Dry-run plan with the H0 human approval step, runbook beta gates, emergency checklist, rules change log, closure matrix, MB matrix, ORE report, performance baseline, rehearsal summary and cost JSON are all present. |

## Mainnet readiness decision: **NO-GO**

The directive requires NO-GO while any proof is missing. Missing or failing:

1. MB15 exact duplicate-callback delivery and MB16 independent mining draw have no live evidence (BLOCKED).
2. Edit-acknowledgement p95 is 870 ms against a 500 ms target (FAIL).
3. The external audit is deferred (NOT RUN; owner-accepted residual risk, still open).
4. Cost headroom is $0.67–$1.10 against a volatile SOL price, and the $17–18 target is missed.

Nothing was deployed to mainnet. Work stops before the H0 approval step of
[`mainnet-deploy-dry-run-plan.md`](mainnet-deploy-dry-run-plan.md).

## Bugs found by live devnet runs and fixed in production code

| Bug | Symptom live | Fix | Regression test |
|---|---|---|---|
| PER permission prefund too small | `init_permission` failed with `InsufficientFundsForRent`; the live ACL allocates 101 B, not 72 | `init_shot` prefunds `magic_accounts::rent(256)` | `common::per_enter` asserts rent-exempt after the live 101-byte charge; fails on the old code |
| SDK `proofTarget` picked boundary feeds by position | every `submit_snapshot` → `WrongFeed`; rounds fell through to refunds | look the feed up by asset id | `v2.planner.test.ts` covers all 30 pairs; fails on the old code |
| Keeper reached READY too slowly | `mark_ready` after t0 → `WrongPhase`; the 8 s start lead was overrun by three confirmations | keeper sends `delegate_shot` with that seat's `mark_ready` in one transaction | `adversarial::delegate_and_mark_ready_in_one_transaction` (real DLP); SDK keeper test |

## Residual risks

- The external audit is deferred.
- Edit-ack latency is over target from this client location. Measure from the production region before review.
- First-coordinate p95 has only 7 ms margin, with n = 7.
- The deployed mainnet ORE binary is not reproducible from public source. Compatibility rests on the dump and layout checks. The ORE pin pauses mining joins if ORE is upgraded.
- A stranger's commit+undelegate of a delegated record was rejected by the delegation program as `InvalidInstructionData`, not by an authority check. Privacy still held: reads and history were denied.
- Keeper rent is stranded for shots that were delegated when a round cancelled (seen on devnet round 2). It is the keeper's own funds, not player funds, and needs an operator sweep.
- The MagicBlock SDK's ACL account size differs from what the live program allocates. The 256-byte reserve absorbs this.
- Cost headroom depends on the SOL price. Re-run the gate with a quote at most 300 s old at H0.

## Deployment cost

- Mainnet: **$0 spent**. The projected cost is in [`deployment-cost.json`](deployment-cost.json).
- Devnet: valueless test SOL only, on isolated keys: the harness program deploy and upgrades, rounds 1–16, and permission prefunds.

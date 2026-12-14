# Step 3: on-chain core (rules, lobby, native SOL escrow, timeouts, claims)

Program `7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh` on devnet (deploy `3wGQnZN3ThGxrEkoDtQQTiVQiuGEXVtmsyecdJuXHab9CiSLRVaESHBZVR3oCcrXLfaBi55hbwTuWrQWhGnc6Qby`). No MagicBlock dependency yet.

## Instructions

| Instruction | Caller | Effect |
|---|---|---|
| `initialize_config` | program upgrade authority, once | Config singleton; can't be front-run after deploy |
| `publish_rules` | admin | Validated, immutable, strictly sequential versions; stores the config hash |
| `set_pause`, `propose_admin`, `accept_admin` | admin / nominee | Pause blocks new rounds and joins only; two-step rotation |
| `create_round` | anyone (keeper) | Expected next ID; one nonterminal round at a time; payer funds round + vault rent |
| `join_round` | wallet (+ optional rent sponsor) | Checks phase, deadline, capacity, rules hash, exact amount; System transfer into the vault, Entry and roster append in one instruction |
| `seal_lobby` | anyone | When full or at the deadline; under 3 cancels |
| `cancel_timeout` | anyone | Lobby under minimum, preparation expired, not ready at t0, or settlement expired; all-refund |
| `claim_for` | anyone pays the fee | Entitlement from immutable round fields; lamports only to `entry.wallet`; solvency checked against rent + tracked outstanding |
| `close_vault` | anyone | Once nothing is outstanding; rent and any unsolicited surplus go to the vault's rent payer |

## Evidence

- LiteSVM (`programs/orbshot/tests/escrow.rs`, 11 tests): init authority, rules validation and sequencing, both exit-gate scenarios, wrong-recipient claims, join guards (hash, amount, duplicate, insufficient funds), full lobby, one active round, pause, admin rotation, conservation across lobby sizes 0–20 with donations.
- Devnet (`pnpm --filter @orbshot/scripts devnet-smoke`, signatures in [`devnet-smoke.json`](devnet-smoke.json)):
  - Round 0: 2 joined, 0.007 SOL donated to the vault → `InsufficientPlayers` cancel → both refunded exactly 0.1 SOL → vault close returned rent + donation.
  - Round 1: 3 joined → sealed → thief claim rejected (`ConstraintSeeds`) → `PrepExpired` cancel → all refunded exactly 0.1 SOL → vault closed.
  - Rules v1 hash on chain equals the SDK's: `dd6811a8…1444d`.

## Notes

- `Scheduled`/`Settling` cancel paths exist but can't be reached until Steps 4–5 add scheduling.
- Rules now require `entry_lamports ≥ 1,000,000` so a refund to a drained wallet can't fail the rent-exempt check.
- Host Rust moved to 1.97.1 (LiteSVM 0.18 requirement); SBF builds still use platform-tools v1.57.

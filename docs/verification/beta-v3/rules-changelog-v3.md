# Rules change log: version 3 (private mainnet beta)

`RULES_VERSION_BETA = 3` (`crates/orbshot-spec/src/rules.rs`, `packages/sdk/src/v2/rules.ts`).
Rules are hashed (`orbshot:rules:v2` domain) and published on chain once per
hash; every round snapshots the hash at `create_round` and keeps it for life.
Changing any field below produces a new hash, so a round in flight can never
see a rule change. There is no admin winner selection, withdrawal or reroll
instruction in the program.

| Field | v2 (ORB-ENG-004) | v3 (beta) | Where enforced |
|---|---|---|---|
| `version` | 2 | **3** | rules hash |
| Seats per paid round (`max_players`) | 20 | **5** (`BETA_MAX_SEATS`) | `join_round` → `LobbyFull` |
| Internal capacity profile | 20 | 20 (`capacity_profile_example()`, used by the capacity-20 test only) | spec |
| Minimum funded wallets (`min_players`) | 3 | **2** (`MIN_PLAYERS`) | `seal_lobby`, `cancel_timeout` |
| Minimum valid predictors | — | **2** (`MIN_VALID_PREDICTORS`): fewer → full refund, no mining | `finalize_round` → cancel `InsufficientValid` (6056) |
| Entry | 100,000,000 lamports | unchanged; zero fee | rules |
| Grid / predictions / extras | 9×9, 1–2, 0–3 (≤5 cells) | unchanged | spec `validate_selection` |
| Pair draw | unordered `select_pair` | **ordered pair of distinct assets**, `select_ordered_pair` (domain `orbshot:pair:v2`), all 30 ordered pairs of 6 assets equally likely (rejection sampling) | `consume_pair` |
| Timing | 15 s offer, 60 s prep, 8 s lead, 12 s edit, 6 s lock | unchanged | rules |
| Queue policy | 1 | **2** (`QUEUE_POLICY_V2`): 1 paid arena, free standby queue, one reserved waiting seat under contention, 6th wallet queues for free | worker allocator |
| Allowlist | — | **on-chain** `Allow` PDA per wallet (tag 10, 80 B), admin-managed `set_allowed` (ix 7); `join_round` requires `allowed == 1` → else `NotAllowlisted` (6055) | `join_round` |
| ORE outcome capture | must precede expiry | plus **RECOVERY**: if the bound ORE round account is closed before capture, `record_ore_outcome` records `OUTCOME_EXPIRED` (aux 64) and the round still settles | `record_ore_outcome`, `checkpoint` |
| PER permission prefund | `rent(72)` | `rent(256)` (live ACL allocates 101 B; see below) | `init_shot` |

## Program-level changes since ORB-ENG-004 (local commits)

| Commit | Change |
|---|---|
| `3c5e89c` | Beta rules v3 in the program: allowlist PDA + `set_allowed`, ordered pair, 2–5 seats, `InsufficientValid` |
| `5f9be00` | SDK + services: allowlist reads, `selectOrderedPair`, allocator with one reserved seat, API 403 for unlisted wallets |
| `97ec69d` | Recovery: settle a bound ORE round that expired before capture; RECOVERY arena phase (migration 0008) |
| `453c03a` | Size: 152,984 → 133,824 B (−19,160 B) with no check removed; fixed a latent stack-frame overflow |
| `42c5528`, `f167ec2` | A23 cost gate; 100-game rehearsal with zero-unexplained ledger; per-seat `mark_ready` |
| this change set | Live-found fixes: PER permission prefund (`InsufficientFundsForRent` on the live TEE), SDK `proofTarget` asset lookup by id (`WrongFeed` on every live boundary proof); devnet privacy harness feature; ORE binary selectable in tests |

## Two defects found only by the live devnet run

1. **PER permission rent.** `init_permission` pays the ephemeral permission
   from the Shot record. The pinned SDK sizes a one-member permission at 71 B;
   the deployed ACL program allocated **101 B** ("Created Magic account: 101
   bytes, 5152 rent"). The exact `rent(72)` prefund left the record 928 lamports
   short and the PER rejected the transaction (`InsufficientFundsForRent`).
   Fixed by prefunding `rent(256)` (10,112 lamports; surplus returns to the
   rent payer at `close_shot`). The LiteSVM PER emulation now charges the live
   101-byte rent and asserts the record stays rent-exempt; that assertion fails
   on the old code.
2. **Boundary proof feed lookup.** The SDK's `proofTarget` indexed
   `rules.assets[assetX]` by asset *id* (1–6) instead of looking the id up, so
   the keeper requested the neighbouring asset's feed and every live
   `submit_snapshot` failed `WrongFeed`; rounds fell through to the settlement
   deadline refund (funds safe, but no scored settlement was possible). Fixed
   (`find(a => a.assetId === id)`); a test over all 30 ordered pairs fails on
   the old code. Two worker tests had encoded the bug (`assets: [0, 1]`, an id
   that does not exist) and were corrected to real ids.

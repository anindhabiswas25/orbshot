# Step 8: recovery, chaos and load (devnet)

Status: **in progress.** This file covers `close_shot`, rules v2 and the T17/T24 devnet gates. T23 is below. See also [SECURITY.md](SECURITY.md) and [OBSERVABILITY.md](OBSERVABILITY.md). The release bundle (manifest, test report, public proof bundle, known limitations, T25, G1–G7 sign-off) is still open.

Run any gate with `pnpm --filter @orbshot/scripts devnet-step8 -- <recovery|prep|oracle|load|live>`. Each one writes `docs/step8/<scenario>.json`. `live` (ORB-ENG-002) and the follow-up work are summarised in [`../verification/closure-matrix.md`](../verification/closure-matrix.md); `load.json` and `live.json` were re-run on 2026-12-15 against rules v3.

## Program upgrade: `close_shot`

`close_shot` is a permissionless instruction. It returns the rent of a shot record to the record's `rent_payer` (the storage sponsor). Conditions:

- The round must be terminal.
- The record must be back on base. `Account<ShotRecord>` checks the owner, so a record still delegated to the PER is refused.
- `has_one = rent_payer`, so a different recipient is refused.

Nothing settlement needs is lost. `register_reveal` already copied the revealed cells into the Entry, and `init_shot` only runs while the round is PREPARING, so a closed record cannot be recreated.

The record's ER-side permission account is not reachable from base, so that rent is not reclaimed.

| | |
|---|---|
| Tests | LiteSVM `close_shot_reclaims_rent_only_for_returned_records_of_terminal_rounds`: delegated refused, non-terminal refused (WrongPhase), wrong rent payer refused, exact rent back to the sponsor, a second close refused, claims unaffected. All 49 program tests pass. |
| Upgrade | `3X9aDt8GkaVRRautB5wTzg4L5pLVrzfT6dPWG33gHYH1YfFfY9ZDS1FUSPDhaDcAWdTQwCDTawqikcvQjXs4wd3g` (CLI auto-extend to 735,432 bytes), slot 533028277 |
| Build = deployed | SHA-256 `368b96b585442d91424b935e0a11d20f1048a4cf8466dd2bc5a3da14f43d731d` (dumped program data, truncated to the .so length) |
| IDL / SDK | `packages/sdk/idl/orbshot.json` updated. `buildCloseShot` added; `inspectTemplate` gained `rentPayer` and checks the canonical shot PDA. |
| Worker | The plan emits `close_shot` for every record on base once a round is terminal. A round stays tracked, and is rescanned at startup, until its vault and all its records are gone. |

## Rules v2

v2 is v1 with `start_lead_s` changed from 15 to 30 and `program_version` set to 2; all other values are unchanged. It was published with `pnpm --filter @orbshot/scripts publish-rules -- 2`. The script refuses to publish unless:

- the SDK hash equals the program's own `check_rules`;
- the active version is 1.

After publishing, it verifies the stored hash.

| | |
|---|---|
| Signature | `2tEQSRp3dvFoCggp5qiybWEYxgk7gCSjD5ThHZcQ2zRmmXq5WDwtEAjBUKvdeXnLwCBgcu1N2XGDfmzZRvw67rXY` |
| Rules PDA | `6sConhzucZsNeh4cNX4bLidoQqmx5CvS3XMHTmE2iUDb` |
| Config hash | `ef255412c5157e78e8e3052cd71921b2eee1fdb3a0ea9c83de19e040b88a0719` |

Rounds 34 onward use v2. Earlier rounds keep, and verify against, the rules they committed to.

## T17: recovery without the operator's services

**Recovery: worker killed mid-round, API stopped, no PER (round 35).**
- Three CLI players shot into the PER; the round was ready.
- The worker was SIGKILLed and the API stopped. From then on, only the SDK and a base RPC were used.
- A cancel before the deadline was refused (6002).
- At the settlement deadline a player sent `cancel_timeout`; the SDK's reason was `SettlementExpired` and the chain recorded 6034.
- Each original wallet claimed exactly `entry − own fee` (99,995,000 lamports).
- The records were still owned by the delegation program at that point. A restarted worker returned them, closed all three once each (0.00297 SOL rent back to the sponsor) and closed the vault.

**Late VRF: worker dies right after `seal_lobby` (round 36).**
- The round was left PREPARING with no VRF request.
- A cancel was refused before the prep deadline. After it, a direct `cancel_timeout` gave 6013 (PrepExpired), and all three got exact refunds.

**Oracle withheld: worker without a Pyth token (round 37).**
- `submit_open` fails, and the worker raised a `pyth_auth` critical alert and set the soft pause on new rounds.
- The stream stayed at `BASELINE_PENDING` and never claimed a proven baseline.
- The worker cancelled at the settlement deadline (6034) and paid all three refunds.
- Three of its first claim sends were dropped by the network. The worker re-sent only after confirming the old blockhash had expired, and the chain shows exactly 3 `claimPaid`.
- All 375 stream messages were schema-valid.

## T24: 20 wallets, 100 spectators, two workers, mid-round restarts (round 44)

- Two workers ran against one database.
- 20 CLI wallets joined, and each made 4 rapid revisions (80 PER writes).
- 100 WebSocket spectators watched.
- The API was restarted at t0+4 s and the gateway at about t0+7 s.

| Metric | Result |
|---|---|
| Outcome | FINALIZED, 20 players, 1 winner; `orbshot verify` OK, nothing incomplete |
| PER ack (80 writes) | p50 794 ms, p95 886 ms, max 926 ms; 0 shot errors; all 4 revisions accepted per wallet |
| Spectators | 37,500 messages, 0 schema-invalid. All 100 reconnected across the API restart (new epoch) and all got the result. 0 shot fields before close. |
| Market ticks | age p50 24 ms, p95 53 ms. One client's rate over active+locked was 4.67 Hz; that window includes the gateway restart gap (8.7 Hz in Step 7 with no restart). |
| Time to terminal | `finalize_round` 13 s after t_end |
| Duplicate jobs | Worker A sent 91 transactions and worker B 75, yet every per-seat event appears exactly once (`duplicate_effects: []`) |
| Max CU / tx bytes | `delegate_shot` 72,659 / 476 · `mark_ready` (8 seats) 68,204 / 750 · `submit_snapshot` 45,342 / 762 · `consume_vrf` 39,922 / 589 · `join_round` 28,693 / 384 · `init_shot` 27,427 / 343 · others ≤ 15,441 / ≤ 351 |

**Found and fixed by T24.** `mark_ready` for 20 seats was one transaction of 1,554 bytes, over the 1,232-byte limit. It was never sent, so the round was cancelled NotReady (6014) at t0 (that attempt was round 42).

The program already accumulates `delegated_bitmap` across batches. The worker now sends fixed groups of 8 seats (`MARK_READY_GROUP`), which come to about 750 bytes. The job keys are stable per group, and there is a planner test for this.

Other fixes from these runs:
- The API rate limits per IP are configurable (`API_RATE_LIMITS`, `API_WS_MAX_PER_IP`); the gate raises them because all its clients share one IP.
- `recoverStuckRound` now steps an abandoned round all the way to terminal: a lobby with at least 3 players seals into PREPARING, not straight to cancelled. It then closes the records too.
- The gate sweeps its throwaway wallets even when it fails, and sweeps leftover gate wallets at the start of the next run.

## T23: wrong cluster and release build

Run with `pnpm --filter @orbshot/scripts t23`; evidence in `t23.json`. A local JSON-RPC stub reports testnet's genesis hash. **12 refusals**, each exiting non-zero before touching the DB or signing:

- Worker, API and gateway against the testnet genesis stub.
- Worker, API and gateway against a `mainnet` URL.
- Worker and gateway with `ORB_NETWORK=mainnet`.
- Worker with `EXPECTED_DEVNET_GENESIS_HASH` set to testnet. That variable could previously widen the pin; now it can only confirm devnet.
- CLI: an API describing testnet, an RPC on testnet, and a mainnet URL (all `WrongCluster`).

The worker now runs its preflight before connecting to or migrating the database.

No mock verifier in the release build:
- The program has no feature flags beyond Anchor's standard set, and no `cfg(feature)` or mock-like code paths in source.
- The oracle accounts are pinned to `pyth_lazer_solana_contract::ID` and `STORAGE_ID`, and verification is a CPI to `verify_message`.
- The release binary carries the verifier ID. The pinned crate 0.10.0's `STORAGE_ID` equals the official storage account (`3rdJbqfn…`); it is compiled inline, so it is read from the crate source.
- The deployed program data equals the release build (SHA-256 `368b96b5…731d`, zero tail).

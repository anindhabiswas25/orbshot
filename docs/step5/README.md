# Step 5: private shot lane (PER), reveal, scoring and finalization

Program `7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh` upgraded on devnet twice:
- First: extend +264,800 bytes, then deploy `3XLQcvhj3m5AnU33GFm6uFe7dLgxdwMbS5UiUHxWB4AS7rzt8Sn1o36rYrXZ85d8Z2JgjoFs6XoHa3kiHsSLj8hP`.
- Second (`MissingShotRecord` error added): the CLI auto-extended by 376 bytes, then upgrade `CePPzTmnCrqLtKSXm3YLHT2GGhD9PyRtHSoetvR8Uwb56KPNvk2ZrBdxXCVFpydqDJKm8LoZzh25qJvJED8vYfH`.

The deployed bytes equal the committed build: SHA-256 `54f9c540a46f2b2c27e27f8ec0da69af0c6efae198c7b34a7e2e50e34595c2c1` (726,664 bytes, SBPF v3).

## Lane

The program has `#[ephemeral]` (the undelegation callback). One `ShotRecord` PDA `[b"shot", round, wallet]` exists per seat. Its fields:
- round, wallet, seat, rules_hash, max_shots
- `armed`, plus the frozen t0 / t_lock / t_end
- revision, count, cells
- `last_accepted_at`, `sealed` / `sealed_at`
- rent_payer

| Instruction | Layer, caller | Effect |
|---|---|---|
| `init_shot` | base, anyone (keeper pays) | PREPARING, before `prep_deadline`. Exactly one blank record per seat (`init`). Also pre-funds the record with the rent of its future ER permission account. Sets the seat in `Round.shot_bitmap`. |
| `schedule_round` | base | Now also requires every seat's record (`MissingShotRecord`). |
| `delegate_shot` | base, anyone | SCHEDULED, before t0. Copies t0 / t_lock / t_end into the blank record, sets `armed`, and delegates in the same instruction. The validator is pinned to the TEE `MTEWGuqx…` and `commit_frequency_ms = u32::MAX` (no periodic commits). |
| `mark_ready(seats)` | base, anyone, batchable | Before t0. For each seat it checks, from chain state only: the canonical record PDA, now owned by the delegation program; its delegation record (authority = TEE, owner = Orbshot, commit frequency `u32::MAX`); and that the delegated snapshot is the armed blank record with this round's schedule. When every seat is verified, `ready = true` (`RoundReady`). |
| `init_permission` | PER, anyone, idempotent | The record signs and pays (`invoke_signed`), so the content is fixed by the program: `is_private = true`, and the owning wallet is the only member, with logs/message/balances flags and **no** authority flag. |
| `replace_shots(revision, cells)` | PER, owner or SessionTokenV2 signer | Requires an armed, unsealed record and `t0 ≤ PER clock < t_lock`. The record's permission must exist, be owned by the permission program, cover this record, and be `private`. Accepts 0..=max_shots strictly ascending cells (0 clears) with `revision == previous + 1`. The session token must be the canonical V2 PDA for (Orbshot, signer, owner), unexpired, and valid for at most 300 s from the write. |
| `seal_and_return_shot` | PER, anyone | PER clock ≥ t_end: sets `sealed`, then commits and undelegates through Orbshot's own intent. No caller input reaches the record. |
| `register_reveal` | base, anyone | `Account<ShotRecord>` proves the record is back under Orbshot ownership, with the right discriminator and canonical PDA. Then checks: `sealed`; binding to round, wallet, seat, rules_hash and schedule; count ≤ max_shots; valid cells; `last_accepted_at ∈ [t0, t_lock)`. Copies the cells into the Entry (they become public only now). Scores immediately if the orb is settled. A duplicate is a no-op. |
| `score_entry` | base, anyone | Scores a seat registered before both snapshots existed. Fold rule: smaller score replaces, equal adds, larger is ignored, so order doesn't matter. A no-shot seat is marked invalid. |
| `finalize_round` | base, anyone | SETTLING, every seat registered and scored, before `settle_deadline`. If `valid_count < min_players` it cancels with all refunds (`InsufficientPlayers`). Otherwise it fixes the winner set and liabilities: `prize = valid × entry` split among winners (remainder by ascending seat), and invalid seats refunded. |

Why the lane is safe:
- A record is armed only by `delegate_shot`, in the same instruction that hands it to the delegation program.
- On base, a delegated record is owned by the delegation program, so every Orbshot instruction refuses it (`AccountOwnedByWrongProgram`).
- `replace_shots` and `seal_and_return_shot` therefore run only inside the PER.
- An un-armed base record is refused by every PER instruction.

`Round` gained `shot_bitmap` and `delegated_bitmap`, carved from `reserved` (48 → 40 bytes), so the size is unchanged.

## Evidence

**LiteSVM** (`programs/orbshot/tests/step5.rs`, 8 tests). Base delegation runs against the real devnet delegation program (`fixtures/programs/magicblock_delegation.so`). PER instructions run on a copy of the record as the rollup holds it, with a synthetic permission account. Covered:
- One record per seat, no record without an entry, schedule blocked until every seat has one.
- Wrong validator refused; base copy is the armed blank record.
- `mark_ready` refuses a missing delegation, a forged delegation-record authority, and a non-`u32::MAX` commit frequency. Partial batches work; nothing is verified after t0. Not all delegated by t0 cancels `NotReady`.
- Writes:
  - The delegated base copy is unusable.
  - Writes before t0 and at t_lock are refused.
  - An opponent's write is refused.
  - Stale and skipped revisions are refused, as are three shots, duplicate cells, unordered cells and cell 81.
  - A session key is accepted.
  - Refused tokens: none, too long-lived, expired, and one minted for another wallet.
  - A missing or public permission is refused, as are un-armed and sealed records.
- Settlement:
  - Reveal before t_end is refused, and so is reveal of an unsealed record.
  - A late `last_accepted_at` is refused, as is a schedule mismatch or another wallet's record.
  - Both reveal orders work and duplicates are no-ops.
  - Finalize needs every seat scored.
  - A 4-seat case gives a two-way tie plus a no-shot refund plus a loser with nothing. Claims are exact and the vault closes.
  - Under 3 valid seats cancels with refunds; the settle deadline wins over late reveals.

**Devnet** (`pnpm --filter @orbshot/scripts devnet-step5`, signatures in [`devnet-step5.json`](devnet-step5.json)), round 12, 3 wallets plus a session signer and a spectator:

1. Real VRF pair (1, 3). One blank record per seat, then schedule (t0 = base + 12 s).
2. Delegations made. Each delegation record reads authority `MTEWGuqx…`, owner Orbshot, commit frequency `4294967295`. A wrong validator gets `InvalidDelegation`. `mark_ready` with all 3 seats in one transaction gives `ready = true`.
3. Permissions were created in the PER while `mark_ready` was running and were done 4 s before t0. The permission account is owned by `ACLseo…` with `private = 1`.
4. Writes through `devnet-tee.magicblock.app`: owner rev 1 `[40,51]`, then session key rev 2 `[40]` for A; B `[40]`; C `[0,80]`. All landed 2.4 s after the PER t0. These were rejected with the expected errors:
   - write before t0: `InputClosed`
   - opponent writing A's record: `UnauthorizedSession`
   - duplicate cells: `DuplicateCell`
   - stale revision: `InvalidRevision`
   - third shot: `InvalidShotCount`
   - write after t_lock: `InputClosed`
5. **Privacy suite, before return.** A reads its own record (rev 2, `[40]`) and its own write transaction (keys, data, logs).
   - Account reads: opponent B, a TEE-authenticated spectator and a no-token client get *account not visible*. Public base RPC shows only the armed blank record.
   - A's write transaction: B, the spectator and no-token get only a redacted shell (signature, slot, blockhash; zero keys, instructions, logs and balances). Base has no such transaction.
6. **Early return attempts.**
   - `seal_and_return_shot` before t_end: `RevealTooEarly`.
   - A stranger's direct Magic-program commit+undelegate is rejected.
   - Base `register_reveal` while delegated: `AccountOwnedByWrongProgram`.
7. After t_end, permissionless seal and return: all records were back on base, sealed, 4.3–5.9 s after the seal (2.0–3.5 s in an earlier run).
8. Pyth OPEN, then seat 0 reveals (unscored), then CLOSE, then seats 1–2 reveal (scored on registration).
   - Finalize with seat 0 unscored: `MissingReveal`.
   - `score_entry` seat 0, then finalize.
   - Orb (−42404, −642644). Scores `[685048, 685048, 7399760]` match the SDK.
   - **Winners A and B (bitmap 0b011)**, 0.15 SOL each. C's claim: `NoEntitlement`. Vault closed.

## Notes and follow-ups

- **The PER clock is not the base clock.** Across runs it jittered by about ±1–3 s relative to base `getBlockTime`. Inputs are judged by the PER clock only (PRD §7.3), and `last_accepted_at` records it. In one run, a write sent 2 s before base t0 landed at PER t0 + 3 s and was correctly accepted. Clients and keepers must wait on the PER clock (`waitPer` in the script), not base time.
- **The 15 s `start_lead_s` is tight.** From `schedule_round` to private permissions took about 8 s for 3 seats, even with the keeper work concurrent. 20 seats means 20 delegations plus `mark_ready` batches. Recommend `start_lead_s` ≥ 25–30 s in the next rules version (product decision, together with the 12 s lock).
- **The direct-undelegate attack is only partial evidence.** The SDK-built instruction is rejected as `InvalidInstructionData`, so this probe doesn't fully prove the Magic program's owner-signature rule. The real protection is that only Orbshot's own `seal_and_return_shot` (≥ t_end) issues the intent. A hand-encoded intent from a stranger is worth adding to the attack suite.
- **ShotRecord rent isn't reclaimed yet.** It is about 0.0022 SOL per seat, and the permission rent is spent in the ER. A `close_shot` after finalize/cancel belongs with Step 7 cleanup.
- **The PER doesn't read base `Round.ready`.** A round that isn't ready cancels at t0 anyway, so PER writes to it cannot affect money.
- **Interrupted devnet runs are recoverable.** `recoverStuckRound` cancels, refunds and closes an abandoned round, and each run's throwaway wallets are saved to gitignored `keys/devnet-run-r<id>-keypair.json` so they can be swept. One early run (round 4) predates this; about 0.33 devnet SOL went to unrecoverable test wallets.
- Base RPC (Helius devnet) was slow during the session (1–9 s per call, occasional connect timeouts). TEE auth now retries.

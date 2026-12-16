# Emergency recovery checklist (private beta, orbshot-core)

Use top to bottom. Every on-chain step is permissionless or governance-only;
none can choose a winner, move player funds to another address, or reroll.
Recipients are always the wallets recorded in each Entry. Run each `orbshot2`
command with `--dry-run` first and keep the JSON output (`--json`) as the
incident record. Before any transaction: `solana genesis-hash` must equal the
cluster you intend (mainnet `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`) and
the payer pubkey must be the operations keeper, not a governance key.

## 0. Stop the bleeding (minutes)

- [ ] Governance `set_pause` bit0 (admissions). In-flight rounds still settle
      or refund; nobody new can join.
- [ ] If ORE behaves unexpectedly: `set_pause` bit1 (deployments). Joined
      mining principal is released by `release_unused`; market settlement is
      unaffected.
- [ ] Note the active round: `orbshot2 discover --window 5`.

## 1. Identify the round's state

- [ ] `orbshot2 inspect <id>`: status, funded/cleared/outstanding seats and the
      planner's `next` actions (what the program will accept right now).
- [ ] Worker metrics: `orbshot_v2_arena_phase` (`recovery` = a classified
      fault; reason in `alerts` table, kind `arena_recovery`).

| `recovery` reason | Meaning | Go to |
|---|---|---|
| `LOBBY_SEAL_OVERDUE` | offer deadline passed, lobby not sealed | §2 |
| `PREPARATION_EXPIRED` | not READY before t0 / prep deadline | §2 |
| `SETTLEMENT_DEADLINE_PASSED` | proofs or reveals missing at the settle deadline | §2 |
| `ORE_OUTCOME_CAPTURE_OVERDUE` | bound ORE round ended > 150 slots ago, outcome not recorded | §4 |
| `ORE_ROUND_EXPIRED_BEFORE_CAPTURE` | bound ORE round account already closed | §4 |
| `UNKNOWN_ROUND_STATUS` | decoder mismatch (layout drift) | stop; escalate |

## 2. Refund paths (no picks needed)

- [ ] `orbshot2 cancel-timeout <id> --keypair <keeper>` (accepted only when the
      program's own deadline rule holds).
- [ ] `orbshot2 claim <id> --keypair <keeper>`: pays each entry wallet its
      refund. Check `cleared` covers every funded seat.

## 3. Worker or API down mid-round (picks on the PER)

- [ ] `orbshot2 finish-round <id> --keypair <keeper> --archive <PROOF_DIR copy> --tee <MAGIC_TEE_RPC_URL>`.
      It seals and returns delegated records (after t_end), submits archived
      Pyth proofs, reveals, scores, finalizes and claims. Live evidence: MB14
      (20 s keeper outage, fresh keeper from chain state only, scored settlement).
- [ ] If the PER is unreachable: do nothing unsafe. There is **no public
      fallback**: picks stay private, and the round refunds at the settlement
      deadline (§2). Live evidence: MB13.

## 4. ORE outcome

- [ ] `orbshot2 checkpoint <id>`, then `settle-sol`, then `claim-ore`, then
      `release` for unused principal.
- [ ] If the bound ORE round account is already closed, `record_ore_outcome`
      records `OUTCOME_EXPIRED` (aux 64) and the round still settles (commit
      `97ec69d`, test `ore_round_closed_before_capture_still_settles`).

## 5. Close out

- [ ] `orbshot2 publish-result` happens through `finish-round` once every seat
      is cleared and the ORE outcome is recorded.
- [ ] `orbshot2 close-eligible <id>` returns rent to the recorded rent payers.
- [ ] `orbshot2 verify-proof <id>` and `verify-archive <dir>` for the record.
- [ ] Unpause only after the root cause is understood and the planner shows
      `waiting` for the arena.

## Never

- Never broadcast with a governance key from an ops host.
- Never "fix" a round by upgrading the program while it is active; upgrades
  only with the arena `waiting` and admissions paused.
- Never copy keys or tokens into tickets or chat. Never print signing material.

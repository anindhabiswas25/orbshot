# ORB-ENG-004 devnet verification procedure (orbshot-core)

Status: **prepared, not executed.** No ORB-ENG-004 devnet evidence exists yet.
The ORB-ENG-002 devnet stack (`programs/orbshot`, v1 API/worker/gateway) is
separate and must keep running untouched throughout.

Evidence produced by this procedure goes under `docs/verification/devnet/`,
one JSON file per step, each with `evidence_class: "DEVNET"`, the program id,
the ELF SHA-256, the git SHA and the transaction signatures. Local evidence
(`local/`) is never copied, relabelled or merged into it. Mainnet is out of
scope: there is no approval to deploy, spend real SOL or move authorities.

## 0. Blocker found while preparing: official ORE is not on devnet

`getAccountInfo(oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv)` returns `null`
on devnet (checked 2026-12-16) and an executable account on mainnet-beta. The
program pins ORE's program, board, config, treasury and mint as compile-time
constants (`programs/orbshot-core/src/consts.rs`), and **every** `create_round`
binds an official ORE round. So on devnet with the release build, no round
(mining or not) can be created.

Two tracks, which together cover the acceptance set without relabelling evidence:

| Track | Where | ORE | Covers |
|---|---|---|---|
| **D** | devnet | needs a decision (below) | VRF, PER/TEE, delegation, Pyth, deposits, payouts, cancellation, recovery, timing |
| **L** | local `solana-test-validator` | **official mainnet binary + accounts**, cloned read-only | mining deploy, checkpoint, SOL/ORE settlement, outcome binding |

Decision needed for Track D (not taken here, because the PRD mandates official ORE):

1. **Substitute ORE on devnet:** build the pinned ORE source (`0dcb5c7`) under a
   test program id, deploy it to devnet, and build orbshot-core with a
   non-default cargo feature that swaps only the ORE address constants. Evidence
   is labelled "devnet, substitute ORE" and never counts toward ORE-specific rows.
2. **Market-only devnet:** same substitute, but only for binding; all mining rows
   stay on Track L.

Until one is chosen, Track D cannot start. Track L can run at any time.

> **Update 2026-12-16 (beta rules v3): Track D was run without substitute ORE.**
> The directive forbids deploying ORE to devnet, so neither option above was
> taken. Instead a *market-only privacy harness* (`--features privacy-harness`,
> program `5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig`, built by
> `scripts/build-harness.sh`) runs the production lobby, allowlist, grants,
> VRF, delegation, PER permission, session, seal/return, Pyth, scoring, claim
> and close handlers on devnet; only official-ORE binding is replaced by a
> synthetic round id and mining joins are refused. Probe:
> `scripts/src/devnet-privacy-v2.ts`; results and every signature:
> `devnet/mb-privacy-*.json`, summarized in
> [`beta-v3/mb-matrix.md`](beta-v3/mb-matrix.md). Mining rows stay local/fork
> (official mainnet ORE binary in LiteSVM, `ORBSHOT_ORE_BINARY=mainnet`).

## 1. Prerequisites (both tracks)

- Toolchain: Solana CLI 4.4.2, `cargo build-sbf --arch v3` (devnet needs SBPF v3).
- Build: `cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml`;
  record `sha256sum target/deploy/orbshot_core_program.so` (must equal
  `local/binary-size.json` → `deploy_artifact.sha256` for the same commit).
- Keys (never committed, `keys/` is gitignored): upgrade/governance authority,
  keeper, admission grant issuer, three to twenty player wallets. Admission and
  keeper must be different keys.
- Devnet SOL budget at 2,575 lamports/byte: deploy ≈ 1.07 SOL peak with the
  stock CLI (buffer refunded; see `local/cost-report-eng004.md`), 0.1 SOL entry
  per seat, plus fees.
- Postgres with migrations 0001–0007 (`pnpm --filter @orbshot/worker migrate`).
- MagicBlock: TEE endpoint (`MAGIC_TEE_RPC_URL`), ACL program
  (`MAGIC_PERMISSION_PROGRAM_ID`), VRF queue `Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh`.
- Pyth Pro: `PYTH_API_KEY`, storage account `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL`.

## 2. Track D — devnet (after the ORE decision)

| Step | Action | Pass criterion | Rows |
|---|---|---|---|
| D1 deploy | `solana program deploy` with the production CLI; `initialize_config`, `publish_rules` via SDK v2 admin builders; record every lamport like the local rehearsal | Program executable; ProgramData = rent-exempt min; config/rules hash equal SDK `rulesHash(launchProfile())` | A17 |
| D2 services | API with `ORBSHOT_V2_PROGRAM_ID` + `GRANT_ISSUER_KEYPAIR`; worker v2 (`src/v2/main.ts`) with all env vars | Worker refuses to start if Pyth or TEE config is missing; `/v2/arena` answers | — |
| D3 deposits | 3 wallets queue, sign offers, `join_round` (k = 0) | Vault = 3 × 0.1 SOL; quote ≠ debit until join; grant signer ≠ keeper | A01, A02 |
| D4 VRF | Keeper `request_pair` → real MagicBlock VRF callback `consume_pair` | Pair from the callback; callback signer is the VRF identity | A03 |
| D5 delegation + PER | `delegate_shot` on base, `init_permission`, picks via session key on the TEE, `seal_and_return_shot` (commit + undelegate) by the worker's `perNet` | Observer (non-owner) cannot read the shot on the TEE; base shot owner back to orbshot-core; selection commitment verifies with `orbshot2 verify-proof` | A03 |
| D6 Pyth | Open and close `submit_snapshot` from the worker's oracle route | Real Pyth signature accepted; archive object written, `proof_refs` row; `orbshot2 verify-archive <PROOF_DIR>` all `verified` | A12 |
| D7 payouts | Score, finalize, `claim_for` all seats, `publish_result` | Per-wallet conservation exact to the fee (same check as local e2e) | A05, A15 |
| D8 cancellation | Round with 2 joins (under minimum) → `cancel_timeout`; round where one player misses t0 | Full refunds; no ORE round consumed beyond the documented high-water rule | A02, A22 |
| D9 recovery | Stop API + worker mid-round (after D5); finish with `orbshot2 finish-round <id> --keypair … --archive <dir> --tee <url>`; then `close-eligible` | Round completes from RPC + archive only; same final balances as a service-driven round | A11 |
| D10 arena gate | While D9's round is uncleared, try `create_round` for the next id | `WrongPhase`; next round only after `publish_result` | A19, A24 |
| D11 timing | 30 consecutive cycles; record offer → join → t0 → result latencies | Within PRD windows; no stuck round | A09, A14 |

## 3. Track L — official ORE on a local validator

```sh
M=https://api.mainnet-beta.solana.com
solana-test-validator --reset \
  --clone-upgradeable-program oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv \
  --clone BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi \
  --clone 9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy \
  --clone 45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG \
  --clone GwZS8yBuPPkPgY4uh7eEhHN5EEdpkf7EBZ1za6nuP3wF \
  --clone oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp \
  --clone-upgradeable-program 3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X \
  --url $M     # read-only clone; nothing is sent to mainnet
```

ORE's reset needs the entropy var account revealed by its provider (the
mainnet operator), which cannot happen on a local validator. Preload it at
genesis instead: dump the var account, write the revealed state the same way
`ore_finish_round` in `programs/orbshot-core/tests/common/mod.rs` does, and pass
it with `--account <var> var.json`. The ORE program bytes stay the official
ones; only account state is prepared. VRF, DLP and Pyth are not live locally; use the
fixtures exactly as the LiteSVM tests do. Evidence class: `LOCAL (official ORE
binary, mainnet clone)`, stored under `local/`.

| Step | Action | Pass criterion | Rows |
|---|---|---|---|
| L1 | Rounds with k = 1, 2, 3 for two wallets sharing a tile, one solo | `deploy_ore` cells = map; checkpoint → `settle_mining_sol` → `claim_ore`; shared vs solo split matches ORE's reward formula | A08, A18 |
| L2 | Deploy inside the guard window; external checkpoint before keeper | `NotDeployable` with full release; no duplicate SOL claim | A10 |
| L3 | Next round attempted before SOL/ORE settlement clears | `create_round` rejected until `publish_result` | A19, A24 |
| L4 | Second mining round for the same wallet | Existing miner reused; no first-time setup charged again | A06 |

## 4. Closing the matrix

A row moves from BLOCKED to PASS only with a file under `devnet/` (Track D) or
`local/` (Track L, official ORE clone) that names the transactions. A Track D
row that relied on the substitute ORE says so and does not close ORE rows.

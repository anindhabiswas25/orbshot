# Orbshot compatibility matrix

PRD §3.3 makes this a Phase 0 deliverable. Change a pin only with a recorded reason and a fresh run of the spikes (`docs/phase0/README.md`).

**Status:** the dependency set compiles together to SBF (proven 2026-12-14). Toolchain moved to Anchor 1.2.2 / Solana 4.4.2 the same day because devnet now only accepts SBPF v3 deploys. Live integration evidence is collected in `docs/phase0/results/`.

## Toolchain

| Tool | Pinned | Observed on dev machine | Notes |
|---|---|---|---|
| Solana / Agave CLI | **4.4.2** | 4.4.2 | Needed to build and deploy SBPF v3 (devnet SIMD-0500, epoch 1224). 3.x cannot parse v3 ELFs. |
| Rust (host) | stable ≥ 1.89 | 1.95.0 | SBF builds use the platform-tools toolchain |
| Anchor CLI | **1.2.2** | 1.2.2 (via avm) | Builds SBPF v3 by default. Pin `solana_version` in `Anchor.toml` too, or the avm shim switches the Solana CLI (1.2.2 defaults to 4.1.2). |
| platform-tools | v1.57 (Rust 1.95) | v1.57 | Ships with cargo-build-sbf 4.5; v1.51 cannot build v3 |
| Node | 24 LTS | 24.21.0 | |
| pnpm | 11.x | 11.17.0 | |

## Rust crates (program)

| Crate | Pin | Why |
|---|---|---|
| `anchor-lang` | `=1.2.2` (features `init-if-needed`) | Upgraded 2026-12-14 for SBPF v3; all Phase 0 spikes re-passed on it with ER SDK 0.18.2 and Pyth 0.10.0 |
| `anchor-*` sub-crates | resolved to 1.2.2 | The hand-locking needed on 1.0.2 (caret deps pulling 1.2.2 macros) no longer applies. |
| `ephemeral-rollups-sdk` | `=0.18.2`, features `anchor, access-control, vrf` (all used since Step 5) | 0.18.x works with the public TEE validator (validator 1.1.1). 0.20.x is validator 2.0 only (devnet-us) and needs anchor ≥1.2.2. VRF ships inside this crate (`ephemeral-vrf-sdk` 0.18.2). |
| `pyth-lazer-solana-contract` | `=0.10.0`, feature `cpi` | 0.10 → anchor ^1.0, solana-program ^3. **0.11 needs anchor ^1.2.1 / solana-program ^4 and won't build with this stack.** Re-exports `pyth-lazer-protocol` 0.46 as `protocol`. |
| `session-keys` | `=3.1.1`, feature `no-entrypoint` | anchor >=0.28,<2. Use **SessionTokenV2** only (V1 can be revoked by any wallet). |
| `solana-sha256-hasher` | `=3.1.0` | Anchor 1.0 no longer re-exports `solana_program::hash` |
| `solana-sdk-ids` | `=3.1.0` | Instructions sysvar ID |

## TypeScript packages

| Package | Pin | Notes |
|---|---|---|
| `@magicblock-labs/ephemeral-rollups-sdk` | `0.18.2` | Matches the Rust line. Provides `getAuthToken`, `verifyTeeRpcIntegrity`, `permissionPdaFromAccount`, `createCommitAndUndelegateInstruction` |
| `@coral-xyz/anchor` | `0.32.1` | What MagicBlock's own apps use against Anchor 1.0.2 programs. Re-evaluate `@anchor-lang/core` when moving Anchor. |
| `@solana/web3.js` | `1.98.4` | v1, for SDK compatibility. Evaluate `@solana/kit` for services in Step 6/7. |
| `tweetnacl` | `1.0.3` | Signing the TEE auth challenge with local keys |
| `pg` (+ `@types/pg`) | `8.23.1` | Worker (`services/worker`). INT8 is parsed as a string; amounts never pass through JS numbers. |

Web3.js 1.x can't decode devnet's version-1 transactions (`getTransaction(s)` fails for the whole batch). The worker and the scripts fetch logs with a raw batched `getTransaction` (`maxSupportedTransactionVersion: 1`, JSON encoding) and only read the logs.

Anchor TS's `EventParser` drops events Orbshot emits when it is invoked by another program first, which is how the VRF callback emits `PairSelected`. Use `decodeProgramEvents` from `@orbshot/sdk`, which tracks the invoke stack.

## Services (Step 6)

| Component | Pin | Notes |
|---|---|---|
| PostgreSQL | `postgres:16-alpine` | `infra/compose/docker-compose.yml`, bound to `127.0.0.1:${ORB_PG_PORT:-54329}`; password from `.env` |
| Migrations | `migrations/*.sql` | Applied in name order by the worker at startup (`schema_migrations`); idempotent |

## External programs and accounts (devnet)

Each was checked with `getAccountInfo` on 2026-12-14. Never hardcode a value that can be read from chain.

| Name | Address | Check |
|---|---|---|
| Pyth Lazer verifier | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` | executable, upgradeable loader |
| Pyth Lazer storage | `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL` | owner = verifier; 2 trusted Ed25519 signers (expire 2034-11 and 2035-06); fee 1 lamport |
| Pyth Lazer treasury (**devnet**) | `opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7` | ⚠ read from storage. The docs' `Gx4MBPb1…` is **not** the devnet treasury. |
| MagicBlock Delegation program | `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh` | executable |
| MagicBlock Permission program | `ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1` | executable |
| MagicBlock VRF program | `Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz` | executable |
| VRF base queue | `Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh` | owner = VRF program |
| TEE validator identity | `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo` | from docs; endpoint `https://devnet-tee.magicblock.app` |
| Session keys program | `KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5` | declared by crate; verify on devnet (spike 5) |
| Pricing oracle program (ER) | `PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd` | feeds are read on the **ER** endpoint only |

## Feed registry candidates (Pyth Lazer IDs)

From `magicblock-labs/real-time-pricing-oracle/pyth_lazer_list.json` (main, 2026-12-14). All have exponent −8.

| Asset | Lazer ID | Min channel |
|---|---|---|
| BTC/USD | 1 | fixed_rate@50ms |
| ETH/USD | 2 | fixed_rate@50ms |
| SOL/USD | 6 | fixed_rate@50ms |
| DOGE/USD | 13 | fixed_rate@200ms |
| XRP/USD | 14 | fixed_rate@200ms |
| BNB/USD | 15 | fixed_rate@200ms |

## Deployments

| What | Cluster | Program ID | Deploy signature |
|---|---|---|---|
| `orbshot-spike` (Phase 0, throwaway) | devnet | `HvgzkmZ3s8XcSGudHHvZeZB1K6ajCqNCr67NcLke4Wjw` | `2nrfRon8UaVtYvYvoAohYFymB5aSoqWzJhprXyiRzwth6b1SoZqazBfgZEE3g8f5q111HZozvNV4A2tSfBxCfkC3` (v3 upgrade) |
| `orbshot` (Step 3) | devnet | `7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh` | `3wGQnZN3ThGxrEkoDtQQTiVQiuGEXVtmsyecdJuXHab9CiSLRVaESHBZVR3oCcrXLfaBi55hbwTuWrQWhGnc6Qby`; keypair backed up in gitignored `keys/` |
| `orbshot` (Step 4 upgrade) | devnet | same | extend +130,000 bytes, then `5PALTupx5NWUq4VX2p3hAGLhdosErPboBcUdss4f6KNrUEgTAwfdN9bDeMajBTwvmRmyBFsU9LmtvcU4sMq6VtAh`; .so SHA-256 `09eeab59…c483` |
| `orbshot` (Step 5 upgrade) | devnet | same | extend +264,800 bytes, deploy `3XLQcvhj…hP`; then (CLI auto-extend +376) upgrade `CePPzTmnCrqLtKSXm3YLHT2GGhD9PyRtHSoetvR8Uwb56KPNvk2ZrBdxXCVFpydqDJKm8LoZzh25qJvJED8vYfH`; .so SHA-256 `54f9c540…c2c1` |
| `orbshot` (Step 8 upgrade: `close_shot`) | devnet | same | CLI auto-extend to 735,432 bytes, upgrade `3X9aDt8GkaVRRautB5wTzg4L5pLVrzfT6dPWG33gHYH1YfFfY9ZDS1FUSPDhaDcAWdTQwCDTawqikcvQjXs4wd3g`; .so SHA-256 `368b96b5…731d` |
| `orbshot` (ORB-ENG-002: round-scoped session tokens) | devnet | same | CLI auto-extend to 735,592 bytes, upgrade `4Fe2g9q9x7U6tHQUUR6xmcbMfzRUoSBwi8CPeh7uNJUm8aNf1F3JAdPBu9NY2Dm3Xo5BkHUtAAR3vbLdW5g6P2Az` (slot 533382321); .so SHA-256 `3b77bba8…9428`; rules v3 published `5GsVgbka9huGdKp4bWwXo4BedZY2kaCPiZ2VEuytiT9ajt963iy9ynfTUbY5Wed5MXQRSc7GHzAh2oNcVgvPjzn1` |

## Operational notes

- `solana program extend` refuses fewer than 10,240 bytes; `solana program deploy` auto-extends by the exact shortfall instead.
- Upgrading a deployed program to a larger binary needs `solana program extend <id> <bytes>` first; the Step 4 binary (481,488 bytes) outgrew the Step 3 allocation (363,840).
- PER inputs are judged by the **PER clock**, which jittered ±1–3 s against base block time on devnet. Wait on the PER clock (`getBlockTime` on the TEE endpoint) before writing or sealing.
- LiteSVM tests load the real devnet VRF, Pyth verifier and delegation program binaries from `fixtures/programs` (hashes and refresh steps in its README). LiteSVM needs its `precompiles` feature for the Ed25519 program.

- The public `api.devnet.solana.com` returned HTTP 429 during a 466 KB program deploy and the deploy stalled. **Use a dedicated devnet RPC** (`SOLANA_RPC_URL`) for deploys, the keeper and the indexer, as PRD §14.2 already recommends.
- `anchor deploy` is deprecated in 1.0.2 in favour of `anchor program deploy`. `solana program deploy --use-rpc --max-sign-attempts 60 --with-compute-unit-price 20000` is more robust on a congested RPC. After a failed deploy, reclaim leftover buffers with `solana program close --buffers`.

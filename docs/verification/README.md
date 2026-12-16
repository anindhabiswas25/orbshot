# Verification records

Two engineering records live here. They are kept separate; neither replaces the other.

| Record | Scope | Closure matrix | Evidence class |
|---|---|---|---|
| ORB-ENG-002 | v1 Anchor program `programs/orbshot`, v1 API/worker/gateway, devnet | [`closure-matrix.md`](closure-matrix.md) (unchanged) | devnet + local, below |
| ORB-ENG-004 | `orbshot-core` (Pinocchio) candidate, `/v2` API, worker v2, SDK/CLI v2 | [`closure-matrix-eng004.md`](closure-matrix-eng004.md) | **local only** ([`local/`](local/)); devnet procedure in [`devnet-plan-eng004.md`](devnet-plan-eng004.md); no mainnet evidence exists |

Evidence classes are never mixed: a file under `local/` was produced against
LiteSVM, a throwaway `solana-test-validator` or the Docker Postgres, and says so
in its `evidence_class` field. Devnet evidence for ORB-ENG-004 will go under
`devnet/`, mainnet evidence under `mainnet/`; neither folder exists yet.

## ORB-ENG-004 local evidence

| File | What | Regenerate |
|---|---|---|
| [`local/deploy-rehearsal-current.json`](local/deploy-rehearsal-current.json) | Production loader + `solana program deploy` (Agave 4.4.2) at today's mainnet/devnet rent (2,575 lamports/byte, SIMD-0437 activated at an epoch boundary); every lamport attributed; minimum starting balance by binary search | `pnpm --filter @orbshot/scripts core-deploy-rehearsal -- --rent current` |
| [`local/deploy-rehearsal-classic.json`](local/deploy-rehearsal-classic.json) | Same at classic rent (6,960 lamports/byte) | `… -- --rent classic` |
| [`local/binary-size.json`](local/binary-size.json) | Section and per-module size attribution of the deploy ELF | `python3 -I scripts/binary_size.py` |
| [`local/migration-repro.json`](local/migration-repro.json) | 0001–0007 from an empty DB and from a populated v1 DB at 0003; identical schema hashes; v1 rows preserved; second run a no-op | `infra/ops/migration-repro.sh` |
| [`local/cost-report-eng004.md`](local/cost-report-eng004.md) | Deployment cost report and $15 ceiling analysis, from the two rehearsals | by hand, from the files above |
| [`explain-0004.txt`](explain-0004.txt) | EXPLAIN ANALYZE for the 0004 indexes | see file header |

## ORB-ENG-002 evidence

This folder holds the evidence for the backend, blockchain and live-services completion PRD (`Orbshot_Backend_Blockchain_Completion_PRD.md`). Each file is produced by a command, so it can be regenerated.

| File | What | Regenerate |
|---|---|---|
| [`closure-matrix.md`](closure-matrix.md) | Status of every work item (E00–E09) and QA check (Q01–Q15), with its evidence | by hand, from the files below |
| [`current-baseline.json`](current-baseline.json) | Commit, toolchain, lockfile, IDL and build hashes; deployed program equals the build; upgrade authority; config; every rules version and its on-chain hash | `pnpm --filter @orbshot/scripts baseline` |
| [`assets.json`](assets.json) | Certification of the six assets: ER feed ownership and updates, exact-time signed snapshot, trusted signer, a devnet verifier transaction per feed, tampered payload rejected | `pnpm --filter @orbshot/scripts certify-assets` |
| [`../calibration/manifest-v2-pyth.json`](../calibration/manifest-v2-pyth.json) | Grid calibration on the settlement feeds (Pyth Pro, 7 days, 6,200 windows per asset, chronological fit/holdout) | `python3 -I scripts/calibrate_pyth.py` |
| [`restore-drill.json`](restore-drill.json) | Backup, restore into a scratch database, row-hash comparison, archive re-verified from the backup copy | `infra/ops/restore-drill.sh` |
| [`../step8/live.json`](../step8/live.json) | Live devnet round on rules v3 against the docker compose stack: opening latency, stream quality and source ages, verified close, PER acknowledgments, session checks on the TEE | `GATE_EXTERNAL=1 pnpm --filter @orbshot/scripts devnet-step8 -- live` |
| [`../step8/load.json`](../step8/load.json) | 20 wallets, 100 spectators, two workers, API and gateway restarted mid-round | `pnpm --filter @orbshot/scripts devnet-step8 -- load` |

Related: [`../OPERATIONS.md`](../OPERATIONS.md) (deploy, incidents, backup) and [`../KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md) (trust assumptions and residual risk).

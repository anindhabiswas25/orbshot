# Verification bundle (ORB-ENG-002)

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

# Known limitations and residual risk (devnet)

Orbshot runs on Solana devnet and MagicBlock devnet with test SOL only. Devnet SOL is test currency: it has no monetary or redemption value. This is a professional devnet release, not a mainnet security audit; any real-money launch is separate legal and security work.

## Trust assumptions

| Dependency | What we rely on | If it fails |
|---|---|---|
| **MagicBlock TEE (PER)** | Confidentiality of shots until `t_end` comes from TEE isolation and per-record permissions. This is not zero-knowledge privacy: a compromised TEE or operator could read shots early. | A **leak** would expose targets early. Payouts are unaffected, because scoring happens on base from the sealed records. An **outage** cancels the round at its deadline and refunds everyone. |
| **Pyth Pro signers** | The settlement price is whatever the trusted signer in the official devnet Pyth storage signed for the exact timestamp. | **Missing** evidence cancels the round and refunds everyone. **Forged** evidence (wrong signer, feed, time or exponent) is rejected by the verifier CPI and the program's own checks. |
| **MagicBlock VRF** | Pair selection uses a VRF callback from the program-scoped identity. A late callback after cancellation does nothing. | No pair means the round cancels at its prep deadline and refunds everyone. |
| **Program upgrade authority** | `EEbBPM1Z…` (a single devnet key) can change future program behaviour. The system is **not immutable**. | Mitigations: upgrades only when quiescent (`upgrade-check`), deployed bytes are checked against the build, and admin, keeper and sponsor keys are separate. A multisig is recommended before any wider use. |
| **RPC providers** | Base RPC (configured) and the MagicBlock ER/TEE endpoints. There is no cross-cluster failover. | Services refuse other clusters. Recovery needs only a base RPC. |

## Product and fairness

- **Sybil wallets and no-shot griefing.** Distinct wallets are not distinct people. A player who joins and never shoots is refunded rather than forfeiting, so a griefer can make a round invalid (fewer than 3 valid shots) at the cost of fees only. Repeated invalid rounds are monitored but not penalised.
- **Watching until the lock.** The live orb is visible until t12. In the draft study, the cell under the orb at the lock equalled the final cell in about a third of windows, so ties and split pots are likely. This is a product decision; the rules are unchanged.
- **Geofencing.** The MagicBlock PER blocks some regions and OFAC-listed addresses at ingress. Affected players cannot submit shots; their entry is refunded.
- **Calibration.** Cell steps come from 7 days of Pyth data (`docs/calibration/manifest-v2-pyth.json`). On the holdout week, combined overflow was 3.4–5.0%, at or just below the exploratory 5–15% band, because that week was calmer. Steps are recalibrated offline and only ever apply to future rules versions.

## Live data

- **Sources.** The `LIVE` stream uses the Pyth Pro stream: the same feed IDs and channel as settlement, with real source timestamps. The MagicBlock ER feeds have no maintained source timestamp, so when the stream is unavailable the orb is labeled `INDICATIVE`, never `LIVE`.
- **Redistribution rights.** Redistributing real-time Pyth Pro prices to public spectators depends on the API plan's terms. This must be confirmed with Pyth before any public launch. `GATEWAY_PYTH_STREAM=off` limits the gateway to the ER feeds.
- **Opening baseline.** No coordinate is shown until the signed t0 opening is accepted on chain (`BASELINE_PENDING`). Devnet's `Clock` trails wall time by about 1–2 s and the program refuses evidence before `clock >= t0`, so the orb typically appears 1.5–3 s into the 12 s window. The ≤ 1 s target is not met on devnet.

## Performance

- **PER acknowledgment.** This is bounded by the network round trip to `devnet-tee.magicblock.app` (about 125 ms from the test host). The SDK acknowledges on the owner's authorised record read (no skipped confirmation). Measured values are in `docs/verification/closure-matrix.md`; other regions will differ.
- **One round at a time.** There is one active round. Overlapping rooms would need a separate approved protocol revision.

## Operations

- **Proof archive.** The archive is a content-addressed local directory (a docker volume), verified independently by `verify-archive` and backed up by `backup.sh`. Object-storage replication is not set up.
- **Devnet resets.** A devnet reset erases chain history, and evidence of past rounds then cannot be checked against chain.
- **Runtime.** Services run TypeScript through tsx inside the images; there is no separate compile output.
- **Tracing.** Logs are structured and correlated by request, round and signature. Distributed tracing (OpenTelemetry spans) is not wired.

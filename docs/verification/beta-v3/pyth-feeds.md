# Pyth feed verification (six beta assets)

Evidence: [`../assets.json`](../assets.json), produced by `pnpm --filter scripts certify-assets`
(`scripts/src/certify-assets.ts`), run **2026-12-16T14:27:39.040Z** on **devnet** (genesis checked before
any transaction). Each asset is fetched from Pyth Pro (`fixed_rate@200ms`, Solana format), the
signed payload is verified on chain by the Pyth Lazer verifier (`pytd2yyk…`) in a real devnet
transaction, and the ER price feed must advance. Verifier transactions: feeds [1, 2]: `5b8hNdFYJqvF…` (12007 CU, 597 B); feeds [6, 13]: `46Jot8WyCaWW…` (12007 CU, 597 B); feeds [14, 15]: `43pmYYHwtBjx…` (12007 CU, 597 B).

| Asset | Lazer feed | Exponent | Conf (bps) | Staleness (µs) | Live vs settlement (bps) | ER feed | Verdict |
|---|---|---|---|---|---|---|---|
| BTC | 1 | -8 | 7 | 0 | 1 | `71wtTRDY…` | PASS |
| ETH | 2 | -8 | 8 | 0 | 12 | `5vaYr1hp…` | PASS |
| SOL | 6 | -8 | 2 | 0 | 2 | `ENYwebBT…` | PASS |
| DOGE | 13 | -8 | 3 | 0 | 1 | `Gi5NTTpv…` | PASS |
| XRP | 14 | -8 | 4 | 0 | 7 | `6ghNHfjf…` | PASS |
| BNB | 15 | -8 | 4 | 0 | 12 | `BYcDWZKZ…` | PASS |

The rules (`launchProfile()`, `launch_profile_example()`) map asset ids 1–6 to Lazer feeds
1, 2, 6, 13, 14, 15 (BTC, ETH, SOL, DOGE, XRP, BNB), exponent −8; the program checks
`max_conf_bps` 100, `max_staleness_us` 2,000,000 and the exact boundary timestamp. The live
privacy run (MB17/MB18) additionally verified exact-boundary open and close proofs on chain
through `submit_snapshot` for the drawn pairs.

Negative case: tampered_payload → rejected=True. Signed snapshot: 332 B, signer `9gKEEcFzSd1PDYBKWAKZi4Sq4ZCUaVX5oTr8kEjdwsfR`, Ed25519 valid
True, signer trusted True.

## Mainnet read-only comparison (2026-12-16, genesis `5eykt4Us…` confirmed)

| Item | Devnet | Mainnet |
|---|---|---|
| Verifier program | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` | same id; upgrade authority `6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT`, last deployed slot 330,575,503, 298,704 B |
| Storage account | `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL` | same address (the program pins it) |
| Trusted signers | `HaXscpSU…` (exp 2047227624), `9gKEEcFz…` (exp 2065607418) | `9gKEEcFz…` (exp 2052483257) |
| Treasury (read from storage, never hard-coded) | `opsLibxV…` | `Gx4MBPb1…` |
| Fee | 1 lamport | 1 lamport |

The payload signer Pyth Pro uses today (`9gKEEcFz…`) is trusted on **both** clusters, so the
same signed payloads verify on mainnet. The mainnet entry expires 2035-01-15 (unix 2052483257).

**Verdict: PASS** for all six assets on devnet (live); the mainnet verifier, storage and signer
configuration matches (read-only). Mainnet `submit_snapshot` itself is NOT RUN (no mainnet writes).

# External program fixtures (tests only)

Byte-for-byte copies of third-party programs and accounts, dumped from **devnet** on 2026-12-14 so LiteSVM tests (`programs/orbshot/tests/step4.rs`, `step5.rs`) run against the real binaries, not mocks. Never deployed from here.

| File | Source | SHA-256 |
|---|---|---|
| `pyth_lazer_verifier.so` | `solana program dump pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` (Pyth Lazer verifier) | `a23441843d485a8bbae0f0b2e561e3453691c2843b506b63f02adc1bca6fb6bb` |
| `magicblock_vrf.so` | `solana program dump Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz` (MagicBlock VRF) | `6a0408b5d5f25955b799f53bbff3af70caa53c3f4807095ee292144a5e4017ad` |
| `magicblock_delegation.so` | `solana program dump DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh` (MagicBlock delegation program) | `8ec3eb6ada13b8796710f30c180bc732bbfc6283454469b8e16c7422155fb467` |
| `vrf_queue.json` | `solana account Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh --output json` (base VRF queue) | — |

The Pyth **storage** account is not dumped: the tests build a synthetic one that trusts a test key, so they can sign adversarial payloads. Real Pyth signatures are covered on devnet by `scripts/src/devnet-step4.ts`.

Refresh after an upstream upgrade with the commands above (add `-u "$SOLANA_RPC_URL"`), update the hashes, and rerun `cargo test -p orbshot`.

`pyth_storage_devnet.json` (added 2026-12-18) is the devnet Pyth Lazer storage account `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL`, read with `getAccountInfo`. The local combined stack (`scripts/src/local/`) loads it and replaces the trusted signer list with one local test key, so the stack can sign boundary prices. That is a **controlled authenticity** input and is labelled as such in every local result.

# Phase 0 — integration spikes (build plan Step 1)

Purpose: prove every third-party assumption on **devnet** before building the production program (PRD §15.3 gates G1–G3, §17 P0 blockers). The spike code lives in `spikes/`. It is throwaway: production code is written fresh in `programs/orbshot`, and only the learnings carry over.

| # | Spike | Runner | PRD refs | Status |
|---|---|---|---|---|
| 0 | Dependency matrix compiles to SBF | `cd spikes && anchor build` | §3.3 | ✅ passed 2026-12-14 |
| 1 | Pyth exact-time signed price verified on-chain, adversarial cases rejected | `pnpm spike:pyth` | §5.1, §5.3, T11, T12 | ✅ passed 2026-12-14: valid tx 35,874 CU / 676 B; wrong ts, tampered, no-ed25519, reversed feeds all rejected |
| 2 | PER private record: delegate, owner-only permission, owner/session writes, unauthorized reads fail, time-gated return | `pnpm spike:per` | §7, T06, T08–T10 | ✅ passed 2026-12-14 (18/18) |
| 3 | PER clock vs wall clock vs base clock drift | `pnpm spike:per` (drift samples) | §4.2 | ✅ 2026-12-14: PER clock within ~0.9 s of wall clock |
| 4 | VRF request → scoped callback → PRD §6 pair, spoof/duplicate rejected | `pnpm spike:vrf` | §6, T04 | ✅ passed 2026-12-14: callback ~5–7 s |
| 5 | SessionTokenV2 inside PER: write, third-party revoke fails, revocation propagation | `pnpm spike:per` | §7.3, T10 | ✅ passed 2026-12-14: revoked session rejected within ~2.5 s |

Unit check already passing: `cargo test -p orbshot-spike` proves on-chain pair selection is deterministic, always puts the lower asset ID on X, and reaches all 15 pairs.

## How to run

```bash
cd spikes && anchor build                       # program + IDL
solana program deploy target/deploy/orbshot_spike.so \
  --program-id target/deploy/orbshot_spike-keypair.json --url devnet --use-rpc
cd scripts && pnpm install
SOLANA_RPC_URL=<dedicated devnet RPC> pnpm spike:vrf
SOLANA_RPC_URL=<dedicated devnet RPC> pnpm spike:per
SOLANA_RPC_URL=<dedicated devnet RPC> PYTH_API_KEY=<key> pnpm spike:pyth
# or, with keys in the repo-root .env:
cd spikes/scripts && ./node_modules/.bin/tsx --env-file=../../.env pyth.ts
```

Each runner refuses anything but the devnet genesis hash, creates fresh throwaway wallets where isolation matters, and appends evidence (signatures, compute units, sizes, errors, latencies) to `docs/phase0/results/<spike>.json`. **Never commit API keys.** The runners read them from the environment only.

## Exit gate (from the build plan)

All spikes have devnet signatures and written results. **If spike 1 (Pyth) or spike 2 (privacy) fails, stop and re-plan.** Don't start Step 3 hoping it gets fixed later (PRD §15.3: "A smaller verified product is better than a misleading demo").

## Findings so far

1. Anchor 1.0.2 sub-crates must be locked by hand (see `docs/compatibility.md`).
2. The devnet Pyth treasury differs from the docs. The runner reads it from the storage account.
3. The Pyth verifier checks that the signed message bytes sit at the offset the ed25519 ix points to *inside the calling instruction*. So `message` must be the **first** argument of the Orbshot instruction (offset 12 = 8-byte discriminator + 4-byte vec length), and the ed25519 ix must come earlier in the same transaction.
4. `channel_id` and `timestamp_us` are part of the signed payload, so the PRD §5.1 hedge about an unsigned channel is not needed.
5. A VRF callback can arrive with no age limit, so the callback handler treats unexpected or duplicate callbacks as a no-op, not an error.
6. The public devnet RPC rate-limits deploys (HTTP 429). A dedicated RPC is needed for anything beyond light use.
7. Devnet activated SIMD-0500 (epoch 1224): only SBPF v3 programs can be deployed. Toolchain is now Anchor 1.2.2 + Solana CLI 4.4.2, pinned in `spikes/Anchor.toml` `[toolchain]` (pin `solana_version` too, or avm swaps the Solana CLI).
8. Pyth Pro API access needs a paid plan; the free trial token was enough for this spike. Budget a subscription before mainnet.
9. Secrets live in the repo-root `.env` (gitignored). Run spikes with `./node_modules/.bin/tsx --env-file=../../.env <spike>.ts`; `pnpm spike:*` currently fails on pnpm's ignored-build-scripts check.

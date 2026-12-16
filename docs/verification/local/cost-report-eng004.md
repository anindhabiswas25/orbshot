# orbshot-core deployment cost report (ORB-ENG-004, A17/A23)

Evidence class: **LOCAL** — production loader (`BPFLoaderUpgradeab1e…`, v3) and
production CLI (`solana program deploy`, Agave 4.4.2, `--use-rpc`) against a
throwaway `solana-test-validator`; nothing was sent to devnet or mainnet.
Sources: [`deploy-rehearsal-current.json`](deploy-rehearsal-current.json),
[`deploy-rehearsal-classic.json`](deploy-rehearsal-classic.json),
[`binary-size.json`](binary-size.json). ELF: `target/deploy/orbshot_core_program.so`,
152,984 B, sha256 `0cb7740b1ef729877ce66700bcbebd2b167eb687642370f9d8938b1ac15574f4`.

## Rent rate

Mainnet-beta and devnet both return `getMinimumBalanceForRentExemption(0) = 329,600`
and `(1000) = 2,904,600` (queried 2026-12-16): **2,575 lamports/byte** (SIMD-0437
fully active). A default 4.4.2 test validator charges 6,960 ("classic"). Cloning
mainnet's feature set does **not** reproduce 2,575: the rate only steps down on
the epoch boundary where the gates activate. The `current` rehearsal loads the
three gates as pending feature accounts so they activate at epoch 1, and waits
until `finalized` reports 2,575 (the CLI quotes rent at `finalized`; an earlier
run that waited only for `confirmed` had its buffer funded at 6,960).

## The 0.98 SOL figure double-counted the buffer

It was computed as ProgramData + buffer. The rehearsal shows the loader's
`DeployWithMaxDataLen` drains the buffer to the payer and funds ProgramData in
the same instruction, so the two are never held at once. **Peak drawdown equals
final spend.**

## Results (SOL/USD $55.13, Kraken last trade, CoinGecko $55.11, 2026-12-16 09:32 UTC)

| Item | @2,575 lamports/B (mainnet today) | @6,960 (classic) |
|---|---|---|
| Buffer funded (37 + ELF = 153,021 B) | 394,358,675 — refunded at deploy | 1,065,917,040 — refunded |
| ProgramData (45 + ELF = 153,029 B, exact rent-exempt min) | 394,379,275 | 1,065,972,720 |
| Program account (36 B) | 422,300 | 1,141,440 |
| Mandatory init: config / arena / rules | 968,200 / 535,600 / 1,174,200 = 2,678,000 | 7,238,400 |
| Transactions | 156 (152 buffer writes), 790,000 lamports fees, 384,872 CU | same |
| Priority fees | 0 in the rehearsal (none set); at 100,000 µlamports/CU and ≈2,500 CU per write, ≈ 40,000 lamports total | same |
| **Final locked capital** | **397,479,575 = 0.39748 SOL = $21.91** | 1,074,352,560 = 1.07435 SOL = $59.23 |
| **Final spend (locked + fees)** | **398,269,575 = 0.39827 SOL = $21.96** | 1,075,142,560 = $59.27 |
| **Peak simultaneous capital** | **398,269,575 (= final spend)** | 1,075,142,560 |
| Minimum starting balance, stock CLI deploy only (binary search, 1,000,000-lamport resolution) | 396,363,791 | 1,069,315,370 |
| Minimum starting balance incl. init | ≈ 399.05 M = 0.3991 SOL = $22.00 | ≈ 1.0766 SOL |
| Conservation (start − end = locked + fees) | exact | exact |

## Against the strictly-under-$15 ceiling

| | @2,575 |
|---|---|
| $15 at $55.13/SOL | 272,084,165 lamports |
| Current ELF | **$21.96 → FAIL** |
| Break-even SOL price for the current ELF | $37.66 |
| Largest ELF strictly under $15 (rent + program + init + fees scaling at 1,006 B per write tx) | **104,078 B** (−48,906 B, −32%) |

At classic rent the largest ELF would be 37,685 B; that rate is no longer charged
on mainnet or devnet.

## Size attribution and what could still be removed

`.text` 149,240 B, `.rodata` 3,224 B. By owner (`binary-size.json`):
`ix::mining` 21.6 K, `cpi` (ORE, SPL, Pyth, VRF, DLP adapters) 21.1 K, `ix::lobby` 14.2 K,
`ix::shots` 11.8 K, `ephemeral-rollups-pinocchio` 10.2 K, entrypoint 9.0 K,
`ix::claim` 8.7 K, `ix::admin` 7.8 K, `ix::oracle` 7.6 K, `validate` 6.7 K,
`orbshot_spec::rules` 5.3 K, `compiler_builtins` 5.2 K (u128 division), rest < 5 K each.
Panic/fmt paths are already gone (56 B).

Already done without touching any check: 190,592 → 171,944 (no `Debug`/`fmt` panic
paths) → 152,984 (cdylib-only deploy crate so fat LTO applies; VRF request encoded
without the panicking serializer, byte-checked by `tests/vrf_wire.rs`). −19.7%.

Remaining candidates. Each figure is the code the item currently accounts for,
an upper bound on what it can save, not a measured saving:

| Candidate | Upper bound | Notes |
|---|---|---|
| Replace the rest of `ephemeral-rollups-pinocchio` (delegate / commit-undelegate CPI) with encoders byte-checked against the library, as for VRF | 10.2 K | Same method as `vrf_wire.rs`; no check changes |
| Remove u128 division (`compiler_builtins`) via 64-bit mul-div with proven bounds | 5.2 K | Entitlement/unit math; spec property tests must stay green |
| Share account-validation sequences across handlers (`validate`, per-ix prologues) | part of 6.7 K + handlers | Same checks, one copy |
| `rules` decode: validate once at `publish_rules`, read fields in place later | part of 5.3 K | The check moves; it is not removed |

Together these are unlikely to reach −48.9 K, so meeting $15 at today's price
needs a product decision. **Splitting the program does not help**: rent is paid
per deployed byte, so two programs lock at least as much as one (plus a second
program account). Loader v4 removes the buffer but not the ProgramData-equivalent
rent, and peak is no longer above final spend. The options are a smaller
feature set in the first program, a revised ceiling, or deploying when SOL ≤
$37.66.

# Mainnet deployment: dry-run plan (NOT executed)

**Status: dry run only. Every mainnet write below is NOT RUN.** Nothing here
may be executed without a separate, written approval from the product owner
naming the release SHA, the ELF SHA-256, the payer and the cost ceiling
(step H0). Production writes are disabled by default: `scripts/src/cost-gate.ts`
exits 2 (BLOCKED) on any unknown input, and the runbook's commands are not
wrapped in any script that could broadcast on its own.

## Inputs fixed before approval

| Input | Value / source |
|---|---|
| Release SHA | the clean commit that `scripts/beta-evidence.sh` ran on (`artifacts/<sha>/manifest.json`, `dirty: false`) |
| Deploy artifact | `target/deploy/orbshot_core_program.so`, bytes and SHA-256 from the manifest; must rebuild byte-identical |
| Cost | `deployment-cost.json` (this folder): A23 gate PASS strictly under $20.00 at a quote ≤ 5 minutes (300 s) old at approval time (the gate rejects older quotes) |
| Rules | `launchProfile()` v3 (entry 0.1 SOL, 2–5 seats, ordered pair), `rulesHash` recorded |
| ORE pin | mainnet ORE ProgramData last-deployed slot **477,546,227** (read-only, 2026-12-16); re-read at approval; any change = new review |
| Pyth | verifier `pytd2yyk…`, storage `3rdJbqfn…`, trusted signer `9gKEEcFz…` present on mainnet |
| MagicBlock | mainnet TEE endpoint and validator identity; `MTEWGuqx…` answered on `mainnet-tee.magicblock.app` (read-only `getIdentity`); attestation must be re-verified there before any secret is sent |
| Keys | upgrade authority (hardware/multisig), governance admin, keeper, admission grant issuer: four distinct keys, none printed or committed |
| Allowlist | the beta wallets (`set_allowed`, 1 tx each; rent (80+128)×2,575 = 535,600 lamports each, admin-paid) |

## Steps

| # | Step | Command (illustrative; never run by automation) | Gate |
|---|---|---|---|
| H0 | **Human approval** | written approval naming SHA, ELF hash, payer, ceiling | owner signs off; nothing before this |
| D1 | Cluster and signer | `solana genesis-hash` = `5eykt4Us…`; `solana-keygen pubkey <payer>` = approved payer | fail closed on any mismatch or ambiguous RPC |
| D2 | Cost re-check | `pnpm --filter @orbshot/scripts cost-gate -- --rehearsal … --elf … --price <live> --price-source <src> --price-at <ts> --allowlist <n> --retries 1` | exit 0 (PASS) only |
| D3 | Rebuild | `scripts/build-core.sh`; compare SHA-256 with the manifest | identical |
| D4 | Fund payer | the cost report's minimum starting balance + margin | balance check |
| D5 | Buffer + deploy | `solana program write-buffer … --use-rpc`; `solana program deploy --buffer … --program-id … --upgrade-authority …` | ProgramData hash = ELF |
| D6 | Initialize | `initialize_config` (cluster = mainnet genesis bytes, ORE ProgramData + slot 477,546,227), `publish_rules` (v3), `set_admission_signer` | `orbshot2 inspect` reads config |
| D7 | Allowlist | `set_allowed(wallet, 1)` for each beta wallet | `CoreReader.allowlisted()` |
| D8 | Authorities | upgrade authority → multisig; `propose_admin`/`accept_admin` to governance | `solana program show` |
| D9 | Services | worker v2 + API `/v2` with mainnet env; admissions **paused** | worker refuses to start without Pyth/TEE settings |
| D10 | Smoke | one internal 2-wallet round with owner wallets only, then unpause | MB-style checks green |

## Abort and rollback

Abort before D5: nothing on chain. Abort after D5: `set_pause` both bits; the
program holds no player funds until the first join. Abandoned buffer:
`solana program close <BUFFER>` returns its lamports. Rollback: upgrade back
to the previous ELF only while the arena is `waiting` and admissions are
paused (layouts are pinned; never across a layout change).

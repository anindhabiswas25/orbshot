# ORB-ENG-003 M00 prototypes

Isolated compatibility and performance prototypes. **Not production code,
never deployed**, and not part of the root Cargo workspace. Results and the
framework decision are in `docs/m00-report.md`.

| Path | What |
|---|---|
| `ore-map/` | `no_std` 25-of-81 mapping, deploy mask and integer ledger checks (candidate wire format v1-draft) |
| `reference/` | Independent Python model written from the PRD, and its golden vectors |
| `pino-proto/` | Pinocchio prototype (program ID `GH4KCecq…`) |
| `anchor-proto/` | Anchor 1.2.2 twin with the same surface (own workspace; ID `3jTvUXPD…`) |
| `harness/` | LiteSVM flow for both prototypes against real binaries (own workspace) |
| `fixtures/ore/` | ORE built unchanged from `regolith-labs/ore@0dcb5c7`, plus read-only mainnet dumps of the ORE, entropy and ORE-mint programs and the ORE singleton accounts |
| `scripts/m00-run.sh` | Build both prototypes, run ore-map tests and the harness N times on both ORE binaries, then aggregate CU |
| `scripts/m00-artifacts.py` | Regenerate `artifacts/*.json` from `target/m00/` |

Reproduce (needs `cargo-build-sbf` with SBPF v3, see the repo's toolchain pin):

```bash
cargo test -p orbshot --test m00_baseline      # repo root: production baseline
N=5 prototypes/scripts/m00-run.sh              # prototypes + harness
python3 prototypes/scripts/m00-artifacts.py    # artifacts/
```

Test-controlled inputs in the harness: the VRF output, and the entropy
provider's reveal. Both are external randomness and are labelled as such in
the output. Everything else is executed by the real programs.

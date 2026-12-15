#!/usr/bin/env python3
"""ORB-ENG-003 M00: build artifacts/*.json from measured outputs.

Inputs (all produced by commands recorded in each artifact):
  target/m00/baseline-cu.json            programs/orbshot/tests/m00_baseline.rs (production, 20 seats)
  target/m00/size_attr.json              symbol-size attribution of target/deploy/orbshot.so
  target/m00/proto-cu-aggregate.json     prototypes/scripts/m00-run.sh (N runs x 2 ORE binaries)
  target/m00/proto-results-*.json        last harness run per ORE binary (evidence)
Static facts below were observed on 2026-12-16 with the commands named next
to them; they are not derived from the PRD.
"""
import hashlib
import json
import os
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
M00 = os.path.join(ROOT, "target", "m00")
ART = os.path.join(ROOT, "artifacts")


def load(p):
    with open(os.path.join(M00, p)) as f:
        return json.load(f)


def sha(p):
    h = hashlib.sha256()
    with open(os.path.join(ROOT, p), "rb") as f:
        h.update(f.read())
    return h.hexdigest()


def size(p):
    return os.path.getsize(os.path.join(ROOT, p))


def git(*a):
    return subprocess.check_output(["git", "-C", ROOT, *a], text=True).strip()


# Mainnet rent, observed with `solana rent -um <bytes>` (2026-12-16):
# 0 B -> 329,600; 752 B -> 2,266,000; 735,637 B -> 1,894,594,875 lamports.
# All quotes fit (bytes + 128) * 2,575 exactly.
LAMPORTS_PER_BYTE = 2575
OVERHEAD = 128


def rent(n):
    return (n + OVERHEAD) * LAMPORTS_PER_BYTE


def sol(l):
    return round(l / 1e9, 9)


PROGRAMDATA_HDR = 45  # upgradeable loader v3 ProgramData header
BUFFER_HDR = 37  # upgradeable loader v3 Buffer header
PROGRAM_ACCT = 36  # upgradeable loader v3 Program account
WRITE_CHUNK = 1000  # approx. bytes of ELF per Write transaction
BASE_FEE = 5000  # lamports per signature, no priority fee

TARGET_BYTES = 300 * 1024
BASELINE_SO = "target/deploy/orbshot.so"
PINO_SO = "prototypes/target/deploy/pino_proto.so"
ANCHOR_SO = "prototypes/anchor-proto/target/deploy/anchor_proto.so"
ORE_SRC_SO = "prototypes/fixtures/ore/ore-0dcb5c7.so"
ORE_MAIN_SO = "prototypes/fixtures/ore/mainnet-programs/oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv.so"


def deploy_quote(n):
    pd, buf, prog = rent(n + PROGRAMDATA_HDR), rent(n + BUFFER_HDR), rent(PROGRAM_ACCT)
    writes = -(-n // WRITE_CHUNK)
    fees = writes * BASE_FEE + 3 * BASE_FEE
    return {
        "elf_bytes": n,
        "programdata_rent_locked_sol": sol(pd),
        "program_account_rent_locked_sol": sol(prog),
        "buffer_rent_temporary_sol": sol(buf),
        "write_transactions": writes,
        "base_fees_sol": sol(fees),
        "peak_wallet_requirement_sol": sol(pd + prog + buf + fees),
        "locked_after_deploy_sol": sol(pd + prog),
        "upgrade_same_size_peak_sol": sol(buf + fees),
        "note": "priority fees excluded; buffer rent is returned when the deploy/upgrade completes",
    }


def main():
    base = load("baseline-cu.json")
    attr = load("size_attr.json")
    agg = load("proto-cu-aggregate.json")
    ev_src = load("proto-results-source-0dcb5c7.json")
    ev_main = load("proto-results-mainnet-deployed.json")
    commit = git("rev-parse", "HEAD")
    dirty = git("status", "--porcelain", "--untracked-files=no", "--", "programs/orbshot/src")
    os.makedirs(ART, exist_ok=True)

    sizes = {k: size(v) for k, v in [("baseline", BASELINE_SO), ("pinocchio_proto", PINO_SO), ("anchor_proto", ANCHOR_SO)]}

    # ------------------------------------------------------------ performance-baseline.json
    perf = {
        "schema": "orbshot.m00.performance-baseline/1",
        "generated_by": "prototypes/scripts/m00-artifacts.py",
        "repository_commit": commit,
        "program_source_modified_vs_commit": bool(dirty),
        "baseline_program": {
            "path": BASELINE_SO,
            "sha256": sha(BASELINE_SO),
            "elf_bytes": sizes["baseline"],
            "sections": {".text": 703440, ".rodata": 31632},
            "deployed_devnet_sha256_matches": True,
            "toolchain": "anchor-lang 1.2.2, cargo-build-sbf 4.5.0, platform-tools v1.57, SBPF v3",
            "text_attribution_bytes": attr,
            "dependency_crates_normal_edges": 454,
            "direct_dependencies": ["anchor-lang 1.2.2", "ephemeral-rollups-sdk 0.18.2", "pyth-lazer-solana-contract 0.10.0", "session-keys 3.1.1", "solana-sdk-ids 3.1.0", "solana-sha256-hasher 3.1.0"],
            "instructions": 26,
        },
        "baseline_compute_units_20_seat_round": {
            "source": "cargo test -p orbshot --test m00_baseline (LiteSVM 0.18.4, real devnet delegation/VRF/Pyth binaries)",
            "instructions": base["instructions"],
            "not_measurable_on_litesvm": base.get("not_measurable_on_litesvm"),
        },
        "baseline_rent": {
            "accounts": base["rent_accounts"],
            "rent_left_after_all_closes_per_20_seat_round_lamports": base["rent_left_after_all_closes_lamports"],
            "breakdown": base["rent_left_breakdown"],
            "leaks": [
                "Entry (177 B, 785,375 lamports) paid by the player and never closed",
                "Round (1,081 B) and 2x Evidence (256 B) never closed: sponsor burn per round, including empty lobbies",
            ],
        },
        "baseline_latency_devnet": {
            "source": "docs/audit/2026-12-15-engineering-audit.md section 7 (DB rounds 44-66, evidence files)",
            "lobby_s": "62-63 (26-31 when 20 players fill it)",
            "seal_to_t0_s": "34-38 (fixed 30 s lead + 4-8 s preparation work)",
            "play_s": 18,
            "finalize_after_t_end_s": "7-13",
            "cycle_s": "125-130 (about 14% play)",
            "orb_first_coordinate_after_t0_ms": 4231,
            "per_ack_ms": {"p50": 281, "p95": 296, "max": 316, "n": 80, "cold_first_write": 527},
        },
        "ci": {
            "latest_main_run": 49585423106,
            "result": "failure",
            "cause": "gitleaks generic-api-key false positive: docs/verification/current-baseline.json \"openapi\" SHA-256 (commit 14ae851, line 86)",
            "fix_in_working_tree": ".gitleaks.toml allowlist for exactly that key with a 64-hex digest; verified locally with gitleaks 8.24.3 over 14ae851^..HEAD (old config: 1 finding, new: 0)",
        },
        "security_issues": "docs/audit/2026-12-15-engineering-audit.md section 6 (F-1..F-5, theoretical risks, untested assumptions)",
        "prototype_comparison": {
            "binaries_bytes": {**sizes, "anchor_proto_cdylib_only_lto": 451432},
            "sections": {"pinocchio_proto": {".text": 53192, ".rodata": 1632}, "anchor_proto": {".text": 393864, ".rodata": 23904}},
            "compute_units": agg,
            "cu_variance_note": "Ranges come from random keypairs: each extra find_program_address bump iteration costs ~1,500 CU. Storing canonical bumps removes most of the spread.",
        },
    }

    # ------------------------------------------------------------ mainnet-cost-report.json
    full_pino_low, full_pino_high = 120_000, 200_000
    cost = {
        "schema": "orbshot.m00.mainnet-cost-report/1",
        "generated_by": "prototypes/scripts/m00-artifacts.py",
        "repository_commit": commit,
        "rent_model": {"formula": "(bytes + 128) * 2575 lamports", "observed": "solana rent -um, 2026-12-16", "samples": {"0": 329600, "752": 2266000, "735637": 1894594875}},
        "programs": {
            "baseline_anchor_market_only": deploy_quote(sizes["baseline"]),
            "pinocchio_prototype_measured": deploy_quote(sizes["pinocchio_proto"]),
            "anchor_prototype_measured": deploy_quote(sizes["anchor_proto"]),
            "pinocchio_full_market_plus_mining_estimate": {
                "elf_bytes_range": [full_pino_low, full_pino_high],
                "basis": "measured 56,400 B prototype (12 instruction shapes incl. all external integrations) + ~14 remaining production handlers, PER permission CPI, scoring; ESTIMATE, not measured",
                "low": deploy_quote(full_pino_low),
                "high": deploy_quote(full_pino_high),
            },
            "anchor_full_market_plus_mining_estimate": {
                "elf_bytes_range": [760_000, 900_000],
                "basis": "baseline 735,592 B (market only) + mining handlers/CPI adapters; the 418,712 B prototype already exceeds the 300 KiB target with half the surface; ESTIMATE",
            },
        },
        "size_targets": {
            "target_bytes_300KiB": TARGET_BYTES,
            "target_bytes_50pct_of_baseline": sizes["baseline"] // 2,
            "pinocchio_prototype_vs_baseline_pct": round(100 * sizes["pinocchio_proto"] / sizes["baseline"], 1),
            "anchor_prototype_vs_baseline_pct": round(100 * sizes["anchor_proto"] / sizes["baseline"], 1),
            "pinocchio_full_estimate_meets_both": full_pino_high <= min(TARGET_BYTES, sizes["baseline"] // 2),
            "anchor_full_estimate_meets_target": False,
        },
        "accounts": {
            "prototype_round": {"bytes": 184, "rent_lamports": rent(184), "closable": "not in prototype; required in production"},
            "prototype_entry": {"bytes_pinocchio": 160, "bytes_anchor": 168, "rent_lamports": rent(160), "closed_at_claim": True, "rent_returned_to": "recorded rent payer"},
            "baseline_round": {"bytes": 1081, "rent_lamports": rent(1081), "closed": False},
            "baseline_entry": {"bytes": 177, "rent_lamports": rent(177), "closed": False},
            "ore_mining_authority_pda": {"bytes": 0, "rent_lamports": 0, "note": "system-owned, swept to 0 at settlement; any non-zero balance must be >= 329,600 lamports, so per-tile amounts and leftovers must respect that"},
        },
        "per_mining_wallet": {
            "ore_miner_setup_one_time_lamports": rent(752) + 10_000,
            "breakdown": {"ore_miner_rent_752B": rent(752), "ore_checkpoint_fee": 10_000},
            "recoverable": False,
            "why": "ORE (source 0dcb5c7 and the mainnet binary) has no instruction that closes a Miner; the checkpoint fee only moves to a bot that checkpoints in the last 12 h before expiry",
            "re_charged_when": "checkpoint fee only, if a bot consumed it",
            "ore_token_account_rent": {"lamports": rent(165), "who_pays": "the cranker of ore_claim_ore, refunded in the same instruction (account closed)"},
        },
        "fees_assumed": {
            "orbshot_market_fee": 0,
            "orbshot_mining_fee": 0,
            "solana_base_fee_per_signature_lamports": BASE_FEE,
            "priority_fees": "not included",
            "ore_protocol_observed": {
                "admin": "max(1, tile_total/100) on every deployed tile",
                "protocol": "max(1, (tile_total-admin)/10) on non-winning tiles",
                "refining_fee_on_claim": "10% of unrefined ORE (observed 0.1 of 1.0 ORE)",
                "source": "executed by the ORE binaries in the harness; bit-exact with the harness's independent formula",
            },
        },
        "baseline_rent_leak_per_20_seat_round_lamports": base["rent_left_after_all_closes_lamports"],
    }

    # ------------------------------------------------------------ compatibility.json
    def st(status, evidence, **kw):
        return {"status": status, "evidence": evidence, **kw}

    H = "prototypes/harness/tests/m00.rs::m00_prototypes"
    compat = {
        "schema": "orbshot.m00.compatibility/1",
        "generated_by": "prototypes/scripts/m00-artifacts.py",
        "repository_commit": commit,
        "environment": {"litesvm": "0.18.4", "cargo_build_sbf": "4.5.0", "platform_tools": "v1.57", "sbpf": "v3", "rust_host": subprocess.check_output(["rustc", "--version"], text=True).strip()},
        "frameworks": {
            "pinocchio": {"crates": {"pinocchio": "0.11.2", "pinocchio-system": "0.6.1", "ephemeral-rollups-pinocchio": "0.20.1", "solana-address": "2.9.1"}, "dependency_crates": 58, "binary": {"path": PINO_SO, "bytes": sizes["pinocchio_proto"], "sha256": sha(PINO_SO)}},
            "anchor_stable": {"crates": {"anchor-lang": "1.2.2", "ephemeral-rollups-sdk": "0.18.2", "pyth-lazer-solana-contract": "0.10.0", "session-keys": "3.1.1"}, "dependency_crates": 455, "binary": {"path": ANCHOR_SO, "bytes": sizes["anchor_proto"], "sha256": sha(ANCHOR_SO)}},
            "anchor_v2_alpha": {"status": "NOT EVALUATED", "reason": "PRD 0.1: alpha, not for mainnet; no stable SDK/IDL compatibility to test against"},
        },
        "external_programs_under_test": {
            "magicblock_delegation": {"path": "fixtures/programs/magicblock_delegation.so", "sha256": sha("fixtures/programs/magicblock_delegation.so"), "origin": "devnet snapshot (repo fixture)"},
            "magicblock_vrf": {"path": "fixtures/programs/magicblock_vrf.so", "sha256": sha("fixtures/programs/magicblock_vrf.so"), "origin": "devnet snapshot (repo fixture)"},
            "pyth_lazer_verifier": {"path": "fixtures/programs/pyth_lazer_verifier.so", "sha256": sha("fixtures/programs/pyth_lazer_verifier.so"), "origin": "devnet snapshot (repo fixture)"},
            "ore_source_build": {"path": ORE_SRC_SO, "sha256": sha(ORE_SRC_SO), "bytes": size(ORE_SRC_SO), "origin": "regolith-labs/ore @ 0dcb5c73efff8aecffccbcdfbc04d59faafb671c, built unchanged"},
            "ore_mainnet_deployed": {"path": ORE_MAIN_SO, "sha256": sha(ORE_MAIN_SO), "bytes": size(ORE_MAIN_SO), "origin": "solana program dump -um (read-only)", "upgrade_authority": "J5K5tWj3nKfxuSkAJ25WTMf4u5EsxJRfUoRKKxgrfFGV", "last_deployed_slot": 477546227, "matches_source_build": False},
            "ore_entropy": {"path": "prototypes/fixtures/ore/mainnet-programs/3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X.so", "sha256": sha("prototypes/fixtures/ore/mainnet-programs/3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X.so"), "origin": "mainnet dump (read-only)"},
            "ore_mint": {"path": "prototypes/fixtures/ore/mainnet-programs/mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx.so", "sha256": sha("prototypes/fixtures/ore/mainnet-programs/mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx.so"), "origin": "mainnet dump (read-only)"},
        },
        "integrations": {
            "sol_escrow_and_settlement": {"pinocchio": st("PASS", H + " join/claim_market: separate market escrow and mining reserve, double claim refused, entry rent returned"), "anchor": st("PASS", H)},
            "compact_account_serialization": {"pinocchio": st("PASS", "fixed-layout align-1 POD, Round 184 B, Entry 160 B"), "anchor": st("PASS", "zero_copy AccountLoader, Round 184 B, Entry 168 B")},
            "session_key_authorization": {"pinocchio": st("PASS", H + " set_selection(session) + 2 negative cases", defect_found_and_fixed="PDA seed used \"session_token\" instead of \"session_token_v2\""), "anchor": st("PASS", H)},
            "pyth_lazer_verification": {"pinocchio": st("PASS", H + " verify_price open/close: Ed25519 precompile + verifier CPI + exact-timestamp payload"), "anchor": st("PASS", H)},
            "magicblock_vrf_request": {"pinocchio": st("PASS", H + " request_mapping CPI into the real VRF program"), "anchor": st("PASS", H)},
            "magicblock_vrf_callback": {
                "pinocchio": st("PASS (identity check)", H + " consume_mapping: scoped identity accepted, foreign signer refused; signer simulated with sigverify off as in the production tests"),
                "anchor": st("PASS (identity check)", H),
                "live_oracle_fulfilment": "NOT TESTED in M00 (needs a devnet deployment of the prototype)",
            },
            "er_delegation": {"pinocchio": st("PASS", H + " delegate_entry: real delegation program, owner becomes the delegation program"), "anchor": st("PASS", H)},
            "er_commit_and_undelegate": {"pinocchio": st("NOT TESTED", "compiled (ephemeral-rollups-pinocchio commit_and_undelegate + undelegate callback); the magic program only exists inside an ER validator"), "anchor": st("NOT TESTED", "compiled (#[commit], #[ephemeral])")},
            "per_permission_program": {"pinocchio": st("NOT TESTED", "API present: ephemeral_rollups_pinocchio::acl::create_ephemeral_permission; PER-only, same limitation as the baseline's init_permission"), "anchor": st("NOT TESTED", "production uses it on devnet today")},
            "official_ore_cpi": {
                "pinocchio": st("PASS", H + " ore_deploy/checkpoint/ore_claim_ore/ore_settle_sol against both the pinned source build and the mainnet-deployed binary"),
                "anchor": st("PASS", H),
            },
            "ore_map_parity": {"status": "PASS", "evidence": "cargo test -p ore-map (8 tests incl. 24 golden vectors vs prototypes/reference/mapping_reference.py, 10,000 randomized cases); on-chain SBF map == host map in the harness for both frameworks"},
        },
        "proof_signatures": {"status": "NONE", "reason": "M00 is localnet-only by instruction; devnet proofs of the prototypes are a release gate (see docs/mainnet-runbook.md)"},
    }

    # ------------------------------------------------------------ ore-feasibility-report.json
    pe = ev_main["pinocchio"]["evidence"]
    ore = {
        "schema": "orbshot.m00.ore-feasibility/1",
        "generated_by": "prototypes/scripts/m00-artifacts.py",
        "repository_commit": commit,
        "method": {
            "binaries": ["ORE pinned source build (0dcb5c7, unchanged)", "ORE mainnet-deployed binary (read-only dump)", "entropy + ORE-mint mainnet binaries"],
            "state": "mainnet snapshot of ORE config, treasury, mint, mint authority, treasury token account, entropy var; fresh board/round for official round K",
            "test_controlled_inputs": ["VRF output (selected so both mining players hit mapped tiles)", "entropy provider reveal written to the Var (selected so a test position wins)"],
            "everything_else": "executed by the real programs; Orbshot never writes ORE state",
            "harness": "prototypes/harness/tests/m00.rs, run via prototypes/scripts/m00-run.sh",
        },
        "binary_identity": {"source_build_sha256": sha(ORE_SRC_SO), "mainnet_sha256": sha(ORE_MAIN_SO), "identical": False, "both_pass_full_flow": True,
                             "consequence": "the deployed code is not reproducible from the pinned commit; pin the mainnet hash and halt mining admissions if it changes (upgrade authority J5K5tWj3...)"},
        "questions": {
            "pda_as_authorized_miner": {"answer": "YES", "status": "PROVEN_LOCALLY", "evidence": "ORE Miner.authority == Orbshot PDA [\"ore-auth\", wallet]; the PDA signs Deploy via invoke_signed and pays from its own lamports (it must be system-owned with no data)", "positions": pe["positions"]},
            "deploy_checkpoint_claim_sol_claim_ore": {"answer": "YES", "status": "PROVEN_LOCALLY", "evidence": {"deploy_first_of_round_with_entropy_cpi": pe["first_deploy_started_official_round"], "reset": pe["official_reset"], "sol": pe["sol_settlement"], "ore": pe["ore_claims"]},
                                                     "note": "auto_return=1 sends SOL to the authority at Checkpoint; ClaimSOL then moves 0. ClaimORE makes the authority pay for its token account (the cranker fronts it and gets it back)."},
            "independent_attribution": {"answer": "YES, with one authority PDA per wallet", "status": "PROVEN_LOCALLY",
                                        "evidence": "two players on the same winning tile hold separate Miner accounts; SOL computed per miner, ORE top-miner reward went to one of them by ORE's own sampling",
                                        "constraint": "one open mining position per wallet (enforced at join: authority balance 0 and miner checkpointed); a per-round authority would leak a Miner rent per round"},
            "recovery_without_backend": {"answer": "YES", "status": "PROVEN_LOCALLY",
                                         "evidence": "ORE Checkpoint is permissionless (unrelated bot key in the test); Orbshot ore_settle_sol / ore_claim_ore / claim_market accept any signer and pay only the entry wallet; undeployed reserve is releasable once the board moves past the mapped official round",
                                         "caveat": "the release of an undeployed reserve depends on someone advancing ORE's board (Reset is permissionless; mainnet ORE is active)"},
            "automation_fallback": {"answer": "NOT RECOMMENDED", "status": "ANALYZED_FROM_SOURCE_NOT_EXECUTED",
                                    "reason": "ORE Automate fixes the mask at setup (Preferred/Random) or lets the executor choose it (Discretionary); Orbshot's mask exists only after t18, so automation would move trust to the executor key and park funds in ORE's automation account. The permissionless CPI path already lets any cranker deploy."},
            "duplicate_tile_deployments": {"answer": "ORE silently skips tiles a miner already holds and charges only new tiles", "status": "PROVEN_LOCALLY", "evidence": pe["duplicate_tiles"], "orbshot_rule": "one deploy per entry (refused on repeat) and ledger from the actual position delta"},
            "returned_sol_and_ore": {"answer": "Bit-exact with the official formula", "status": "PROVEN_LOCALLY",
                                     "formula": "per tile: admin=max(1,T/100); winning tile returns T-admin, losing tiles return T-admin-max(1,(T-admin)/10); miner share = sol_i*returned/T (floor). ORE: top-miner or split reward, plus motherlode; 10% refining fee at claim",
                                     "evidence": {"sol": pe["sol_settlement"], "ore": pe["ore_claims"]}},
            "checkpoint_expiry": {"answer": "A checkpoint after round.closes_at forfeits all SOL and ORE of that position", "status": "PROVEN_LOCALLY", "evidence": pe["expiry"],
                                  "window": "closes_at = max(end_slot + 1 day, reset_slot + 1 day) slots (~24 h); a bot checkpointing in the last 12 h takes the 10,000-lamport checkpoint fee",
                                  "orbshot_rule": "keeper checkpoints every Orbshot miner right after Reset; alert at 6 h before closes_at; anyone can checkpoint"},
            "post_t18_deadline": {"answer": "Mechanism fits; live timing NOT proven", "status": "PARTIAL",
                                  "evidence": {"official_window": pe["official_window"], "deploy_cu_range": ev_main["pinocchio"]["instructions"].get("ore_deploy(cpi)")},
                                  "analysis": "Official round = 300 slots (~120 s) + 60-slot intermission; the window opens on the first deploy by anyone. Orbshot needs t18 + VRF fulfilment (production devnet: ~1-3 s) + one deploy tx per mining entry (parallel, ~30-55k CU each) before board.end_slot. Admit a mining-enabled Orbshot round only when the board shows enough remaining slots; otherwise the round is market-only. Out-of-window entries are refused by Orbshot (board round != mapped round) and their reserve is released.",
                                  "blocker": "needs a mainnet-fork / live ORE timing run with real VRF latency before enabling mining"},
        },
        "orbshot_requirements_found": [
            "Reserve must include ORE one-time setup (Miner rent 2,266,000 + checkpoint fee 10,000 lamports); non-recoverable",
            "Per-wallet authority PDA, one open mining position per wallet",
            "Ledger from actual lamport and position deltas, never from the requested mask",
            "Settlement must verify the canonical Miner PDA (a substituted empty account would skip the checkpoint gate)",
            "Authority balance is 0 or >= 329,600 lamports (rent-exempt minimum) at every step",
            "Halt new mining admissions if the ORE program hash, config layout or round_slots change",
        ],
    }

    for name, obj in [("performance-baseline.json", perf), ("mainnet-cost-report.json", cost), ("compatibility.json", compat), ("ore-feasibility-report.json", ore)]:
        with open(os.path.join(ART, name), "w") as f:
            json.dump(obj, f, indent=1)
            f.write("\n")
        print("wrote artifacts/" + name)


if __name__ == "__main__":
    sys.exit(main())

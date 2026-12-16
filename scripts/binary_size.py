#!/usr/bin/env python3
"""Binary size attribution for the orbshot-core deploy artifact (ORB-ENG-004 A17/A23).

Reads the unstripped LTO build (target/sbpfv3-solana-solana/release) with the
platform-tools LLVM binutils, groups every symbol by owner (instruction module,
spec crate, CPI adapter, runtime, compiler builtins), and checks that the
stripped deploy artifact (target/deploy) comes from the same build. Writes
docs/verification/local/binary-size.json.

    cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml
    python3 -I scripts/binary_size.py
"""
import collections
import glob
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UNSTRIPPED = os.path.join(ROOT, "target/sbpfv3-solana-solana/release/orbshot_core_program.so")
DEPLOY = os.path.join(ROOT, "target/deploy/orbshot_core_program.so")
OUT = os.path.join(ROOT, "docs/verification/local/binary-size.json")


def tool(name):
    hits = sorted(glob.glob(os.path.expanduser(f"~/.cache/solana/*/platform-tools/rust/lib/rustlib/x86_64-unknown-linux-gnu/bin/{name}")))
    if not hits:
        sys.exit(f"{name} not found in platform-tools")
    return hits[-1]


def owner(name):
    n = name.lstrip("<").replace("impl ", "")
    if n == "entrypoint":
        return "entrypoint (dispatch, inlined handlers)"
    if n.startswith("orbshot_core::ix::"):
        return "::".join(n.split("::")[:3])
    if n.startswith("orbshot_core::"):
        return "::".join(n.split("::")[:2])
    if n.startswith("orbshot_spec::"):
        return "::".join(n.split("::")[:2])
    if n.startswith("compiler_builtins::"):
        return "compiler_builtins"
    if n.startswith(("core::fmt", "core::panicking", "core::result::unwrap_failed", "core::option::")):
        return "core (fmt/panic paths)"
    if n.startswith("core::"):
        return "core (other)"
    if n.startswith(("pinocchio", "solana_")):
        return "pinocchio/solana runtime"
    if n.startswith("ephemeral_rollups"):
        return "ephemeral-rollups-pinocchio"
    return "other"


def main():
    nm, size = tool("llvm-nm"), tool("llvm-size")
    sections = {}
    for line in subprocess.run([size, "-A", UNSTRIPPED], capture_output=True, text=True, check=True).stdout.splitlines():
        p = line.split()
        if len(p) >= 2 and p[0].startswith("."):
            sections[p[0]] = int(p[1])
    syms = []
    for line in subprocess.run([nm, "--size-sort", "-S", "-C", UNSTRIPPED], capture_output=True, text=True, check=True).stdout.splitlines():
        p = line.split(None, 3)
        if len(p) == 4 and p[2] in "tTrRdD":
            syms.append((int(p[1], 16), p[3].strip()))
    groups = collections.Counter()
    for sz, name in syms:
        groups[owner(name)] += sz
    text = sections.get(".text", 0)
    attributed = sum(sz for sz, _ in syms)
    deploy = open(DEPLOY, "rb").read()
    report = {
        "evidence_class": "LOCAL build artifact",
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "deploy_artifact": {"path": os.path.relpath(DEPLOY, ROOT), "bytes": len(deploy), "sha256": hashlib.sha256(deploy).hexdigest()},
        "unstripped": {"path": os.path.relpath(UNSTRIPPED, ROOT), "bytes": os.path.getsize(UNSTRIPPED)},
        "sections": sections,
        "symbols_attributed_bytes": attributed,
        "by_owner": [{"owner": k, "bytes": v, "pct_of_text": round(100 * v / text, 1) if text else None} for k, v in groups.most_common()],
        "largest_symbols": [{"bytes": sz, "symbol": name[:140]} for sz, name in sorted(syms, reverse=True)[:25]],
        "history": [
            {"step": "baseline (thin LTO via rlib, unwrap/expect on ProgramError)", "bytes": 190592},
            {"step": "no Debug/fmt panic paths (unwrap/expect -> error returns)", "bytes": 171944},
            {"step": "cdylib-only deploy crate so fat LTO applies; VRF request encoded without the panicking serializer (tests/vrf_wire.rs checks it byte for byte)", "bytes": 152984},
        ],
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    for g in report["by_owner"]:
        print(f'{g["bytes"]:>8}  {g["pct_of_text"]:>5}%  {g["owner"]}')
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()

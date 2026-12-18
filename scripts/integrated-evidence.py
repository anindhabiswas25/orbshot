#!/usr/bin/env python3
"""Integrated evidence bundle (ORB-QA-003 §5).

    python3 -I scripts/integrated-evidence.py --sha <commit> --spec <evidence.json>

<evidence.json> names the inputs (run directories, logs, reports) per section.
Copies them into artifacts/<sha12>/integrated/<section>/, scrubs Playwright
traces (PER tokens, bearer and cookie headers, session tokens in bodies),
computes metric distributions from lab-runner windows, and writes
manifest.json with the sha256 of every file. Stdlib only; reads local files,
writes only under artifacts/.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

# Values that must never leave the machine in a trace or log.
SCRUB = [
    (re.compile(rb"([?&]token=)[A-Za-z0-9._~%-]+"), rb"\1REDACTED"),
    (re.compile(rb'("name"\s*:\s*"(?:authorization|cookie|set-cookie|x-api-key)"\s*,\s*"value"\s*:\s*")[^"]*(")', re.I), rb"\1REDACTED\2"),
    (re.compile(rb'("(?:token|session_token|access_token|refresh_token|api_key|secret)"\s*:\s*")[^"]*(")', re.I), rb"\1REDACTED\2"),
    (re.compile(rb"(Bearer )[A-Za-z0-9._~+/=-]+"), rb"\1REDACTED"),
    (re.compile(rb"(access_token=)[A-Za-z0-9._~%-]+"), rb"\1REDACTED"),
]
# Never copy anything that looks like key material.
FORBIDDEN = re.compile(r"(keys/|\.env$|keypair|\.secret$|id\.json$)")


def scrub_bytes(b: bytes) -> tuple[bytes, int]:
    n = 0
    for rx, rep in SCRUB:
        b, k = rx.subn(rep, b)
        n += k
    return b, n


def scrub_zip(src: str, dst: str) -> int:
    total = 0
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if not info.filename.endswith((".png", ".jpeg", ".jpg", ".webp", ".woff", ".woff2")):
                data, n = scrub_bytes(data)
                total += n
            zout.writestr(info, data)
    return total


def copy_scrubbed(src: str, dst: str, report: dict):
    if FORBIDDEN.search(src):
        raise SystemExit(f"refusing to copy key material: {src}")
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if src.endswith(".zip"):
        report["scrubbed_matches"] += scrub_zip(src, dst)
        report["traces"] += 1
    elif src.endswith((".json", ".jsonl", ".log", ".md", ".txt", ".yml", ".yaml", ".conf")):
        with open(src, "rb") as f:
            data, n = scrub_bytes(f.read())
        report["scrubbed_matches"] += n
        with open(dst, "wb") as f:
            f.write(data)
    else:
        shutil.copy2(src, dst)


def copy_tree(src: str, dst: str, report: dict, skip=("node_modules",)):
    if os.path.isfile(src):
        copy_scrubbed(src, dst, report)
        return
    for d, dirs, files in os.walk(src):
        dirs[:] = [x for x in dirs if x not in skip]
        for fn in files:
            s = os.path.join(d, fn)
            copy_scrubbed(s, os.path.join(dst, os.path.relpath(s, src)), report)


def pct(xs, p):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    k = (len(xs) - 1) * p / 100
    lo = int(k)
    hi = min(lo + 1, len(xs) - 1)
    return round(xs[lo] + (xs[hi] - xs[lo]) * (k - lo), 1)


def dist(xs):
    xs = [x for x in xs if x is not None]
    return {"n": len(xs), "p50": pct(xs, 50), "p95": pct(xs, 95), "p99": pct(xs, 99), "max": max(xs) if xs else None}


def window_metrics(paths):
    # offer_seen_ms in a window record is a wall-clock timestamp, not a
    # latency: it is not summarised as a distribution.
    m = {k: [] for k in ["join_confirm_ms", "quote_ms", "edit_ack_ms", "readback_ms", "next_offer_ms", "per_token_ms"]}
    by = {}
    for p in paths:
        with open(p) as f:
            for line in f:
                if not line.strip():
                    continue
                w = json.loads(line)
                key = w.get("scenario")
                b = by.setdefault(key, {"windows": 0, "finalized": 0, "cancelled": 0, "failed": 0, "accepted_edits": 0, "rejected_edits": 0, "rejected_by_error": {}, "lock_probes": {}})
                b["windows"] += 1
                st = (w.get("final") or {}).get("status")
                if w.get("error"):
                    b["failed"] += 1
                elif st == "FINALIZED":
                    b["finalized"] += 1
                elif st == "CANCELLED":
                    b["cancelled"] += 1
                m["next_offer_ms"].append(w.get("next_offer_ms"))
                for pl in w.get("players") or []:
                    t = pl.get("timings") or {}
                    m["join_confirm_ms"].append(t.get("join_confirm_ms"))
                    m["quote_ms"].append(t.get("quote_ms"))
                    m["per_token_ms"].append(t.get("per_token_ms"))
                    for e in pl.get("edits") or []:
                        if e.get("ok"):
                            b["accepted_edits"] += 1
                            m["edit_ack_ms"].append(e.get("ack_ms"))
                        else:
                            b["rejected_edits"] += 1
                            err = str(e.get("err"))
                            b["rejected_by_error"][err] = b["rejected_by_error"].get(err, 0) + 1
                    lp = pl.get("lock_probe")
                    if lp:
                        r = "accepted" if lp.get("accepted") else str(lp.get("rejected"))
                        b["lock_probes"][r] = b["lock_probes"].get(r, 0) + 1
                    m["readback_ms"].extend(pl.get("readback_ms") or [])
    return {"distributions": {k: dist(v) for k, v in m.items()}, "by_scenario": by}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sha", required=True)
    ap.add_argument("--spec", required=True)
    a = ap.parse_args()
    spec = json.load(open(a.spec))
    out = os.path.join(ROOT, "artifacts", a.sha[:12], "integrated")
    os.makedirs(out, exist_ok=True)
    report = {"scrubbed_matches": 0, "traces": 0}
    for section, items in spec.get("copy", {}).items():
        for src in items:
            src_abs = os.path.join(ROOT, src) if not os.path.isabs(src) else src
            if not os.path.exists(src_abs):
                print(f"missing: {src}", file=sys.stderr)
                continue
            name = os.path.basename(src_abs.rstrip("/"))
            copy_tree(src_abs, os.path.join(out, section, name), report)
    for name, windows in spec.get("metrics", {}).items():
        paths = [os.path.join(ROOT, p) for p in windows if os.path.exists(os.path.join(ROOT, p))]
        os.makedirs(os.path.join(out, "metrics"), exist_ok=True)
        with open(os.path.join(out, "metrics", f"{name}.json"), "w") as f:
            json.dump({"inputs": windows, **window_metrics(paths)}, f, indent=1)
    for name, obj in spec.get("write", {}).items():
        p = os.path.join(out, name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            json.dump(obj, f, indent=1)
    files = {}
    for d, _, fs in os.walk(out):
        for fn in sorted(fs):
            if fn == "manifest.json" and d == out:
                continue
            p = os.path.join(d, fn)
            with open(p, "rb") as f:
                files[os.path.relpath(p, out)] = hashlib.sha256(f.read()).hexdigest()
    manifest = {"candidate": a.sha, "generated_by": "scripts/integrated-evidence.py", "scrub": report, "files": dict(sorted(files.items()))}
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    print(json.dumps({"out": out, "files": len(files), **report}))


if __name__ == "__main__":
    main()

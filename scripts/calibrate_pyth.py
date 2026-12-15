#!/usr/bin/env python3
"""Certified-feed grid calibration (ORB-ENG-002 §5).

Engineering-only historical analysis on the exact settlement data: Pyth Pro
exact-time prices for the same Lazer feed IDs, channel (fixed_rate@200ms),
exponent and timestamp alignment the program verifies at t0 and t_end. No
runtime simulation; the output is a versioned manifest proposed for a future
rules version (cells never change meaning mid-round).

Sampling: aligned 18 s windows (start divisible by 18), taken as runs of
RUN consecutive windows spread evenly over the period. Consecutive windows
share endpoints but never overlap, so the samples are non-overlapping as the
PRD requires, at about half the requests.

A window is valid for an asset only if both endpoints have a positive price,
exponent -8 and a per-feed update time within the program's freshness bound
(max_staleness_us = 1 s) of the requested timestamp. Invalid observations are
excluded and their fraction is reported.

Split: chronological. Fit = first 70% of windows by time, holdout = the rest.
step = clamp(ceil(p95_fit(|return_ppb|) / 4 / 1000) * 1000, 5000, 2000000).
Holdout metrics are reported per pair, per grid size (7/9/11), with explicit
denominators. Participant tie rates cannot be inferred from market data.

    PYTH_API_KEY=... python3 -I scripts/calibrate_pyth.py [--days 7] [--runs 620]

Responses are cached in .cache/calibration/pyth/ (gitignored), so a run can
resume. The key is sent only to Pyth and never written anywhere.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import http.client
import hashlib
import itertools
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "fixtures"))
from reference_model import U, coordinate  # noqa: E402  (the program's math)

CACHE = ROOT / ".cache" / "calibration" / "pyth"
OUT = ROOT / "docs" / "calibration"
URL = os.environ.get("PYTH_SIGNED_PRICE_URL", "https://pyth-lazer.dourolabs.app/v1/price")
CHANNEL = "fixed_rate@200ms"
ASSETS = [("BTC", 1), ("ETH", 2), ("SOL", 6), ("DOGE", 13), ("XRP", 14), ("BNB", 15)]
WINDOW_S = 18
RUN = 10
MIN_SAMPLES = 5_000
MAX_STALENESS_US = 1_000_000
FIT_FRACTION = 0.7
GRIDS = (7, 9, 11)


def fetch(ts_us: int, key: str) -> dict | None:
    path = CACHE / f"{ts_us}.json"
    if path.exists():
        return json.loads(path.read_text())
    body = json.dumps({
        "channel": CHANNEL, "formats": [], "properties": ["price", "exponent", "feedUpdateTimestamp"],
        "timestamp": ts_us, "priceFeedIds": [a[1] for a in ASSETS], "ignoreInvalidFeeds": True,
        "jsonBinaryEncoding": "hex", "parsed": True,
    }).encode()
    for attempt in range(6):
        req = urllib.request.Request(URL, data=body, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                parsed = json.load(r).get("parsed") or {}
                CACHE.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_text(json.dumps(parsed))
                tmp.replace(path)
                return parsed
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise SystemExit(f"Pyth auth/entitlement failure {e.code}")
            if e.code == 404:
                CACHE.mkdir(parents=True, exist_ok=True)
                path.write_text("{}")
                return {}
        except (urllib.error.URLError, http.client.HTTPException, OSError):
            pass  # dropped connection, timeout, reset: retry with backoff
        time.sleep(min(30, 2 ** attempt))
    return None


def observation(parsed: dict, feed: int, ts_us: int) -> int | None:
    for f in parsed.get("priceFeeds") or []:
        if f.get("priceFeedId") != feed:
            continue
        try:
            price, exp, upd = int(f["price"]), int(f["exponent"]), int(f["feedUpdateTimestamp"])
        except (KeyError, TypeError, ValueError):
            return None
        if price <= 0 or exp != -8 or upd > ts_us or ts_us - upd > MAX_STALENESS_US:
            return None
        return price
    return None


def ret_ppb(o: int, c: int) -> int:
    d = (c - o) * 10**9
    return d // o if d >= 0 else -((-d) // o)  # truncate toward zero, like the program


def pct(vals: list[int], q: float) -> int:
    s = sorted(vals)
    return s[math.ceil((len(s) - 1) * q)]


def step_from_p95(p95: int) -> int:
    return min(max(math.ceil(p95 / 4 / 1000) * 1000, 5_000), 2_000_000)


def corr(a: list[int], b: list[int]) -> float:
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    va, vb = sum((x - ma) ** 2 for x in a), sum((y - mb) ** 2 for y in b)
    return cov / math.sqrt(va * vb) if va and vb else 0.0


def cell_index(v: int, grid: int) -> int | None:
    """Axis index 0..grid-1 of a coordinate (micro-cells, origin at the centre cell), or None if outside."""
    half = grid * U // 2
    if abs(v) > half:
        return None
    return min(grid - 1, (v + half) // U)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--runs", type=int, default=620, help="runs of 10 windows (620 -> 6,200 windows)")
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--end-unix", type=int, help="period end (default: now - 1 h, aligned)")
    args = ap.parse_args()
    key = os.environ.get("PYTH_API_KEY")
    if not key:
        print("PYTH_API_KEY is required", file=sys.stderr)
        return 2

    end = (args.end_unix or int(time.time()) - 3600) // WINDOW_S * WINDOW_S
    start = end - args.days * 86400
    stride = ((end - start) // args.runs) // WINDOW_S * WINDOW_S
    runs = [start + i * stride for i in range(args.runs)]
    stamps = sorted({r + k * WINDOW_S for r in runs for k in range(RUN + 1)})
    print(f"period {start}..{end} ({args.days} d), {len(runs)} runs, {len(stamps)} timestamps", file=sys.stderr)

    data: dict[int, dict | None] = {}
    t0 = time.time()
    with cf.ThreadPoolExecutor(args.workers) as ex:
        futs = {ex.submit(fetch, ts * 1_000_000, key): ts for ts in stamps}
        for i, f in enumerate(cf.as_completed(futs), 1):
            data[futs[f]] = f.result()
            if i % 500 == 0:
                print(f"  {i}/{len(stamps)} ({time.time() - t0:.0f} s)", file=sys.stderr)
    failed = sum(1 for v in data.values() if v is None)

    # Windows: (start, {ticker: (open, close)}) for every attempted window.
    windows: list[int] = [r + k * WINDOW_S for r in runs for k in range(RUN)]
    obs = {t: {tk: observation(data.get(t) or {}, fid, t * 1_000_000) for tk, fid in ASSETS} for t in stamps}
    split_at = windows[int(len(windows) * FIT_FRACTION)]

    dataset = hashlib.sha256()
    for t in stamps:
        dataset.update(json.dumps([t, [obs[t][tk] for tk, _ in ASSETS]]).encode())

    assets = []
    steps: dict[str, int] = {}
    valid: dict[str, dict[int, tuple[int, int]]] = {}
    for tk, fid in ASSETS:
        v = {w: (obs[w][tk], obs[w + WINDOW_S][tk]) for w in windows if obs[w][tk] and obs[w + WINDOW_S][tk]}
        valid[tk] = v  # type: ignore[assignment]
        fit = [abs(ret_ppb(o, c)) for w, (o, c) in v.items() if w < split_at]
        hold = [abs(ret_ppb(o, c)) for w, (o, c) in v.items() if w >= split_at]
        p95 = pct(fit, 0.95)
        steps[tk] = step_from_p95(p95)
        assets.append({
            "ticker": tk, "lazer_feed_id": fid,
            "windows_attempted": len(windows), "windows_valid": len(v),
            "missing_fraction": round(1 - len(v) / len(windows), 5),
            "enough_samples": len(v) >= MIN_SAMPLES,
            "fit_samples": len(fit), "holdout_samples": len(hold),
            "p50_abs_return_ppb_fit": pct(fit, 0.5), "p95_abs_return_ppb_fit": p95,
            "p95_abs_return_ppb_holdout": pct(hold, 0.95),
            "cell_step_ppb": steps[tk],
        })
        print(f"{tk:5} valid={len(v):5}/{len(windows)} p95_fit={p95:>8} step={steps[tk]:>8}", file=sys.stderr)

    pairs = []
    for (a, _), (b, _) in itertools.combinations(ASSETS, 2):
        shared = sorted(w for w in valid[a].keys() & valid[b].keys() if w >= split_at)
        n = len(shared)
        xs, ys, ra, rb = [], [], [], []
        for w in shared:
            (ao, ac), (bo, bc) = valid[a][w], valid[b][w]
            xs.append(coordinate(ao, ac, steps[a]))
            ys.append(coordinate(bo, bc, steps[b]))
            ra.append(ret_ppb(ao, ac))
            rb.append(ret_ppb(bo, bc))
        by_grid = {}
        for g in GRIDS:
            half = g * U // 2
            ox = sum(abs(x) > half for x in xs)
            oy = sum(abs(y) > half for y in ys)
            comb = sum(abs(x) > half or abs(y) > half for x, y in zip(xs, ys))
            cells = {(cell_index(x, g), cell_index(y, g)) for x, y in zip(xs, ys)}
            cells.discard((None, None))
            reach = {c for c in cells if None not in c}
            centre = sum(cell_index(x, g) == g // 2 and cell_index(y, g) == g // 2 for x, y in zip(xs, ys))
            by_grid[f"{g}x{g}"] = {
                "center_cell_occupancy": round(centre / n, 4),
                "overflow_x": round(ox / n, 4), "overflow_y": round(oy / n, 4),
                "overflow_combined": round(comb / n, 4),
                "reachable_cells": len(reach), "cells": g * g,
            }
        absx = [abs(x) for x in xs]
        absy = [abs(y) for y in ys]
        pairs.append({
            "pair": f"{a}/{b}", "holdout_windows": n,
            "denominator": "holdout windows valid on both axes",
            "return_correlation": round(corr(ra, rb), 4),
            "final_coordinate_cells": {
                "x_p50": round(pct(absx, 0.5) / U, 3), "x_p95": round(pct(absx, 0.95) / U, 3),
                "y_p50": round(pct(absy, 0.5) / U, 3), "y_p95": round(pct(absy, 0.95) / U, 3),
            },
            "grids": by_grid,
        })

    script_sha = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    manifest = {
        "schema": "orbshot.calibration.v2",
        "status": "PROPOSED: certified-feed calibration for a future rules version; engineering evidence, not a performance claim",
        "source": {"provider": "Pyth Pro (Lazer) exact-time price API", "url": URL, "channel": CHANNEL,
                   "properties": ["price", "exponent", "feedUpdateTimestamp"], "freshness_bound_us": MAX_STALENESS_US},
        "period_unix": [start, end], "days": args.days,
        "sampling": {"window_s": WINDOW_S, "run_windows": RUN, "runs": len(runs), "stride_s": stride,
                     "non_overlapping": True, "aligned": "window start divisible by 18 s"},
        "split": {"method": "chronological", "fit_fraction": FIT_FRACTION, "holdout_starts_unix": split_at},
        "method": "step = clamp(ceil(p95_fit(|return_ppb|)/4/1000)*1000, 5000, 2000000); holdout metrics on the shipped 9x9 and on 7x7/11x11 for design evidence",
        "requests": {"timestamps": len(stamps), "failed_after_retries": failed},
        "dataset_sha256": dataset.hexdigest(),
        "script_sha256": script_sha,
        "targets": {"center_cell_occupancy_max": 0.40, "overflow_combined": [0.05, 0.15],
                    "note": "exploratory; not tuned to favour any player or distribution"},
        "not_inferable": "participant tie rates (need real participation, not market replay)",
        "assets": assets,
        "pairs": pairs,
    }
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / "manifest-v2-pyth.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"wrote {path.relative_to(ROOT)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

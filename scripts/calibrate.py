#!/usr/bin/env python3
"""Volatility calibration (PRD §2.4, build plan Step 2).

Replays 7 days of 1-second prices, samples non-overlapping aligned 18 s
windows, and derives cell_step_ppb per asset:

    step = clamp(ceil(p95(|return_ppb|) / 4 / 1000) * 1000, 5_000, 2_000_000)

Then it evaluates every asset pair on the 9x9 grid: center-cell occupancy,
overflow, cross-asset correlation, and the lock-time predictability concern
(players watch the orb until the 12 s lock: how often does the cell under the
orb at lock equal the final cell?).

DRAFT SOURCE: Binance spot 1s klines (USDT quote) from data.binance.vision
are a stand-in for volatility only. Certification must re-run this on Pyth
Pro data for the exact feeds before a rules version is published.

    python3 -I scripts/calibrate.py [--days 7] [--end YYYY-MM-DD]
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import io
import itertools
import json
import math
import subprocess
import sys
import urllib.request
import zipfile
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "fixtures"))
from reference_model import U, coordinate  # noqa: E402  (same math as the program)

CACHE = ROOT / ".cache" / "calibration"
OUT = ROOT / "docs" / "calibration"
ASSETS = [  # (ticker, Lazer feed ID, proxy symbol)
    ("BTC", 1, "BTCUSDT"),
    ("ETH", 2, "ETHUSDT"),
    ("SOL", 6, "SOLUSDT"),
    ("DOGE", 13, "DOGEUSDT"),
    ("XRP", 14, "XRPUSDT"),
    ("BNB", 15, "BNBUSDT"),
]
WINDOW_S, LOCK_S = 18, 12
MIN_SAMPLES = 5_000
E8 = Decimal(10**8)  # store prices as exponent -8 mantissas, like the feeds


def fetch(symbol: str, day: dt.date) -> bytes:
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / f"{symbol}-1s-{day}.zip"
    if not path.exists():
        url = f"https://data.binance.vision/data/spot/daily/klines/{symbol}/1s/{symbol}-1s-{day}.zip"
        with urllib.request.urlopen(url, timeout=120) as r:
            path.write_bytes(r.read())
    return path.read_bytes()


def load_prices(symbol: str, days: list[dt.date]) -> tuple[dict[int, int], str]:
    """unix second t -> close mantissa of the 1 s kline ending at t."""
    prices: dict[int, int] = {}
    h = hashlib.sha256()
    for day in days:
        raw = fetch(symbol, day)
        h.update(raw)
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            name = z.namelist()[0]
            for row in csv.reader(io.TextIOWrapper(z.open(name), "ascii")):
                if not row or not row[0].isdigit():
                    continue
                open_time = int(row[0])
                sec = open_time // 1_000_000 if open_time > 10**14 else open_time // 1000  # µs since 2025
                prices[sec + 1] = int(Decimal(row[4]) * E8)
    return prices, h.hexdigest()


def windows(prices: dict[int, int]) -> dict[int, tuple[int, int, int]]:
    """window start -> (open, lock, close) mantissas, aligned non-overlapping 18 s windows."""
    out = {}
    lo, hi = min(prices), max(prices)
    t = lo + (-lo % WINDOW_S)
    while t + WINDOW_S <= hi:
        p = (prices.get(t), prices.get(t + LOCK_S), prices.get(t + WINDOW_S))
        if all(p):
            out[t] = p  # type: ignore[assignment]
        t += WINDOW_S
    return out


def percentile(sorted_vals: list[int], q: float) -> int:
    k = (len(sorted_vals) - 1) * q
    return sorted_vals[math.ceil(k)]  # conservative: round index up


def step_from_p95(p95: int) -> int:
    return min(max(math.ceil(p95 / 4 / 1000) * 1000, 5_000), 2_000_000)


def nearest_cell(v: int) -> int:
    """Visual cell index on one axis, -4..4, for the lock-predictability metric."""
    c = (abs(v) + U // 2) // U * (1 if v >= 0 else -1)
    return max(-4, min(4, c))


def corr(a: list[int], b: list[int]) -> float:
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((y - mb) ** 2 for y in b)
    return cov / math.sqrt(va * vb) if va and vb else 0.0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--end", help="last full UTC day (default: 2 days ago)")
    args = ap.parse_args()
    end = dt.date.fromisoformat(args.end) if args.end else dt.datetime.now(dt.UTC).date() - dt.timedelta(days=2)
    days = [end - dt.timedelta(days=i) for i in reversed(range(args.days))]

    series: dict[str, dict] = {}
    for ticker, lazer_id, symbol in ASSETS:
        prices, digest = load_prices(symbol, days)
        ws = windows(prices)
        rets = [(c - o) * 10**9 // o if c >= o else -((o - c) * 10**9 // o) for o, _, c in ws.values()]
        p95 = percentile(sorted(abs(r) for r in rets), 0.95)
        step = step_from_p95(p95)
        series[ticker] = {"windows": ws, "rets": rets, "step": step}
        series[ticker]["manifest"] = {
            "ticker": ticker,
            "lazer_feed_id": lazer_id,
            "proxy_symbol": symbol,
            "samples": len(ws),
            "enough_samples": len(ws) >= MIN_SAMPLES,
            "p95_abs_return_ppb": p95,
            "p50_abs_return_ppb": percentile(sorted(abs(r) for r in rets), 0.50),
            "cell_step_ppb": step,
            "input_sha256": digest,
        }
        print(f"{ticker:5} samples={len(ws):6} p95={p95:>9} ppb  step={step:>9} ppb", file=sys.stderr)

    pairs = []
    for a, b in itertools.combinations([t for t, _, _ in ASSETS], 2):
        A, B = series[a], series[b]
        shared = sorted(A["windows"].keys() & B["windows"].keys())  # same window start on both axes
        n = len(shared)
        center = overflow = lock_hit = 0
        remaining = []
        ra, rb = [], []
        for t in shared:
            (ao, al, ac), (bo, bl, bc) = A["windows"][t], B["windows"][t]
            ra.append((ac - ao) * 10**9 // ao)
            rb.append((bc - bo) * 10**9 // bo)
            x, y = coordinate(ao, ac, A["step"]), coordinate(bo, bc, B["step"])
            lx, ly = coordinate(ao, al, A["step"]), coordinate(bo, bl, B["step"])
            center += abs(x) <= U // 2 and abs(y) <= U // 2
            overflow += abs(x) > 9 * U // 2 or abs(y) > 9 * U // 2
            lock_hit += (nearest_cell(lx), nearest_cell(ly)) == (nearest_cell(x), nearest_cell(y))
            remaining.append(abs(x - lx) + abs(y - ly))
        remaining.sort()
        pairs.append({
            "pair": f"{a}/{b}",
            "samples": n,
            "center_cell_occupancy": round(center / n, 4),
            "overflow_fraction": round(overflow / n, 4),
            "return_correlation": round(corr(ra, rb), 4),
            "lock_cell_equals_final_cell": round(lock_hit / n, 4),
            "median_move_after_lock_cells": round(remaining[n // 2] / U, 3),
        })

    sha = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
    manifest = {
        "schema": "orbshot.calibration.v1",
        "status": "DRAFT: proxy data (Binance USDT spot); re-run on Pyth Pro feeds to certify",
        "method": "aligned non-overlapping 18 s windows; step = clamp(ceil(p95/4/1000)*1000, 5000, 2000000)",
        "period_utc": [str(days[0]), str(days[-1])],
        "window_s": WINDOW_S,
        "lock_s": LOCK_S,
        "code_version": sha or "uncommitted",
        "targets": {"overflow_fraction": [0.05, 0.15], "center_cell_occupancy_max": 0.40},
        "assets": [series[t]["manifest"] for t, _, _ in ASSETS],
        "pairs": pairs,
    }
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / "manifest-v1-draft.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"wrote {path.relative_to(ROOT)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Orbshot reference model: the executable spec for scoring, payouts, the
config hash and VRF pair selection (PRD §2.1, §6, §9.1, §10.1).

Independent of the Rust program and the TS SDK. It generates
scoring_vectors.json, which both of those must reproduce exactly.

    python3 reference_model.py           # regenerate scoring_vectors.json
    python3 reference_model.py --check   # fail if the checked-in file differs

Pure integer math only. Python's // floors, so division goes through
trunc_div() to match Rust i128 and TS BigInt (truncate toward zero).
"""
from __future__ import annotations

import hashlib
import json
import struct
import sys
from pathlib import Path

R = 1_000_000_000  # parts per billion return
U = 1_000_000  # micro-cells per cell
GRID = 9
CELLS = GRID * GRID
MAX_PRICE = 10**15
MIN_STEP_PPB = 5_000
MAX_STEP_PPB = 2_000_000
MAX_SHOTS = 2
CONFIG_DOMAIN = b"orbshot:config:v1"
PAIR_DOMAIN = b"orbshot:pair:v1"
VRF_SEED_DOMAIN = b"orbshot:vrf:v1"
PAIR_MAX_ATTEMPTS = 32


class SpecError(Exception):
    """Carries the stable error name from PRD §8.3 (plus InvalidStep)."""


def trunc_div(n: int, d: int) -> int:
    q = abs(n) // abs(d)
    return q if (n >= 0) == (d > 0) else -q


# ---------------------------------------------------------------- scoring


def coordinate(open_: int, close: int, step_ppb: int) -> int:
    if not (0 < open_ <= MAX_PRICE and 0 < close <= MAX_PRICE):
        raise SpecError("InvalidPrice")
    if not (MIN_STEP_PPB <= step_ppb <= MAX_STEP_PPB):
        raise SpecError("InvalidStep")
    delta = close - open_
    if abs(delta) > open_:  # v1 max absolute return 100%
        raise SpecError("InvalidPrice")
    return trunc_div(delta * R * U, open_ * step_ppb)


def cell_center(cell: int) -> tuple[int, int]:
    if not (0 <= cell < CELLS):
        raise SpecError("InvalidCell")
    return ((cell % GRID - 4) * U, (4 - cell // GRID) * U)


def validate_cells(cells: list[int]) -> None:
    """Canonical shot list: 1-2 cells, each 0..80, strictly ascending."""
    if not (1 <= len(cells) <= MAX_SHOTS):
        raise SpecError("InvalidShotCount")
    for c in cells:
        if not (0 <= c < CELLS):
            raise SpecError("InvalidCell")
    if len(cells) == 2:
        if cells[0] == cells[1]:
            raise SpecError("DuplicateCell")
        if cells[0] > cells[1]:
            raise SpecError("InvalidCell")  # not canonical (ascending)


def cell_score(cell: int, x: int, y: int) -> int:
    cx, cy = cell_center(cell)
    return abs(cx - x) + abs(cy - y)


def entry_score(cells: list[int], x: int, y: int) -> int:
    validate_cells(cells)
    return min(cell_score(c, x, y) for c in cells)


# ---------------------------------------------------------------- payouts


def entitlements(n: int, entry: int, valid: list[bool], winners: list[bool]) -> list[int]:
    """PRD §9.1, finalized round. Invalid seat: refund D. Winner: q (+1 for the
    first r winners by ascending seat). Valid non-winner: 0."""
    v = sum(valid)
    w = sum(winners)
    pool = v * entry
    q, r = divmod(pool, w)
    out, seen = [], 0
    for seat in range(n):
        if not valid[seat]:
            out.append(entry)
        elif winners[seat]:
            out.append(q + (1 if seen < r else 0))
            seen += 1
        else:
            out.append(0)
    return out


def settle(case: dict) -> dict:
    """Full round outcome from frozen inputs. Cancels refund every seat D."""
    n = len(case["seats"])
    entry = case["entry_lamports"]
    refund_all = {"entitlements": [entry] * n}
    if n < case.get("min_players", 3):
        return {"status": "cancelled", "cancel_reason": "InsufficientPlayers", **refund_all}
    a, b = case["asset_a"], case["asset_b"]
    try:
        x = coordinate(a["open"], a["close"], a["step_ppb"])
        y = coordinate(b["open"], b["close"], b["step_ppb"])
    except SpecError as e:
        return {"status": "cancelled", "cancel_reason": str(e), **refund_all}

    scores: list[int | None] = []
    for cells in case["seats"]:
        scores.append(None if not cells else entry_score(cells, x, y))
    valid = [s is not None for s in scores]
    valid_count = sum(valid)
    if valid_count < case.get("min_players", 3):
        return {
            "status": "cancelled",
            "cancel_reason": "InsufficientPlayers",
            "x": x,
            "y": y,
            "scores": scores,
            **refund_all,
        }
    best = min(s for s in scores if s is not None)
    winners = [s == best for s in scores]
    ents = entitlements(n, entry, valid, winners)
    assert sum(ents) == n * entry
    return {
        "status": "finalized",
        "x": x,
        "y": y,
        "scores": scores,
        "best_score": best,
        "valid_bitmap": sum(1 << i for i, ok in enumerate(valid) if ok),
        "winner_bitmap": sum(1 << i for i, ok in enumerate(winners) if ok),
        "valid_count": valid_count,
        "winner_count": sum(winners),
        "entitlements": ents,
    }


# ---------------------------------------------------------------- config hash

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58decode(s: str) -> bytes:
    n = 0
    for ch in s:
        n = n * 58 + B58.index(ch)
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    out = b"\x00" * (len(s) - len(s.lstrip("1"))) + raw
    if len(out) != 32:
        raise ValueError(f"not a 32-byte key: {s}")
    return out


def borsh_rules(r: dict) -> bytes:
    """Canonical Borsh layout of Rules; field order is the struct order in
    programs/orbshot/src/rules.rs and packages/sdk/src/rules.ts."""
    out = bytearray()
    out += struct.pack("<I", r["version"])
    out += struct.pack("<I", r["program_version"])
    out += struct.pack("<Q", r["entry_lamports"])
    out += struct.pack("<BB", r["min_players"], r["max_players"])
    for k in ("lobby_timeout_s", "prep_timeout_s", "start_lead_s", "prediction_s", "suspense_s", "settlement_window_s"):
        out += struct.pack("<I", r[k])
    out += struct.pack("<BBB", r["grid_cols"], r["grid_rows"], r["max_shots"])
    out += struct.pack("<H", r["fee_bps"])
    out += struct.pack("<B", r["channel"])
    out += struct.pack("<Q", r["max_staleness_us"])
    out += struct.pack("<H", r["max_conf_bps"])
    out += struct.pack("<Q", r["max_price_mantissa"])
    out += struct.pack("<Q", r["max_abs_return_ppb"])
    out += struct.pack("<I", len(r["assets"]))
    for a in r["assets"]:
        out += struct.pack("<H", a["asset_id"])
        out += a["ticker"].encode("ascii").ljust(8, b"\x00")
        out += struct.pack("<I", a["lazer_feed_id"])
        out += struct.pack("<b", a["exponent"])
        out += struct.pack("<Q", a["cell_step_ppb"])
        out += b58decode(a["er_feed"])
        out += b58decode(a["er_feed_owner"])
        out += struct.pack("<H", a["profile_version"])
    return bytes(out)


def config_hash(r: dict) -> bytes:
    return hashlib.sha256(CONFIG_DOMAIN + borsh_rules(r)).digest()


# ---------------------------------------------------------------- vectors

E8 = 10**8  # exponent -8 mantissa scale
D = 100_000_000  # 0.1 SOL


def price_case(open_: int, pct_ppb: int, step: int) -> dict:
    """open price and close moved by pct_ppb (exact for these inputs)."""
    return {"open": open_, "close": open_ + open_ * pct_ppb // R, "step_ppb": step}


def round_cases() -> list[dict]:
    sol = 150 * E8
    eth = 3000 * E8
    btc = 100_000 * E8
    flat = {"open": sol, "close": sol, "step_ppb": 1_000_000}
    worked_a = price_case(sol, 1_800_000, 1_000_000)  # +0.18%
    worked_b = price_case(eth, -800_000, 1_000_000)  # -0.08%
    return [
        {"name": "PRD §10.2 worked example: [51,60] beats [42,50]", "seats": [[51, 60], [42, 50], [40]],
         "asset_a": worked_a, "asset_b": worked_b},
        {"name": "two wallets both on cell 51 are joint winners", "seats": [[51], [51], [42, 50], [60]],
         "asset_a": worked_a, "asset_b": worked_b},
        {"name": "zero movement: orb at center", "seats": [[40], [41], [30, 50], [0]],
         "asset_a": flat, "asset_b": {"open": eth, "close": eth, "step_ppb": 1_000_000}},
        {"name": "half-cell tie between cells 40 and 41",
         "seats": [[40], [41], [80]], "asset_a": price_case(sol, 500_000, 1_000_000), "asset_b": flat},
        {"name": "negative return truncates toward zero",
         "seats": [[40], [39], [31]],
         "asset_a": {"open": 300_000_000, "close": 299_999_999, "step_ppb": 1_000_000},
         "asset_b": {"open": 700_000_001, "close": 700_000_000, "step_ppb": 5_000}},
        {"name": "unequal scales (BTC 200,000 ppb, SOL 500,000 ppb)",
         "seats": [[42], [33, 43], [49], [22]],
         "asset_a": price_case(btc, 400_000, 200_000), "asset_b": price_case(sol, 750_000, 500_000)},
        {"name": "orb outside grid: no clipping",
         "seats": [[44], [8], [80], [36, 44]],
         "asset_a": price_case(sol, 6_500_000, 1_000_000), "asset_b": price_case(eth, 9_000_000, 1_000_000)},
        {"name": "PRD §9.2: five players, one no-shot, three tied winners",
         "seats": [[41], [39], [], [31], [80]], "asset_a": flat, "asset_b": flat},
        {"name": "PRD §9.2: three joined, one no-shot -> cancel",
         "seats": [[40], [], [41]], "asset_a": flat, "asset_b": flat},
        {"name": "PRD §9.2: all four tie", "seats": [[40], [40], [40], [30, 40]],
         "asset_a": flat, "asset_b": flat},
        {"name": "dust: 7 valid, 3 winners, remainder to lowest seat",
         "seats": [[41], [40], [39], [42], [40], [43], [40]], "asset_a": flat, "asset_b": flat},
        {"name": "fewer than 3 joined -> cancel", "seats": [[40], [41]], "asset_a": flat, "asset_b": flat},
        {"name": "return beyond 100% -> cancel InvalidPrice",
         "seats": [[40], [41], [42]],
         "asset_a": {"open": sol, "close": 2 * sol + 1, "step_ppb": 1_000_000}, "asset_b": flat},
        {"name": "exactly 100% return is accepted",
         "seats": [[44], [40], [8]],
         "asset_a": {"open": 10**14, "close": 2 * 10**14, "step_ppb": 2_000_000}, "asset_b": flat},
        {"name": "20 seats, max price, min step",
         "seats": [[i] for i in range(0, 80, 4)],
         "asset_a": {"open": MAX_PRICE, "close": MAX_PRICE // 2, "step_ppb": MIN_STEP_PPB},
         "asset_b": {"open": MAX_PRICE // 2, "close": MAX_PRICE, "step_ppb": MIN_STEP_PPB}},
    ]


def vrf_caller_seed(round_key: bytes, rules_hash: bytes) -> bytes:
    """PRD §6 / build plan Step 4: VRF caller seed bound to round and rules."""
    return hashlib.sha256(VRF_SEED_DOMAIN + round_key + rules_hash).digest()


def select_pair(round_key: bytes, randomness: bytes, asset_ids: list[int]):
    """PRD §6: uniform unordered pair by SHA-256 rejection sampling.
    Returns (x, y) with the lower asset ID on X, or None if exhausted."""
    n = len(asset_ids)
    if n < 2:
        return None
    m = n * (n - 1) // 2
    limit = ((1 << 64) // m) * m
    for counter in range(PAIR_MAX_ATTEMPTS):
        h = hashlib.sha256(PAIR_DOMAIN + round_key + randomness + struct.pack("<I", counter)).digest()
        word = int.from_bytes(h[:8], "little")
        if word >= limit:
            continue
        idx = word % m
        for i in range(n):
            row = n - 1 - i
            if idx < row:
                return [asset_ids[i], asset_ids[i + 1 + idx]]
            idx -= row
    return None


def pair_cases() -> list[dict]:
    cases = []
    ids6 = [1, 2, 3, 4, 5, 6]
    for k in range(12):
        round_key = hashlib.sha256(b"round" + bytes([k])).digest()
        randomness = hashlib.sha256(b"vrf" + bytes([k])).digest()
        ids = [ids6, [1, 2, 3], [1, 2, 3, 4], [2, 7, 9, 300]][k % 4]
        cases.append({"round_hex": round_key.hex(), "randomness_hex": randomness.hex(), "asset_ids": ids,
                      "expect": select_pair(round_key, randomness, ids)})
    cases.append({"round_hex": "00" * 32, "randomness_hex": "00" * 32, "asset_ids": [1], "expect": None})
    return cases


def try_call(fn, *args):
    try:
        res = fn(*args)
        return {"ok": list(res) if isinstance(res, tuple) else res}
    except SpecError as e:
        return {"error": str(e)}


def example_rules() -> dict:
    owner = "PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd"
    return {
        "version": 1, "program_version": 1, "entry_lamports": D,
        "min_players": 3, "max_players": 20,
        "lobby_timeout_s": 60, "prep_timeout_s": 90, "start_lead_s": 15,
        "prediction_s": 12, "suspense_s": 6, "settlement_window_s": 120,
        "grid_cols": 9, "grid_rows": 9, "max_shots": 2, "fee_bps": 0,
        "channel": 1, "max_staleness_us": 1_000_000, "max_conf_bps": 100,
        "max_price_mantissa": MAX_PRICE, "max_abs_return_ppb": R,
        "assets": [
            {"asset_id": 1, "ticker": "BTC", "lazer_feed_id": 1, "exponent": -8, "cell_step_ppb": 200_000,
             "er_feed": "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr", "er_feed_owner": owner, "profile_version": 1},
            {"asset_id": 2, "ticker": "ETH", "lazer_feed_id": 2, "exponent": -8, "cell_step_ppb": 300_000,
             "er_feed": "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG", "er_feed_owner": owner, "profile_version": 1},
            {"asset_id": 3, "ticker": "SOL", "lazer_feed_id": 6, "exponent": -8, "cell_step_ppb": 500_000,
             "er_feed": "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu", "er_feed_owner": owner, "profile_version": 1},
        ],
    }


def build() -> dict:
    rounds = []
    for c in round_cases():
        c = {"entry_lamports": D, "min_players": 3, **c}
        rounds.append({**c, "expect": settle(c)})
    rules = example_rules()
    rules_v2 = {**rules, "version": 2, "entry_lamports": 50_000_000}
    return {
        "_comment": "Generated by reference_model.py. Do not edit by hand. Example rules are test data, not a deployment manifest.",
        "version": 1,
        "constants": {"R": R, "U": U, "grid": GRID, "max_price": MAX_PRICE,
                      "min_step_ppb": MIN_STEP_PPB, "max_step_ppb": MAX_STEP_PPB, "config_domain": CONFIG_DOMAIN.decode()},
        "coordinate": [
            {"open": o, "close": c, "step_ppb": s, "expect": try_call(coordinate, o, c, s)}
            for (o, c, s) in [
                (150 * E8, 150 * E8, 1_000_000),
                (150 * E8, 150 * E8 + 150 * E8 * 18 // 10_000, 1_000_000),
                (300_000_000, 299_999_999, 1_000_000),
                (300_000_000, 300_000_001, 1_000_000),
                (7, 3, 5_000),
                (10**14, 2 * 10**14, 2_000_000),
                (10**14, 0, 5_000),
                (MAX_PRICE, MAX_PRICE // 2, MIN_STEP_PPB),
                (1, 1, 5_000),
                (0, 1, 1_000_000),
                (1, 0, 1_000_000),
                (MAX_PRICE + 1, MAX_PRICE, 1_000_000),
                (100, 201, 1_000_000),
                (100, 100, 4_999),
                (100, 100, 2_000_001),
            ]
        ],
        "cell_center": [{"cell": c, "expect": try_call(cell_center, c)} for c in (0, 8, 40, 41, 51, 72, 80, 81)],
        "entry_score": [
            {"cells": cells, "x": x, "y": y, "expect": try_call(entry_score, cells, x, y)}
            for (cells, x, y) in [
                ([51, 60], 1_800_000, -800_000),
                ([42, 50], 1_800_000, -800_000),
                ([40, 41], 500_000, 0),
                ([80], 6_500_000, -9_000_000),
                ([], 0, 0),
                ([1, 2, 3], 0, 0),
                ([51, 51], 0, 0),
                ([60, 51], 0, 0),
                ([81], 0, 0),
            ]
        ],
        "entitlements": [
            {"n": n, "entry": e, "valid": v, "winners": w, "expect": entitlements(n, e, v, w)}
            for (n, e, v, w) in [
                (4, D, [True] * 4, [True, False, False, False]),
                (4, D, [True] * 4, [True, True, False, False]),
                (5, D, [True, True, False, True, True], [True, True, False, True, False]),
                (4, D, [True] * 4, [True] * 4),
                (7, D, [True] * 7, [False, True, False, False, True, False, True]),
                (3, 1, [True] * 3, [False, True, True]),
            ]
        ],
        "rounds": rounds,
        "config_hash": [
            {"rules": r, "borsh_hex": borsh_rules(r).hex(), "hash_hex": config_hash(r).hex()}
            for r in (rules, rules_v2)
        ],
        "pair": pair_cases(),
        "vrf_caller_seed": [
            {"round_hex": rk.hex(), "rules_hash_hex": config_hash(r).hex(),
             "expect_hex": vrf_caller_seed(rk, config_hash(r)).hex()}
            for (rk, r) in ((bytes(range(32)), rules), (bytes([255] * 32), rules_v2))
        ],
    }


def main() -> int:
    path = Path(__file__).with_name("scoring_vectors.json")
    text = json.dumps(build(), indent=2) + "\n"
    if "--check" in sys.argv:
        if path.read_text() != text:
            print("scoring_vectors.json is stale: run python3 reference_model.py", file=sys.stderr)
            return 1
        print("scoring_vectors.json matches the reference model")
        return 0
    path.write_text(text)
    print(f"wrote {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

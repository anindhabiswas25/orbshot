#!/usr/bin/env python3
"""ORB-ENG-003 independent reference model (integer-only).

Written directly from the PRD text (§4 ledger, §6.5 mapping) because the
companion `orbshot_mainnet_reference.py` is missing. Not a production
dependency. Implements candidate wire format v1-draft (see
prototypes/ore-map/src/lib.rs) independently in Python and emits golden
vectors that the Rust crate must reproduce byte for byte.

    python3 -I prototypes/reference/mapping_reference.py            # run tests
    python3 -I prototypes/reference/mapping_reference.py --write    # + vectors
"""
import hashlib
import json
import os
import random
import struct
import sys

DOMAIN = b"orbshot:ore-map:v1"
CELLS, TILES, MAX_SEL, NO_CELL, MAX_WORDS = 81, 25, 5, 255, 512


def seed(program_id, genesis, orbshot_round, official_round, rules_hash, vrf):
    for b in (program_id, genesis, rules_hash, vrf):
        assert isinstance(b, bytes) and len(b) == 32
    return hashlib.sha256(
        DOMAIN + program_id + genesis + struct.pack("<Q", orbshot_round)
        + struct.pack("<Q", official_round) + rules_hash + vrf
    ).digest()


def words(s):
    k = 0
    used = 0
    while True:
        block = hashlib.sha256(s + struct.pack("<I", k)).digest()
        k += 1
        for o in range(0, 32, 4):
            if used >= MAX_WORDS:
                return
            used += 1
            yield struct.unpack_from("<I", block, o)[0]


def map_from_seed(s):
    cells = list(range(CELLS))
    w = words(s)
    for i in range(TILES):
        rng = CELLS - i
        limit = ((1 << 32) // rng) * rng
        while True:
            x = next(w, None)
            if x is None:
                return None  # fail closed, never re-seed
            if x < limit:
                j = i + x % rng
                break
        cells[i], cells[j] = cells[j], cells[i]
    return cells[:TILES]


def validate_selection(sel):
    picked = [c for c in sel if c != NO_CELL]
    if len(sel) > MAX_SEL or len(picked) > MAX_SEL:
        raise ValueError("too many")
    if any(c < 0 or c >= CELLS for c in picked):
        raise ValueError("out of range")
    if len(set(picked)) != len(picked):
        raise ValueError("duplicate")
    return len(picked)


def mask(m, sel):
    validate_selection(sel)
    out = 0
    for i, c in enumerate(m):
        if c in sel and c != NO_CELL:
            out |= 1 << i
    return out


# ------------------------------------------------------------------ ledger
def mining_terminal(reserve, per_tile, mask_bits, ret_num, ret_den):
    """A = U + X ; entitlement = U + recovered. Integers only."""
    assert per_tile > 0 and 0 <= reserve <= 5 * per_tile
    tiles = min(bin(mask_bits & 0x1FFFFFF).count("1"), reserve // per_tile)
    x = tiles * per_tile
    u = reserve - x
    recovered = x * ret_num // ret_den
    assert u + x == reserve
    return {"A": reserve, "X": x, "U": u, "recovered": recovered, "entitlement": u + recovered}


def market(n, d, no_shot, winners):
    total = n * d
    pool = total - no_shot * d
    if winners == 0:
        return []
    base, dust = divmod(pool, winners)
    pays = [base + (1 if r < dust else 0) for r in range(winners)]
    assert sum(pays) + no_shot * d == total
    return pays


def tests(n=10_000):
    rnd = random.Random(20261215)
    # mapping: 25 distinct, in range, deterministic
    for _ in range(n):
        args = [rnd.randbytes(32), rnd.randbytes(32), rnd.getrandbits(64), rnd.getrandbits(64), rnd.randbytes(32), rnd.randbytes(32)]
        m = map_from_seed(seed(*args))
        assert m is not None
        assert len(m) == 25 and len(set(m)) == 25 and all(0 <= c < 81 for c in m)
        sel = rnd.sample(range(81), rnd.randint(0, 5)) + [NO_CELL] * 0
        mk = mask(m, sel)
        assert mk < (1 << 25)
        for i in range(25):
            assert ((mk >> i) & 1) == (1 if m[i] in sel else 0)
    # distribution sanity (not a proof): each cell ~ 25/81 of maps
    counts = [0] * 81
    trials = 20_000
    for t in range(trials):
        for c in map_from_seed(hashlib.sha256(struct.pack("<Q", t)).digest()):
            counts[c] += 1
    exp = trials * 25 / 81
    assert all(abs(c - exp) < 6 * (exp ** 0.5) for c in counts), "distribution sanity failed"
    # ledger
    for _ in range(n):
        p = rnd.randint(1, 10**9)
        k = rnd.randint(0, 5)
        mining_terminal(p * k, p, rnd.getrandbits(25), rnd.randint(0, 20000), 10000)
        N = rnd.randint(1, 20)
        ns = rnd.randint(0, N)
        market(N, rnd.randint(1, 10**10), ns, rnd.randint(0, N - ns))
    # rejection
    for i in range(25):
        r = 81 - i
        lim = ((1 << 32) // r) * r
        assert lim % r == 0 and (1 << 32) - lim < r
    for bad in ([1, 1], [81], [0, 1, 2, 3, 4, 5]):
        try:
            validate_selection(bad)
            raise AssertionError("accepted %r" % bad)
        except ValueError:
            pass
    return True


def vectors():
    cases = []
    for k in range(24):
        h = lambda tag: hashlib.sha256(b"vec" + bytes([k]) + tag).digest()
        args = dict(program_id=h(b"p"), genesis_hash=h(b"g"), orbshot_round=k * 1_000_003 + 1,
                    official_round=509_207 + k, rules_hash=h(b"r"), vrf_output=h(b"v"))
        if k == 0:
            args.update(program_id=b"\0" * 32, genesis_hash=b"\0" * 32, rules_hash=b"\0" * 32, vrf_output=b"\0" * 32,
                        orbshot_round=0, official_round=0)
        if k == 1:
            args.update(orbshot_round=2**64 - 1, official_round=2**64 - 1, vrf_output=b"\xff" * 32)
        s = seed(args["program_id"], args["genesis_hash"], args["orbshot_round"], args["official_round"],
                 args["rules_hash"], args["vrf_output"])
        m = map_from_seed(s)
        rnd = random.Random(k)
        sel = rnd.sample(range(81), k % 6)
        # make some selections hit mapped tiles
        if k % 3 == 0 and sel:
            sel[0] = m[k % 25]
            sel = list(dict.fromkeys(sel))
        cases.append({
            **{kk: (vv.hex() if isinstance(vv, bytes) else vv) for kk, vv in args.items()},
            "seed": s.hex(), "map": m, "selection": sel, "mask": mask(m, sel),
        })
    return {"format": "orbshot:ore-map:v1-draft", "note": "candidate; reconcile with the PRD companion reference", "cases": cases}


if __name__ == "__main__":
    tests()
    print("reference tests: ok (10,000 randomized mapping, ledger and market cases)")
    if "--write" in sys.argv:
        out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mapping_vectors.json")
        with open(out, "w") as f:
            json.dump(vectors(), f, indent=1)
        print("wrote", out)

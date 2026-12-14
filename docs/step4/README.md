# Step 4: VRF pair selection, schedule and Pyth settlement evidence

Program `7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh` upgraded on devnet (extend +130,000 bytes, then deploy `5PALTupx5NWUq4VX2p3hAGLhdosErPboBcUdss4f6KNrUEgTAwfdN9bDeMajBTwvmRmyBFsU9LmtvcU4sMq6VtAh`). Deployed bytes equal the committed build: SHA-256 `09eeab5977fa7892b4d0ba7a80edb8406d187821f3662aa7b5d75a924317c483`.

## Instructions

| Instruction | Caller | Effect |
|---|---|---|
| `request_pair` | anyone (keeper pays the VRF fee) | PREPARING, once, before `prep_deadline`. `#[vrf]` CPI to the base queue; `caller_seed = SHA-256("orbshot:vrf:v1" ‖ round ‖ rules_hash)`; callback accounts are the round (w) and its rules (r). |
| `consume_vrf` | VRF program only | `#[vrf_callback]` pins the signer to this program's scoped identity `PDA(["identity", program], VRF)`. No-op unless PREPARING, requested and no pair yet, so late, duplicate or post-cancel callbacks change nothing. Pair by PRD §6 rejection sampling over `asset_id`s, lower ID on X. |
| `schedule_round` | anyone | Pair fixed; `t0 = now + start_lead_s` must be before `prep_deadline`; `t_lock`, `t_end`, `settle_deadline` follow from the rules and never move. |
| `submit_snapshot(message, kind, ed25519_ix_index)` | anyone | Ed25519 ix earlier in the tx + CPI `VerifyMessage` (official verifier, trusted signer). Checks the **signed** channel (`fixed_rate@200ms`), `timestamp == boundary × 10⁶` (t0 for OPEN, t_end for CLOSE), exactly the round's two feeds, every property present, `0 < price ≤ max`, pinned exponent, `conf·10⁴ ≤ price·max_conf_bps`, `0 ≤ boundary − feed_update ≤ max_staleness`. Base clock must have reached the boundary; at `settle_deadline` the timeout wins. |

Evidence is a write-once PDA `[b"evidence", round, kind_u8]` holding feed IDs, prices, exponents, confidences, update times, payload hash, signer, verifier and submitter, mirrored into `Round.open_prices` / `close_prices`. An identical replay succeeds without changing anything. A **conflicting** validly signed payload for the same boundary emits `SnapshotConflict` and keeps the first proof (PRD §5.1 incident path). When both snapshots exist the program fixes the orb `(x, y)` (`OrbSettled`) or, if either return exceeds `max_abs_return_ppb`, cancels the round with all refunds (`InvalidPrice`). The CLOSE snapshot moves the round to SETTLING.

`Round` gained `vrf_requested_at` and `pair_selected_at`, carved out of `reserved`, so the account size and the layout of existing devnet rounds are unchanged.

## Evidence

- **LiteSVM** (`programs/orbshot/tests/step4.rs`, 11 tests) against the real devnet VRF and Pyth verifier binaries (`fixtures/programs`). The Pyth storage account is synthetic and trusts a test key, so the tests sign adversarial payloads themselves:
  - VRF: one request per PREPARING round, none after the deadline; spoofed and deprecated global identities rejected; callback before a request, a duplicate callback, and a late callback after cancel are no-ops.
  - Schedule: needs the pair, fixes times once, refused when t0 would reach the prep deadline.
  - Snapshots: before the boundary (`SnapshotTooEarly`), untrusted signer, tampered byte, substituted message, signature embedded in the Ed25519 ix, missing Ed25519 ix, wrong timestamp, wrong channel, wrong, missing, extra or duplicated feed, stale, future, missing update time, wide or missing confidence, wrong or missing exponent, negative, missing or oversized price, after the settlement deadline, on a cancelled round; replay no-op; conflict kept out; orb matches `math::coordinate`; out-of-bounds return cancels with refunds; a CLOSE snapshot doesn't shield a never-ready round from the `NotReady` cancel.
- **Vectors:** pair selection and VRF caller seed added to `fixtures/reference_model.py`; Rust (`tests/vectors.rs`) and TS (`packages/sdk/test/pair.test.ts`) match.
- **Devnet** (`pnpm --filter @orbshot/scripts devnet-step4`, signatures in [`devnet-step4.json`](devnet-step4.json)), round 3:
  - Real VRF: request → callback in ~4.5 s; pair BTC/ETH (1, 2) recomputed off chain from the on-chain randomness; spoofed callback `ConstraintAddress`; second request `VrfAlreadyRequested`.
  - Real Pyth signed payloads at exactly t0 and t_end accepted. Rejected: tampered byte (Ed25519 precompile, `0x2`), t0 − 1 s and t0 + 200 ms payloads (`WrongTimestamp`), wrong feed (`WrongFeed`). Identical replay left the evidence unchanged.
  - Orb `(-164773, 429438)` micro-cells; the SDK's `coordinate()` gives the same.
  - Round never marked ready (Step 5), so `NotReady` cancel; all three refunded exactly 0.1 SOL; vault closed.
- **Size and compute:** `submit_snapshot` with a two-feed, four-property signed payload (188 bytes) is a 762-byte transaction (limit 1,232) using 43.8k CU (OPEN) and 49.7k CU (CLOSE, which also computes the orb). The staged path isn't needed (build plan Part D risk 3 closed).

## Notes

- Pyth encodes a zero confidence as absent, so a feed reporting exactly zero confidence is rejected. That is conservative and hasn't happened in any sample so far.
- `submit_snapshot` doesn't require `ready`. Evidence for a round that was never ready is harmless, since the round still cancels at t0.
- The 12 s lock and the draft calibration are still open product items (see `docs/calibration`).

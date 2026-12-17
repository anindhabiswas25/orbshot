# SDK contract for Phase 02 (ORB-LAB-001 → UI)

This is the interface the Phase 02 frontend builds against, frozen at code
commit `4923e69`. Everything here was exercised by the live devnet runs in
this directory. Changing any of it needs a schema version bump and a
contract-test update (`packages/contracts/test/contracts.test.ts`,
`packages/sdk/test/v2.market.test.ts`, `services/api/test/v2.market.test.ts`).

## Wire format: market tick `orbshot.market.v2`, `schema_version` 1

* Schemas: `packages/contracts/schemas/ws-v2.schema.json` (`MarketTick`, `MarketAxis`,
  topic pattern `market:[0-9]{1,20}`), `packages/contracts/openapi-v2.json`
  (`Market.latest_tick`, `Readiness`, `GET /v2/health/ready`). Examples:
  `packages/contracts/examples/market-tick.json`.
* Runtime validator: `validateMarketTick(t): string | null` (`@orbshot/sdk/v2`).
  It rejects unknown or missing keys (21 top level, 15 per axis), a coordinate
  without a provisional or chain-confirmed baseline, one axis with a
  coordinate and the other without, and any private field name.
* Ordering: `(epoch, sequence)` per round. `MarketFeed` drops duplicates,
  older sequences and other rounds; a new `epoch` (gateway restart) resets.
* Coordinates are signed micro-cells (1 cell = 1,000,000), X right, Y up,
  centre cell 40. `coordinate = trunc((price − open) · 10^9 · 10^6 / (open · step_ppb))`
  (`coordinateMicro`). Never clipped. Clients must not compute their own
  coordinate from a non-verified open.

| Field | Meaning for the UI |
|---|---|
| `phase` | `PRE_START`, `PICKING` [t0, t12), `LOCKED` [t12, t18), `VERIFYING` (t18 until the close is on chain), `CLOSED`, `CANCELLED` |
| `quality` | `BASELINE_PENDING` (no point), `LIVE`, `INDICATIVE` (skew or confidence), `STALE`, `UNAVAILABLE` (no point), `VERIFYING_RESULT` (frozen at t18), `VERIFIED_CLOSE` (chain values) |
| `baseline.status` | `pending`, `provisional` (signed Pyth t0 update verified by the gateway; label it as provisional), `chain_confirmed` (same payload hash stored on chain), `mismatch` (stop and show an incident) |
| `close` | `null` until the on-chain close evidence; then `chain_confirmed` with payload hash and slot |
| `x`, `y` | asset, feed, exponent, open, price, confidence, step, return, coordinate, source and publish time, slot, receipt time, age |
| `freshness` | `max_age_ms`, `pair_skew_ms`, `stale` |

## Transport

* `GET /v2/stream` (WebSocket): `{"op":"subscribe","topic":"market:<round_id>"}`,
  at most 4 market topics per socket. Latest-only coalescing for slow sockets.
* `GET /v2/rounds/:id/market` → `latest_tick`: the snapshot to take on every
  (re)connect before live ticks.
* `GET /v2/arena` → `active_round` to follow.
* `GET /v2/health/ready` → `ready`, `reasons`, profile, schema, gateway status.
  Show an offline state when it is not ready.
* `MarketStreamClient` (`@orbshot/sdk/v2/market-client`) does all of the above
  (follow, snapshot, subscribe, ordering, reconnect with backoff). The lab
  page, the CLI observer (`orbshot watch-market`) and the test players all
  use it.
* The socket can stay open while the gateway is down: the UI must run its
  own watchdog. The lab page goes `STALE` after 1.5 s without a tick and
  `UNAVAILABLE` (orb withdrawn) after 5 s, and keeps the round clock running
  from `timing.t0/t_lock/t_end` (`services/api/src/lab/client.ts`). The
  gateway applies the same limits to a stopped feed (1 s → `STALE`, 5 s →
  `UNAVAILABLE`).

## Player flow (one wallet approval per entry)

1. SIWS login: `POST /v1/auth/challenge`, `POST /v1/auth/verify` (an
   authentication signature, not a transaction).
2. `POST /v2/queue` (free) or, for the previous round's players after its
   result, `POST /v2/arena/replay`. Heartbeat `POST /v2/queue/heartbeat`.
   Poll `GET /v2/queue/me` or follow the `queue.me` stream for an offer with
   `state: "offered"`. Offers become visible only once the round exists on
   chain, and expire exactly at the on-chain offer deadline (15 s). Join on
   the offer you actually get: the scheduler seats a wallet that waited last
   round first, so a waiting wallet may be seated and a replaying wallet
   wait. An expired offer returns a still-present wallet to the queue (see
   the report's open findings).
3. Generate a session key in the client. `POST /v2/rounds/:id/quote` with
   `offer_id`, `extras: 0`, `rules_hash`, `session_signer`. In the lab
   (market-only binary) `extras > 0` is refused.
4. `POST /v2/tx/join` → an unsigned `join_round` transaction. Check
   `decoded.program`, `decoded.instruction` and the maximum debit, then sign
   once with the wallet and send it. This is the only wallet transaction prompt.
5. Private edits go straight to the MagicBlock PER (never through the API):
   `replace_selection` signed by the session key, with a PER token signed by
   the session key, on [t0, t_lock) of the PER clock. Revisions are previous + 1.
   Errors: `WrongPhase` before t0, `PicksLocked` at or after t12,
   `RevisionConflict`, `SessionInvalid`, `InvalidDelegation` (record not yet
   private: retry briefly).
6. Owner read-back of the private record needs a PER token signed by the
   wallet (the session key may write but cannot read). It is an authentication
   signature, cached across rounds. Measured live: `first_pick_readback_ms`
   p50 115 ms, p95 160 ms (formerly 993 ms); edit to PER acceptance p95 406 ms.
7. Result: `GET /v2/rounds/:id/result`, `/entries` (cells only after reveal),
   `/me`, `/receipt` (market payout or refund components).

## Lab-only and production differences

* The lab profile (`@orbshot/sdk/v2/lab`) exists only in lab-built images. A
  production build prunes it, and an `ORB_PROFILE=lab` setting alone fails at
  import.
* The lab is market-only: no ORE binding, no mining extras, official round =
  binding high-water + 1.
* Rate limits are per IP (`600,20,30` per minute for read, auth, tx). The lab
  raises them because every test client shares one loopback address. A real
  client polling `/v2/queue/me` must stay under 30 requests a minute or use
  the stream.
* Access tokens live 15 minutes; a long session signs in again on a 401.

## Timing the UI can rely on (live devnet, final code)

| Measure | p50 | p95 |
|---|---|---|
| First verified (provisional) point, browser paint after t0 | 296 ms | 627 ms |
| Same point with the baseline accepted on chain | 5.9 s | 9.1 s |
| Private edit, PER acceptance | 239 ms | 406 ms |
| Owner read-back of the first pick | 115 ms | 160 ms |
| Quote (`POST /v2/rounds/:id/quote`) | 2.8 s | 3.0 s |
| Join: wallet-signed `join_round` confirmed | 2.7 s | 3.1 s |

The UI should therefore show the provisional point immediately, labelled
`provisional baseline`, and switch the label when `baseline.status` becomes
`chain_confirmed` (byte-identical in all 55 live rounds; a `mismatch` stops
admission and opens an incident).

# Step 7: API, market gateway, SDK builders and CLI

Exit gate (build plan): three wallets play a complete devnet round through the CLI alone (no frontend), the public API and stream match their contracts with nothing private before close, and the live orb follows the round's certified feeds. **Closes T13 and T22.** Covers the PRD §15 "three wallets via CLI/SDK" acceptance item, including a multi-winner tie and a forced timeout refund.

No program change: the deployed program and IDL are the Step 6 ones.

## Layout

| Path | What |
|---|---|
| `services/api` | Fastify REST + `/v1/stream` WebSocket. `pnpm --filter @orbshot/api start` |
| `services/market-gateway` | Live orb from MagicBlock ER price feeds. `pnpm --filter @orbshot/market-gateway start` |
| `packages/cli` | `orbshot` headless client (`packages/cli/bin/orbshot --help`) |
| `packages/sdk/src/client/` | `@orbshot/sdk/client`: web3 PDAs, unsigned templates (join, claim, cancel_timeout, replace_shots), `inspectTemplate`, TEE auth, own-record read |
| `packages/sdk/src/{market,proof,lifecycle}.ts` | ER feed decoder and quality, proof bundle + `verifyResult`, timeout rule and public status |
| `packages/contracts` | Schemas for config, proof bundle, auth, tx requests, WS events; `openapi.json` regenerated (`pnpm --filter @orbshot/contracts build`) |
| `migrations/0002_api.sql` | VRF randomness and round timestamps, SIWS message bytes, token revocations, `market_latest` |
| `scripts/src/devnet-step7.ts` | The gate |

## API

Reads only the Postgres projection the worker writes, plus its own auth tables. It holds no keys.

- **Routes:** the 18 in `packages/contracts/openapi.json`. Every body is `{data, meta}` or `{error: {code, message, retryable, request_id}}`. Money and u64 values are decimal strings.
- **Auth:** Sign-In with Solana. The challenge text says it authorizes no transaction. The nonce is single use, and the exact issued bytes, wallet, domain and expiry are checked and consumed atomically. Tokens are HS256, last 15 minutes and can be revoked (`/v1/auth/logout`). A token only unlocks `/v1/tx/join`; it never stands in for an on-chain signer.
- **Transaction templates:** unsigned messages built with the SDK. `join` requires a token and is checked against phase, rules hash, roster and lobby deadline. `claim` always pays the entry's own wallet; the request has no recipient field. `cancel-timeout` is offered only when the program's rule (`cancelTimeoutReason`) would accept it. Wallets run `inspectTemplate` before signing.
- **Privacy:** cells are served only after the round is past `t_end` and the record was revealed on base. Nothing reads PER state.
- **Stream** (`/v1/stream`, `ws.schema.json`): a snapshot on subscribe, then a per-round `seq` within an `epoch`. Resubscribing with the same epoch and an `after_seq` still in the buffer replays the gap; anything else gets a fresh snapshot. Other behaviour:
  - Heartbeat every 15 s; a client silent for 45 s is closed.
  - A newer `market.tick` replaces a queued one; no other event is dropped. A client over the queue limit is closed with 1013.
  - Limits on connections per IP, subscriptions and protocol errors.
  - Sources: projection diffs polled every 500 ms, and gateway ticks via `NOTIFY orb_market`.
- **Rate limits:** per IP per minute: reads 600, auth 20, tx 30.

## Market gateway (T13)

It follows `config.active_round` on base and subscribes (`processed`) to the two ER feed accounts the round's rules registry pins for its pair. These are the same asset entries the settlement uses.

- **Per update:** the update is dropped unless the account address and owner are the pinned ones, the layout and discriminator are correct, and the embedded feed id equals the address. Duplicate or older ER slots are dropped.
- **Baseline:** the signed opening prices once the opening snapshot is accepted on base (`baseline_proven`). Before that, a provisional baseline is captured at t0 and the stream reports `BASELINE_PENDING`.
- **Time:** no source timestamp is published (`source_timestamp_us: null`), because the devnet feed's `publish_time` is not maintained. Age is measured from receipt. Quality is `LIVE` with ≤ 1 s age and ≤ 500 ms skew between axes, `DEGRADED` on skew, and `STALE` on age; a stale display freezes. The display phase uses an advisory base clock and never gates anything.
- **Output:** price-only changes at most 10 Hz; quality and phase changes go out at once. At t_end the display freezes and one `ended` tick is published. The result snaps to `round.finalized` x/y, never to a live value.
- **Health:** an alert (`market_stale`) is raised when a round is STALE or UNAVAILABLE for over 2 s and resolved on recovery. After 5 s with no update the gateway resubscribes, then backfills the latest values.

Measured before building it: about 17 updates/s per feed, p95 gap 73 ms, max 172 ms. ER mantissas share the signed Pyth prices' scale (exponent −8).

## CLI

`orbshot config | status | join | shoot | my-shot | watch | result | verify | claim | cancel-timeout | history`, with `--json` on every command.

- **Before signing anything**, the CLI checks that the API reports devnet, this program ID and this IDL hash, and that the RPC's genesis is devnet. Server templates go through `inspectTemplate`; the CLI also checks that the join amount equals the round's entry.
- **`shoot`** builds, signs and sends `replace_shots` itself, to the attested TEE only. The API never sees cells. `--cells` repeats to send revisions 1, 2, 3 in one session. Acceptance is confirmed by reading the owner's own record back. It stops at the 500 ms advisory cutoff before t_lock unless `--force` is given. With `--wait` it waits for the window and retries `InputClosed` before t0.
- **`watch`** reconnects with capped exponential backoff and jitter, and resumes from `epoch` / `after_seq`.
- **`verify`** recomputes the outcome from the proof bundle (`verifyResult`) and exits 1 on any failed check.

## Worker changes

- `KEEPER_AUTO_CLAIM=false`: no `claim_for`; players claim. The vault still closes once nothing is owed.
- `KEEPER_EXECUTE=false`: observe only (track, plan, index; never leases or sends).
- The indexer now records VRF randomness and the created/sealed timestamps.

## Gate: `pnpm --filter @orbshot/scripts devnet-step7`

The worker (`KEEPER_AUTO_CLAIM=false`), API and gateway run as separate processes. Every player action goes through `packages/cli/bin/orbshot`. Result (`devnet-step7.json`), 2026-12-14:

| Check | Result |
|---|---|
| Round 32: 3 CLI joins | join sigs `3Snt3uei…`, `22HNwXPw…`, `324vtxi8…` |
| Private replacements to the TEE | A: [40]→[31,40]; B: [31]→[31,40]; C: [40]→[]→[0,8]. All accepted in order; ack p50 1.25 s, max 1.43 s (CLI send to confirmed own-record read) |
| Privacy while ACTIVE | owner read rev 2 [31,40]; B could not read A's record; API entries `cells: null` ×3 |
| Outcome | close (0.456, 0.971) cells; A and B tie as winners; 0.15 / 0.15 / 0 SOL |
| `orbshot verify` | all 20 checks pass, nothing skipped or incomplete (VRF pair included) |
| CLI claims | A +0.149995 SOL (own fee); B +0.15 SOL exactly (C paid the fee); C refused `NoEntitlement`. The worker sent no claim; it closed the vault once nothing was owed |
| Stream (T22) | 283 messages, all valid `ServerEvent`; 0 shot fields before `round.finalized`; types: snapshot, phase ×7, roster ×2, pair, quality ×2, tick ×267, finalized, claim ×2 |
| Live orb (T13) | axes = round pair (1, 3); 155 live ticks at 8.7 Hz; age p50 31 ms, p95 73 ms; all `LIVE`; baseline proven 10.5 s after t0 |
| Timeout refund (round 33) | worker observe-only; D joins via CLI; `cancel-timeout` refused `NotEligible` early, accepted after the deadline (`InsufficientPlayers`); D refunded exactly 0.1 SOL (E paid the fee) |

Contract tests: `services/api` 19 (every OpenAPI route and status validated against the checked-in `openapi.json`; WS snapshot/replay/resync, protocol errors, per-IP limit, backpressure, no shot fields before close), `services/market-gateway` 7, `packages/cli` 2, worker +1.

## Findings and limits

- **Display vs settled close:** the frozen `ended` tick (ER) differed from the signed Pyth close by +39 / −33 ppb, i.e. 0.13 / 0.11 cells. That is display-only: the result always snaps to the verified close. The UI should present the final move as a snap, not as a jump in the market.
- **Baseline proven late:** the opening snapshot landed 10.5 s after t0, so for most of the 12 s input window the orb runs on the provisional baseline (`BASELINE_PENDING`). Opening-evidence latency is the worker's (Pyth fetch + verify + submit); it can be shortened in a later step.
- **Clock:** the gateway phase and freeze use block time sampled every 5 s (1 s resolution). They are advisory; the program's Clock gates input.
- **Rounds indexed before migration 0002** lacked VRF randomness; the worker's startup re-projection during the gate filled it in (all 8 finalized rounds now have it).
- **Not done here:** `close_shot` (rent reclaim for shot records), which the Step 6 notes planned for this step. It needs a program change and redeploy and is carried over. Also later work: Redis fan-out, object storage for proofs, metrics.

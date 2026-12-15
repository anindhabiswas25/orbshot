# Observability (PRD §14.4)

Each service exposes Prometheus metrics on a **loopback-only** port. The API's public listener never serves `/metrics`.

| Service | Port (env) | Source |
|---|---|---|
| worker | 9464 (`WORKER_METRICS_PORT`) | `services/worker/src/metrics.ts` |
| api | 9465 (`API_METRICS_PORT`) | `services/api/src/metrics.ts` |
| market-gateway | 9466 (`GATEWAY_METRICS_PORT`) | `services/market-gateway/src/metrics.ts` |

Setting a port to `0` disables it. A second worker on the same host (the duplicate-job test) logs `metrics_unavailable` and keeps running.

Run Prometheus with `docker compose --env-file .env -f infra/compose/docker-compose.yml --profile observability up -d prometheus`. It uses host networking and serves its UI on 127.0.0.1:9090. Config: `infra/prometheus/prometheus.yml`. Rules: `infra/prometheus/alerts.yml`, validated with `promtool`: 10 rules.

Labels are route templates, action names, round IDs, close codes and phases. They never contain wallets, IPs, session keys or cells; tests check this for the worker and API.

## Metrics against PRD §14.4

| PRD metric | Metric | Notes |
|---|---|---|
| Round count by phase / cancel reason | `orbshot_rounds{phase,cancel_reason}` | From the indexed projection |
| VRF callback latency | `orbshot_last_round_seconds{stage="vrf"}` | Block times, latest terminal round |
| Delegation readiness latency | `orbshot_last_round_seconds{stage="ready"}` | `roundReady` after `roundScheduled` |
| Terminal outcome after t18 | `orbshot_last_round_seconds{stage="terminal"}` | 13 s in T24 |
| PER shot ack p50/p95/p99 | not a server metric | Measured client-side by the CLI and the T24 gate (p95 886 ms). The PER is not observable from the backend without sending shots. |
| Clock skew / boundary rejection | `orbshot_per_clock_skew_seconds`; `orbshot_action_failures_total` | See the deviations below |
| Live source age / skew | `orbshot_market_tick_age_ms{axis}`, `orbshot_market_quality`, `orbshot_market_seconds_since_publish` | Gateway |
| Exact evidence fetch latency / status | `orbshot_evidence_fetch_seconds{status=ok\|auth\|unavailable}` | Histogram |
| Base settlement / claim confirmation time | `orbshot_tx_confirm_seconds{action}` | Mean send-to-confirmed time over 15 min, per action |
| Vault expected vs actual | `orbshot_vault_discrepancy_lamports{round_id}` | Negative = shortfall; positive = donation surplus (allowed) |
| Pending liability | `orbshot_pending_liability_lamports` | Terminal rounds with an open vault |
| RPC errors / worker retry rate | `orbshot_action_failures_total{action}`, `orbshot_tx_sent_total{action,layer}`, `orbshot_jobs{state}` | |
| Index lag | `orbshot_index_staleness_seconds` | The indexer heartbeats every pass. A slot difference is not a lag signal, because the program cursor only moves when Orbshot transactions arrive. |
| WSS connections, dropped ticks, queue depth | `orbshot_ws_clients`, `orbshot_ws_superseded_ticks_total`, `orbshot_ws_queue_depth_max`, `orbshot_ws_forced_closes_total{code}`, `orbshot_ws_refused_total` | |
| Fee-payer balance | `orbshot_balance_lamports{key=keeper\|sponsor}` | Cached for 15 s |
| HTTP | `orbshot_http_requests_total{route,method,status}`, `orbshot_http_request_seconds{route}` | |

## Alerts

| PRD alert | Rule |
|---|---|
| Any nonzero accounting discrepancy | `AccountingDiscrepancy`: shortfall, or an open `vault_shortfall` / `vault_missing` / `liability_mismatch` alert from the reconciler, which also pauses new rounds |
| Clock drift | `ClockDrift`: 5-minute mean beyond 1.5 s (see deviations) |
| Evidence failure spike | `EvidenceFailureSpike` |
| Expired credentials | `ExpiredCredentials` (`pyth_auth`; proven by the oracle gate) |
| Unresolved round past deadline | `RoundPastDeadline` (overdue rounds or stuck keeper actions) |
| Keeper payer below buffer | `KeeperBalanceLow` (0.2 SOL = `KEEPER_MIN_LAMPORTS`) |
| Stale stream > 2 s | `StreamStale` (active or locked round, no publish or STALE/UNAVAILABLE) |
| DB/chain lag | `IndexLag` |
| Failed health | `ServiceDown` (`up == 0`) |
| Leaked private field | No runtime rule. Every API cell value goes through one function, `publicCells` (`services/api/src/views.ts`). Leaks are covered by T08/T22 contract tests and by the 0-leak checks in the Step 7 and T24 gates over 37,500+ stream messages. |

## Live check (devnet, 2026-12-14)

The worker, API and gateway were run against devnet with Prometheus:
- All three targets were `up`, and all 10 rules evaluated as healthy.
- The worker reported the real round history (9 finalized; cancelled: 22×6007, 6×6013, 3×6014, 6×6034).
- Keeper and sponsor balances, and an index staleness of about 1 s.

The check found and fixed three bugs:
- Round-scoped alerts (`stuck_*`, `stuck_delegation`) never resolved after their round finished, which would have kept `RoundPastDeadline` firing. `finishRounds` now resolves them when the worker is done with a round, including at startup. It resolves operational kinds only (`stuck_*`, `round_past_deadline`, `market_stale`); accounting alerts (`vault_missing`, `vault_shortfall`, `liability_mismatch`) are never auto-resolved, since a finished round is exactly when a missing vault would otherwise go unnoticed.
- A `close_vault` job stayed `pending` forever for a round that finished as its worker stopped. `finishRounds` now retires it.
- Index lag measured in slots grew without bound while the chain was idle. It was replaced by the indexer heartbeat.

The rescan now reads all leftover shot records in batches of 100, instead of one RPC call per finished round per minute.

## Deviations and gaps

- **Clock drift threshold.** Both clocks are whole-second block times, so single samples are 0 or ±1 s. On healthy devnet the 5-minute mean was **+0.71 s**: base `confirmed` trails the tip by 1–2 slots, while ER slots are about 50 ms. The PRD's 500 ms target cannot be resolved this way, so the rule fires at 1.5 s. A sub-second measurement would need the PER's slot timestamps compared at matched commitment.
- **OpenTelemetry tracing: not added.** The services log JSON lines with round IDs and signatures for correlation; spans across worker, RPC and Postgres are not exported. Adding `@opentelemetry/sdk-node` brings a large dependency tree, and it was left for a decision.
- **Dashboards: not built.** Prometheus's own UI and the rules above are the current surface.

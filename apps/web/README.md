# orbshot. web (ORB-UX-001 v2.0)

Player frontend: React 19, TypeScript and Vite 8 in the pnpm workspace (`apps/web`). It uses the
SDK v2 contract frozen in `docs/verification/orb-lab/4923e69c6104/sdk-contract.md`.
Local and devnet only. There is no mainnet signing, no real funds and no public hosting.

## Run

```sh
scripts/lab/lab-local.sh start          # lab API :8090, gateway, worker (devnet, chain-pinned)
pnpm --filter @orbshot/web dev          # http://127.0.0.1:5173  (proxies /v1, /v2, /v2/stream to ORB_WEB_API, default :8090)
pnpm --filter @orbshot/web test         # unit tests (vitest)
pnpm --filter @orbshot/web typecheck
pnpm --filter @orbshot/web build        # dist/ (index.html only; fixtures and test wallet are not bundled)
pnpm --filter @orbshot/web e2e:fixtures # deterministic FIXTURE screenshots, axe, keyboard, layout
pnpm --filter @orbshot/web e2e:live     # real rounds on devnet with isolated harness keys (keys/harness, gitignored)
```

Set `ORB_WEB_EVIDENCE=<dir>` to choose where Playwright writes screenshots and JSON. The browser tests use
the installed Google Chrome (`channel: "chrome"`).

## Network profile

`VITE_ORB_DEPLOYMENT` pins one profile at build time (`src/config/deployments.ts`):

| Profile | Identity shown on every page | Signing |
|---|---|---|
| `devnet-lab` (default) | Devnet · Test SOL · Market only | yes, test SOL |
| `local-combined` | Local test · No monetary value | yes, local validator (wired in step 03) |
| `mainnet-preview` | Mainnet · Private beta · Read only | locked |

At start the app checks `/v2/config` and `/v2/health/ready` (genesis, program id, API profile) and the send RPC's
genesis against the pin. If anything does not match, the app shows "Wrong network" and disables
connecting and signing. No URL parameter or storage can switch the network. A wallet account or chain change
drops the API token, the session key, the PER connections and the queue heartbeat, and restarts the socket.

## Structure

| Layer | Files |
|---|---|
| Wallet | `src/wallet/standard.ts`: Wallet Standard discovery, connect, signMessage, signTransaction; no seed phrase, nothing signs on load |
| Data | `src/data/api.ts` (API v2, in-memory token, idempotency keys), `per.ts` (MagicBlock PER token, edits, owner read-back), `join.ts` (quote and template checks), `controller.ts` (polling, stream, join flow, edit loop), `telemetry.ts` |
| State | `src/state/phase.ts` (phase machine and guards), `picks.ts` (pick reducer), `market.ts` (watchdog, orb view, bounded interpolation) |
| Rendering | `src/components/Board.tsx`: grid of buttons plus a pointer-transparent SVG overlay, orb moved on animation frames |
| Screens | `src/routes/*`, `src/components/Chrome.tsx`, `Receipt.tsx` |

## Routes

`/` landing · `/play` arena · `/rounds/:id` round review · `/rounds/:id/proof` proof · `/activity` receipts ·
`/recovery` · `/status` · `/how-it-works`. Every route supports refresh and deep links. Rounds whose accounts
were closed after settlement (rent sweep) show an explicit "record not available" page. The service only reads
rounds from chain, so their history is not served (see the report).

## Subscriptions and polling

| Source | Use | Rate |
|---|---|---|
| `GET /v2/stream` `market:<round>` (SDK `MarketStreamClient`) | public ticks for the active round; REST snapshot on every reconnect | live |
| `GET /v2/arena` | phase, active round, queue totals, slot, server clock offset | 1 s |
| `GET /v2/rounds/:id` | focused round (live: every arena poll; final: every 5 s; closed rounds: every 30 s) | ≤ 1 s |
| `GET /v2/queue/me` | ticket and offer (signed in) | 2.5 s (≤ 30/min) |
| `POST /v2/queue/heartbeat` | presence while queued | 20 s |
| `GET /v2/rounds/:id/result`, `/entries`, `/receipt` | once final; receipt until every component resolves | 3 s × 20 |
| MagicBlock PER | private edits (session key), owner read-back (wallet token) | on edit |

The client watchdog marks the market `STALE` after 1.5 s without a tick, freezing the orb and showing its age.
After 5 s it is `UNAVAILABLE` and the orb is withdrawn. The round clock keeps running from `t0/t_lock/t_end`.

## Paint marker (for 03)

After an accepted coordinate is drawn, the next animation frame records the paint in three places:

* `performance.mark("orbshot:paint", { detail: { round, seq, epoch } })`
* the board SVG attributes `data-painted-round` and `data-painted-seq`
* `window.__orbshot.paints[]`, entries `{ round, seq, epoch, received_ms, painted_ms, t0_ms }` (wall-clock ms)

`window.__orbshot.snapshot()` also returns the first tick and first paint per round, edit acknowledgements
(revision, signer kind, ack ms, error), stale intervals and frame rate. It holds no keys, tokens or cells.

## Responsive states

* Desktop ≥ 961 px: the board dominates, with a 360 px rail on the right and the action inline.
* Phones ≤ 960 px: the timer and pair sit above the board and the shots below it. The sticky action bar
  respects the safe area. In the offered, waiting, confirming and recovery phases the action comes before
  the board.
* Short landscape: the board and rail sit side by side and the action is not sticky.
* 320 px: no horizontal overflow (tested). Balances and the sign amount hide in the header and button but stay
  in the quote.
* `prefers-reduced-motion`: no interpolation, no trail, no transitions.

## Privacy

Picks live only in memory. They are never written to storage, URLs, telemetry or the API. The
session key is generated per round, bound into the signed grant and lost on refresh. After a refresh the player
can sign a message to read the last accepted revision. Further edits then need one wallet signature each,
and the app never signs anything automatically.

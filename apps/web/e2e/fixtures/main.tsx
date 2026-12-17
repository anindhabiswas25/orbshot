// TEST-ONLY fixture page (visual and component tests). Served by the dev
// server at /e2e/fixtures/?s=<scenario>&path=<route>; never part of the
// production build (vite build only bundles index.html). Every screen shows
// a FIXTURE label. Deterministic data only: the controller is never started,
// so no request leaves the page except the explicit Round/Proof fetches,
// which the fixture tests intercept.
import "../../src/polyfill.ts";
import "@fontsource-variable/inter";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";
import { AppShell } from "../../src/app/App.tsx";
import { Controller, type AppState } from "../../src/data/controller.ts";
import { DEPLOYMENTS, type ProfileId } from "../../src/config/deployments.ts";
import { initialPicks, picksReducer } from "../../src/state/picks.ts";
import type { Phase, PhaseOut } from "../../src/state/phase.ts";
import examples from "../../../../packages/contracts/examples/market-tick.json" with { type: "json" };

const q = new URLSearchParams(location.search);
const scenario = q.get("s") ?? "idle";
const path = q.get("path") ?? "/play";
const profile = (q.get("profile") ?? (scenario.startsWith("combined") ? "local-combined" : "devnet-lab")) as ProfileId;
const dep = DEPLOYMENTS[profile];
const c = new Controller(dep);
const nowS = Math.floor(Date.now() / 1000);
const ME = "DXfozcR3ALp3F1NPf7XifBH8QaYVxv8K6A8V9DTmTUqe";
const OTHER = "3HoWfxUcmdM9h3VVArQnxtqrJ8f4CYGeuUXjL2vE4cQ7";

const config = {
  network: dep.network, genesis_hash: dep.genesis ?? "LocalGenesis1111111111111111111111111111111", program_id: dep.programId, arena: 0,
  admission_signer: "FLPLRteZFDdo7wBXGuxwFd32M6JDTJApziWJK4425vWE", rules_hash: "20bdbc665cab5720aa2434fbb86647df01d3d68569fdb71d6faf96548270a7da",
  rules: { version: 3, entryLamports: "100000000", minPlayers: 2, maxPlayers: 5, maxExtras: 3, offerS: 15, predictionS: 12, suspenseS: 6, setupCapMax: "8000000", extraUnitLamports: "10000000",
    assets: [{ assetId: 1, ticker: "BTC", lazerFeedId: 1, exponent: -8, cellStepPpb: "400000" }, { assetId: 2, ticker: "ETH", lazerFeedId: 2, exponent: -8, cellStepPpb: "500000" }, { assetId: 3, ticker: "SOL", lazerFeedId: 6, exponent: -8, cellStepPpb: "700000" }] },
  pause: { admissions: false, deployments: false }, ore: { program: "oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv", board: "BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi" },
};
const health = { ready: true, reasons: [], genesis_hash: config.genesis_hash, program_id: dep.programId, profile: dep.apiProfile, deployment: dep.marketOnly ? "orb-lab-devnet-harness-v3" : null, elf_sha256: null, chain: true, gateway: { ready: true, age_ms: 400, detail: {} } };

const round = (status: string, p: Record<string, unknown> = {}) => ({
  round_id: "117", status, completed: status === "FINALIZED", official_round_id: "117", rules_hash: config.rules_hash, asset_x: 3, asset_y: 2, entry_count: 3,
  deposited_lamports: "300000000", valid_count: status === "FINALIZED" ? 3 : null, prize_pool_lamports: status === "FINALIZED" ? "300000000" : null, winners: null,
  offer_deadline: String(nowS - 40), prep_deadline: String(nowS + 60), t0: String(nowS - 4), t_lock: String(nowS + 8), t_end: String(nowS + 14), settle_deadline: String(nowS + 200),
  cancel_reason: null, roster: [{ seat: 0, wallet: OTHER }, { seat: 1, wallet: ME }, { seat: 2, wallet: "F7TEoeZrdXncD4kSoZaV6zgpPLVZ1i3STPcdh4ehJx85" }], ...p,
});

function tick(x: string | null, y: string | null, over: Partial<MarketTickV2> = {}): MarketTickV2 {
  const base = examples.live as unknown as MarketTickV2;
  return {
    ...base, round_id: "117", topic: "market:117", sequence: "4242",
    timing: { ...base.timing, t0: String(nowS - 4), t_lock: String(nowS + 8), t_end: String(nowS + 14), server_time_ms: Date.now() },
    x: { ...base.x, asset_id: 3, ticker: "SOL", coordinate: x, return_ppb: x === null ? null : String(BigInt(x) * 7n / 10n) },
    y: { ...base.y, asset_id: 2, ticker: "ETH", coordinate: y, return_ppb: y === null ? null : String(BigInt(y) * 5n / 10n) },
    ...over,
  };
}

const ph = (phase: Phase, role: PhaseOut["role"] = "player", remainingS: number | null = null, detail = ""): PhaseOut => ({ phase, role, roundId: "117", remainingS, detail });
const arena = (p: Record<string, unknown> = {}) => ({ phase: "signing", blocking_reason: null, active_round: null, last_result_round_id: "116", queue: { waiting: 1, offered: 0 }, replay_allowed: false, ...p });
let picks = initialPicks(0);
for (const cell of [31, 50]) picks = picksReducer(picks, { type: "tap", cell, tool: "market" });
picks = picksReducer(picks, { type: "sent", rev: { revision: 3, market: [31, 50], extras: [] } });
picks = picksReducer(picks, { type: "acked", revision: 3 });

const quote = {
  schema: "orbshot.quote.v2", cluster: config.genesis_hash, program_id: dep.programId, round_id: "117", official_round_id: "117", wallet: ME, seat: 1, offer_id: "f1", grant_nonce: "9",
  session_signer: "Sess1111111111111111111111111111111111111111", session_scope: "replace_selection:round", rules_hash: config.rules_hash, market_entry_lamports: "100000000",
  extra_picks: 0, max_mining_cells: 0, mining_cap_lamports: "0", unit_lamports: "0", dust_lamports: "0", setup_cap_lamports: "0", setup_refundable_lamports: "0", orbshot_fee_lamports: "0",
  subtotal_lamports: "100000000", wallet_rent_cap_lamports: "1559040", wallet_network_fee_cap_lamports: "15000", grant_max_debit_lamports: "101559040", max_wallet_debit_lamports: "101574040",
  expires_at_unix_s: String(nowS + 11), deploy_before_slot: "0", mining_policy: "shared-budget-v1", settlement_policy: "v1", timing: { admission_s: 15, picks_s: 12, locked_s: 6 },
  fee_payer: ME, rent_beneficiary: ME, refund_policy: "full-refund-on-cancel; unused-mining-released; no-rollover", quote_hash: "ab".repeat(32),
};
const combinedQuote = { ...quote, extra_picks: 2, max_mining_cells: 4, mining_cap_lamports: "20000000", unit_lamports: "5000000", setup_cap_lamports: "3127440", setup_refundable_lamports: "890880", subtotal_lamports: "123127440", grant_max_debit_lamports: "124686480", max_wallet_debit_lamports: "124701480" };

const base: Partial<AppState> = {
  boot: { status: "ok", problems: [] }, config: config as AppState["config"], health: health as AppState["health"], arena: arena() as AppState["arena"], arenaSlot: "534075123",
  wallet: { address: ME, name: "Test wallet" }, signedIn: true, balance: 259_808_000n, allowlisted: true,
};
const finalResult = { kind: "FINALIZED", best_score: "420000", x: "1180000", y: "-760000", valid: 3, winners: [1], market_paid_lamports: "300000000", mining_deployed_lamports: "0", mining_released_lamports: "0", mining_sol_paid_lamports: "0", ore_paid: "0", winning_square: 0, completed: true, outstanding_seats: [] };
const entries = [
  { seat: 0, wallet: OTHER, deposit_lamports: "100000000", extras: 0, market: [12, 70], score: "2180000" },
  { seat: 1, wallet: ME, deposit_lamports: "100000000", extras: 0, market: [31, 50], score: "420000" },
  { seat: 2, wallet: "F7TEoeZrdXncD4kSoZaV6zgpPLVZ1i3STPcdh4ehJx85", deposit_lamports: "100000000", extras: 0, market: [40], score: "1940000" },
];
const receipt = (market: string, reason: string | null, extra: Partial<NonNullable<AppState["receipt"]>> = {}) => ({
  round_id: "117", wallet: ME, components: [{ component: "market", amount_due: null, amount_paid: market, raw_units: null, reason, signature: "5h3sQ5kB9x1yRk1mC7t2DPrEPLbYzNqWUv2a9nUTXxZbUe7eJxV1u8m6d1t3Qq6hV4vXw2G7yQ1eH6m9sK3rL8f", commitment: "confirmed", resolved: true }],
  chain: { deposit: "100000000", market_paid: market, released: "0", deployed: "0", sol_paid: "0", ore_paid: "0", setup_actual: "0" }, pending: [], ...extra,
});

const scenarios: Record<string, () => void> = {
  idle: () => c.state.set({ ...c.state.value, ...base, wallet: null, signedIn: false, balance: null, arena: arena({ phase: "waiting", queue: { waiting: 1, offered: 0 } }) as AppState["arena"], phase: { ...ph("waiting", "none"), roundId: null, detail: "Waiting for the next round" } }),
  queued: () => c.state.set({ ...c.state.value, ...base, ticket: { state: "waiting", rank: 1, ahead: 0, replay: false, offer: null }, phase: { ...ph("waiting", "none"), roundId: null, detail: "In the free queue. A round starts when two players are ready." } }),
  offered: () => c.state.set({ ...c.state.value, ...base, ticket: { state: "offered", rank: null, ahead: null, replay: false, offer: { offer_id: "f1", round_id: "117", seat: 1, expires_at: new Date((nowS + 11) * 1000).toISOString(), state: "quoted" } }, join: { ...c.state.value.join, stage: "review", roundId: "117", offerId: "f1", quote: quote as never, disclosures: ["A quote reserves no money. The join transaction debits at most max_wallet_debit_lamports.", "If the round is cancelled every entry and unspent reserve is refunded. There is no rollover."] }, phase: ph("offered", "player", 11.4, "Seat 2 offered") }),
  "combined-offered": () => c.state.set({ ...c.state.value, ...base, ticket: { state: "offered", rank: null, ahead: null, replay: false, offer: { offer_id: "f1", round_id: "117", seat: 1, expires_at: new Date((nowS + 11) * 1000).toISOString(), state: "quoted" } }, join: { ...c.state.value.join, stage: "review", extras: 2, roundId: "117", offerId: "f1", quote: combinedQuote as never, disclosures: ["Mining stake is spent only on mapped matches; unused reserve is returned. ORE outcomes are decided by the official ORE program."] }, phase: ph("offered", "player", 11.4) }),
  confirming: () => c.state.set({ ...c.state.value, ...base, round: round("OPEN", { t0: "0" }) as never, join: { ...c.state.value.join, stage: "sent", roundId: "117", sig: "3n7tWJp6Y9AeZf4gT2xQmR8sK1vC5bN6hD3uL9yE2wX7qP4oI8aS1dF6gH9jK2lZ5xC8vB3nM7qW4eR1tY6uI" }, phase: ph("confirming", "player") }),
  preparing: () => c.state.set({ ...c.state.value, ...base, round: round("PREPARING", { t0: "0", asset_x: null, asset_y: null }) as never, session: "active", phase: ph("preparing", "player", null, "Drawing the market pair") }),
  picking: () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks, session: "active", phase: ph("picking", "player", 7.6, "Edit your shots") });
  },
  "picking-empty": () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED", { t_lock: String(nowS + 600), t_end: String(nowS + 606) }) as never, picks: initialPicks(0), session: "active", phase: ph("picking", "player", 9.0) });
  },
  "picking-pending": () => {
    const p2 = picksReducer(picksReducer(picks, { type: "select-replace", group: "market", index: 1 }), { type: "tap", cell: 51, tool: "market" });
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks: picksReducer(p2, { type: "sent", rev: { revision: 4, market: [31, 51], extras: [] } }), session: "active", phase: ph("picking", "player", 5.2) });
  },
  "combined-picking": () => {
    let p = initialPicks(2);
    for (const [cell, tool] of [[31, "market"], [50, "market"], [22, "extra"]] as const) p = picksReducer(p, { type: "tap", cell, tool });
    p = picksReducer(p, { type: "sent", rev: { revision: 2, market: [31, 50], extras: [22] } });
    p = picksReducer(p, { type: "acked", revision: 2 });
    p = picksReducer(p, { type: "tap", cell: 60, tool: "extra" });
    c.market.set({ ...c.market.value, tick: tick("-2310000", "1420000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks: p, session: "active", phase: ph("picking", "player", 6.1) });
  },
  locked: () => {
    c.market.set({ ...c.market.value, tick: tick("1520000", "-410000", { phase: "LOCKED" }), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks, session: "active", phase: ph("locked", "player", 3.3) });
  },
  "lost-edit": () => {
    let p = picksReducer(picksReducer(picks, { type: "select-replace", group: "market", index: 0 }), { type: "tap", cell: 32, tool: "market" });
    p = picksReducer(p, { type: "sent", rev: { revision: 4, market: [32, 50], extras: [] } });
    p = picksReducer(p, { type: "rejected", revision: 4, reason: "Locked at t12: this last edit did not land." });
    c.market.set({ ...c.market.value, tick: tick("1520000", "-410000", { phase: "LOCKED" }), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks: p, session: "active", phase: ph("locked", "player", 5.8) });
  },
  stale: () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: performance.timeOrigin + performance.now() - 2600, watch: "STALE", silentMs: 2600, roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks, session: "active", phase: ph("picking", "player", 4.0) });
  },
  unavailable: () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: 1, watch: "UNAVAILABLE", silentMs: 6200, roundId: "117", socket: "closed" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks, session: "active", phase: ph("picking", "player", 2.0) });
  },
  offboard: () => {
    c.market.set({ ...c.market.value, tick: tick("6240000", "-1100000", { phase: "LOCKED" }), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks, session: "active", phase: ph("locked", "player", 2.4) });
  },
  "session-lost": () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SCHEDULED") as never, picks: initialPicks(0), session: "lost", phase: ph("picking", "player", 6.0) });
  },
  spectator: () => {
    c.market.set({ ...c.market.value, tick: tick("-830000", "2210000"), lastTickAtMs: performance.timeOrigin + performance.now(), watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, wallet: null, signedIn: false, balance: null, round: round("SCHEDULED") as never, phase: ph("picking", "spectator", 6.0) });
  },
  results: () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000", { phase: "CLOSED", quality: "VERIFIED_CLOSE", close: { status: "chain_confirmed", payload_sha256: "cd".repeat(32), evidence_pubkey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", confirmed_slot: "534075100" } }), lastTickAtMs: 1, watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, arena: arena({ phase: "results", replay_allowed: true, last_result_round_id: "117" }) as AppState["arena"], lastRoundPlayed: "117", round: round("FINALIZED", { winners: 1 }) as never, result: finalResult as never, entries: entries as never, receipt: receipt("300000000", null) as never, picks, phase: ph("results", "player", null, "Final") });
  },
  cancelled: () => c.state.set({ ...c.state.value, ...base, arena: arena({ phase: "results", replay_allowed: true, last_result_round_id: "117" }) as AppState["arena"], lastRoundPlayed: "117", round: round("CANCELLED", { cancel_reason: 56, entry_count: 2 }) as never, result: { ...finalResult, kind: "CANCELLED", winners: [], valid: 1, market_paid_lamports: "200000000" } as never, receipt: receipt("100000000", "refund") as never, phase: ph("cancelled", "player") }),
  "combined-mining": () => {
    c.market.set({ ...c.market.value, tick: tick("1180000", "-760000", { phase: "CLOSED", quality: "VERIFIED_CLOSE", close: { status: "chain_confirmed", payload_sha256: "cd".repeat(32), evidence_pubkey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", confirmed_slot: "534075100" } }), lastTickAtMs: 1, watch: "OK", roundId: "117", socket: "open" });
    c.state.set({ ...c.state.value, ...base, round: round("SETTLING") as never, result: { ...finalResult, completed: false, outstanding_seats: [0, 1] } as never, receipt: receipt("300000000", null, { components: [{ component: "market", amount_due: null, amount_paid: "300000000", raw_units: null, reason: null, signature: null, commitment: "confirmed", resolved: true }, { component: "mining_release", amount_due: null, amount_paid: "0", raw_units: null, reason: null, signature: null, commitment: "confirmed", resolved: false }], chain: { deposit: "123127440", market_paid: "300000000", released: "0", deployed: "10000000", sol_paid: "0", ore_paid: "0", setup_actual: "2236560" }, pending: ["checkpoint", "settle_mining_sol"] }) as never, picks, phase: ph("mining", "player", null, "Waiting for the official result") });
  },
  "combined-settled": () => c.state.set({ ...c.state.value, ...base, arena: arena({ phase: "results", replay_allowed: true, last_result_round_id: "117" }) as AppState["arena"], lastRoundPlayed: "117", round: round("FINALIZED") as never, result: { ...finalResult, mining_deployed_lamports: "35000000", mining_released_lamports: "55000000", mining_sol_paid_lamports: "21400000", ore_paid: "53000000000" } as never, entries: entries as never, receipt: receipt("300000000", null, { components: ["market", "mining_release", "mining_sol", "ore"].map((k) => ({ component: k, amount_due: null, amount_paid: "1", raw_units: null, reason: null, signature: null, commitment: "finalized", resolved: true })), chain: { deposit: "123127440", market_paid: "300000000", released: "10000000", deployed: "10000000", sol_paid: "8100000", ore_paid: "21000000000", setup_actual: "2236560" } }) as never, phase: ph("results", "player") }),
  recovery: () => c.state.set({ ...c.state.value, ...base, arena: arena({ blocking_reason: "RECOVERY" }) as AppState["arena"], round: round("SETTLING") as never, phase: ph("recovery", "player", null, "RECOVERY") }),
  "wrong-network": () => c.state.set({ ...c.state.value, ...base, wallet: null, signedIn: false, boot: { status: "mismatch", problems: ["API genesis 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d is not the pinned devnet genesis"] }, phase: { ...ph("waiting", "none"), roundId: null } }),
};
(scenarios[scenario] ?? scenarios.idle!)();

const label = document.createElement("div");
label.className = "fixture-label";
label.textContent = `FIXTURE · ${scenario}`;
document.body.appendChild(label);

createRoot(document.getElementById("root")!).render(<AppShell controller={c} router={(children) => <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>} />);

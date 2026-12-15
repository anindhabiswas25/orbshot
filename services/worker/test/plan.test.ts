import assert from "node:assert/strict";
import { test } from "node:test";
import { planGlobal, planRound, type Action, type RoundView, type SeatView } from "../src/plan.ts";

const T0 = 1_000_000;
const seat = (i: number, o: Partial<SeatView> = {}): SeatView => ({
  seat: i,
  wallet: `w${i}`,
  shot: "missing",
  armed: false,
  sealed: false,
  permission: null,
  claimed: false,
  entitlement: 0n,
  ...o,
});
const view = (o: Partial<RoundView> = {}): RoundView => ({
  pubkey: "R",
  roundId: 1n,
  phase: "open",
  entryCount: 3,
  minPlayers: 3,
  maxPlayers: 20,
  lobbyDeadline: T0 - 100,
  prepDeadline: T0 - 10,
  t0: T0,
  tLock: T0 + 12,
  tEnd: T0 + 18,
  settleDeadline: T0 + 138,
  ready: false,
  vrfRequested: false,
  pairSelected: false,
  shotBitmap: 0,
  delegatedBitmap: 0,
  registeredBitmap: 0,
  scoredBitmap: 0,
  openSnapshot: false,
  closeSnapshot: false,
  outstanding: 300n,
  vaultExists: true,
  seats: [seat(0), seat(1), seat(2)],
  ...o,
});
const kinds = (as: Action[]) => as.map((a) => (a.seat === undefined ? a.kind : `${a.kind}:${a.seat}`)).sort();
const at = (base: number, per: number | null = base) => ({ base, per });

test("global: create only when idle, unpaused and enabled", () => {
  assert.deepEqual(planGlobal(null, null, true), [{ kind: "create_round" }]);
  assert.deepEqual(planGlobal("R", null, true), []);
  assert.deepEqual(planGlobal(null, "pyth_auth", true), []);
  assert.deepEqual(planGlobal(null, null, false), []);
});

test("open: seal at the deadline or when full, not before", () => {
  const v = view({ lobbyDeadline: T0 });
  assert.deepEqual(kinds(planRound(v, at(T0 - 1))), []);
  assert.deepEqual(kinds(planRound(v, at(T0))), ["seal_lobby"]);
  assert.deepEqual(kinds(planRound({ ...v, entryCount: 20 }, at(T0 - 30))), ["seal_lobby"]);
});

test("preparing: VRF, blank records, then schedule; timeout wins", () => {
  const p = view({ phase: "preparing", prepDeadline: T0 + 60 });
  assert.deepEqual(kinds(planRound(p, at(T0))), ["init_shot:0", "init_shot:1", "init_shot:2", "request_pair"]);
  const shots = { ...p, vrfRequested: true, shotBitmap: 0b111, seats: p.seats.map((s) => ({ ...s, shot: "base" as const })) };
  assert.deepEqual(kinds(planRound(shots, at(T0))), [], "waits for the VRF callback");
  assert.deepEqual(kinds(planRound({ ...shots, pairSelected: true }, at(T0))), ["schedule_round"]);
  assert.deepEqual(kinds(planRound({ ...shots, pairSelected: true }, at(T0 + 60))), ["cancel_timeout"]);
});

test("scheduled before t0: delegate, verify, permissions", () => {
  const s = view({
    phase: "scheduled",
    seats: [
      seat(0, { shot: "base" }),
      seat(1, { shot: "delegated", armed: true, permission: false }),
      seat(2, { shot: "delegated", armed: true, permission: true }),
    ],
    delegatedBitmap: 0b100,
  });
  const a = planRound(s, at(T0 - 5));
  assert.deepEqual(kinds(a), ["delegate_shot:0", "init_permission:1", "mark_ready:0"]);
  assert.deepEqual(a.find((x) => x.kind === "mark_ready")!.seats, [1]);
  // Unknown permission state (TEE unreachable) does not schedule writes blindly.
  const unknown = { ...s, seats: s.seats.map((x) => ({ ...x, permission: null })) };
  assert.ok(!kinds(planRound(unknown, at(T0 - 5, null))).some((k) => k.startsWith("init_permission")));
});

test("not ready at t0 cancels; delegated records still come back after t_end", () => {
  const s = view({ phase: "scheduled", seats: [seat(0, { shot: "delegated", armed: true }), seat(1, { shot: "base" }), seat(2)] });
  assert.deepEqual(kinds(planRound(s, at(T0))), ["cancel_timeout"]);
  const c = { ...s, phase: "cancelled" as const, seats: s.seats.map((x) => ({ ...x, entitlement: 100n })) };
  // Seat 1's record never left base: its rent is reclaimed at once.
  assert.deepEqual(kinds(planRound(c, at(T0 + 5, T0 + 5))), ["claim_for:0", "claim_for:1", "claim_for:2", "close_shot:1"]);
  assert.deepEqual(kinds(planRound(c, at(T0 + 18, T0 + 18))), ["claim_for:0", "claim_for:1", "claim_for:2", "close_shot:1", "seal_and_return:0"]);
});

test("ready round: open evidence at t0, seal by the PER clock, close evidence at t_end", () => {
  const d = (i: number) => seat(i, { shot: "delegated", armed: true, permission: true });
  const s = view({ phase: "scheduled", ready: true, delegatedBitmap: 0b111, seats: [d(0), d(1), d(2)] });
  assert.deepEqual(kinds(planRound(s, at(T0 - 1))), []);
  assert.deepEqual(kinds(planRound(s, at(T0))), ["submit_open"]);
  // Base past t_end but the PER clock isn't: no seal yet.
  assert.deepEqual(kinds(planRound({ ...s, openSnapshot: true }, at(T0 + 18, T0 + 17))), ["submit_close"]);
  assert.deepEqual(kinds(planRound({ ...s, openSnapshot: true }, at(T0 + 18, T0 + 18))), [
    "seal_and_return:0",
    "seal_and_return:1",
    "seal_and_return:2",
    "submit_close",
  ]);
  // The processed Clock reaches t0 before the confirmed block time does:
  // evidence goes out on it (the program's own clock guard is the authority).
  assert.deepEqual(kinds(planRound(s, { ...at(T0 - 2), baseProcessed: T0 })), ["submit_open"]);
  assert.deepEqual(kinds(planRound(s, { ...at(T0 - 2), baseProcessed: T0 - 1 })), []);
  // It never delays anything the confirmed time already allows.
  assert.deepEqual(kinds(planRound(s, { ...at(T0), baseProcessed: T0 - 3 })), ["submit_open"]);
  // Planned at the wall-clock boundary (the job waits for the base Clock itself).
  assert.deepEqual(kinds(planRound(s, { ...at(T0 - 2), wall: T0 + 0.2 })), ["submit_open"]);
  assert.deepEqual(kinds(planRound(s, { ...at(T0 - 2), wall: T0 - 0.2 })), []);
});

test("settling: reveal returned records, score once the orb exists, then finalize", () => {
  const b = (i: number) => seat(i, { shot: "base", armed: true, sealed: true });
  const s = view({ phase: "settling", ready: true, openSnapshot: true, closeSnapshot: true, seats: [b(0), b(1), b(2)] });
  assert.deepEqual(kinds(planRound(s, at(T0 + 20))), ["register_reveal:0", "register_reveal:1", "register_reveal:2"]);
  const reg = { ...s, registeredBitmap: 0b111, scoredBitmap: 0b001 };
  assert.deepEqual(kinds(planRound(reg, at(T0 + 20))), ["score_entry:1", "score_entry:2"]);
  assert.deepEqual(kinds(planRound({ ...reg, scoredBitmap: 0b111 }, at(T0 + 20))), ["finalize_round"]);
  // A record still in the PER is not revealable; at the deadline the timeout wins.
  const one = { ...s, seats: [b(0), seat(1, { shot: "delegated", armed: true }), b(2)] };
  assert.ok(!kinds(planRound(one, at(T0 + 20, null))).includes("register_reveal:1"));
  assert.deepEqual(kinds(planRound(reg, at(T0 + 138))), ["cancel_timeout"]);
});

test("terminal: claims for owed unclaimed seats, then close the vault", () => {
  const f = view({
    phase: "finalized",
    outstanding: 150n,
    seats: [seat(0, { entitlement: 150n }), seat(1, { entitlement: 150n, claimed: true }), seat(2, { entitlement: 0n })],
  });
  assert.deepEqual(kinds(planRound(f, at(T0 + 30))), ["claim_for:0"]);
  assert.deepEqual(kinds(planRound({ ...f, outstanding: 0n, seats: f.seats.map((s) => ({ ...s, claimed: s.entitlement > 0n })) }, at(T0 + 30))), [
    "close_vault",
  ]);
  assert.deepEqual(kinds(planRound({ ...f, vaultExists: false }, at(T0 + 30))), []);
});

test("terminal with autoClaim off: players claim; the vault still closes once nothing is owed", () => {
  const off = { autoClaim: false };
  const f = view({ phase: "finalized", outstanding: 150n, seats: [seat(0, { entitlement: 150n }), seat(1), seat(2)] });
  assert.deepEqual(kinds(planRound(f, at(T0 + 30), off)), []);
  const paid = { ...f, outstanding: 0n, seats: f.seats.map((s) => ({ ...s, claimed: s.entitlement > 0n })) };
  assert.deepEqual(kinds(planRound(paid, at(T0 + 30), off)), ["close_vault"]);
});

test("planning is a pure function of state: same input, same plan", () => {
  const v = view({ phase: "preparing", prepDeadline: T0 + 60 });
  assert.deepEqual(planRound(v, at(T0)), planRound(structuredClone(v), at(T0)));
});

test("terminal: reclaim rent of records back on base, never of delegated ones", () => {
  const f = view({
    phase: "finalized",
    outstanding: 0n,
    vaultExists: false,
    seats: [seat(0, { shot: "base", sealed: true }), seat(1, { shot: "delegated", sealed: true }), seat(2)],
  });
  assert.deepEqual(kinds(planRound(f, at(T0 + 30, null))), ["close_shot:0"]);
  assert.deepEqual(kinds(planRound(f, at(T0 + 30, T0 + 30))), ["close_shot:0", "seal_and_return:1"]);
});

test("mark_ready for 20 seats splits into fixed groups that fit one transaction", () => {
  const d = (i: number) => seat(i, { shot: "delegated", armed: true, permission: true });
  const all = Array.from({ length: 20 }, (_, i) => d(i));
  const s = view({ phase: "scheduled", entryCount: 20, seats: all, delegatedBitmap: 0 });
  const groups = planRound(s, at(T0 - 5)).filter((a) => a.kind === "mark_ready");
  assert.deepEqual(groups.map((g) => [g.seat, g.seats]), [
    [0, [0, 1, 2, 3, 4, 5, 6, 7]],
    [8, [8, 9, 10, 11, 12, 13, 14, 15]],
    [16, [16, 17, 18, 19]],
  ]);
  // Verified seats drop out without changing the other groups' identity.
  const partly = planRound({ ...s, delegatedBitmap: 0xff | (1 << 9) }, at(T0 - 5)).filter((a) => a.kind === "mark_ready");
  assert.deepEqual(partly.map((g) => [g.seat, g.seats]), [
    [8, [8, 10, 11, 12, 13, 14, 15]],
    [16, [16, 17, 18, 19]],
  ]);
});

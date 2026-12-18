import { describe, expect, it } from "vitest";
import { canEdit, canQueue, canReplay, canSignJoin, derivePhase, type PhaseInput, type RoundView } from "../src/state/phase.ts";

const W = "Wallet1111111111111111111111111111111111111";
const round = (p: Partial<RoundView> = {}): RoundView => ({
  round_id: "7", status: "SCHEDULED", completed: false, t0: "1000", t_lock: "1012", t_end: "1018", settle_deadline: "1200",
  entry_count: 2, roster: [{ seat: 0, wallet: W }, { seat: 1, wallet: "Other" }], asset_x: 1, asset_y: 2, ...p,
});
const base = (p: Partial<PhaseInput> = {}): PhaseInput => ({
  marketOnly: true, wallet: W, arena: { phase: "signing", blocking_reason: null, active_round: null, last_result_round_id: null, queue: { waiting: 0, offered: 0 }, replay_allowed: false },
  ticket: null, join: { stage: "idle", roundId: null }, round: null, nowS: 990, closeVerified: false, outstanding: null, miningStarted: false, ...p,
});

describe("phase machine (ORB-UX-001 §4)", () => {
  it("waiting without a round, with queue detail", () => {
    expect(derivePhase(base()).phase).toBe("waiting");
    expect(derivePhase(base({ ticket: { state: "waiting", rank: 2, ahead: 1, replay: false, offer: null } })).detail).toMatch(/position 2/);
  });

  it("offered with the server deadline; expired offers fall back to waiting", () => {
    const offer = { offer_id: "o", round_id: "7", seat: 1, expires_at: new Date(1005_000).toISOString(), state: "offered" };
    const p = derivePhase(base({ ticket: { state: "offered", rank: null, ahead: null, replay: false, offer }, nowS: 1000 }));
    expect(p.phase).toBe("offered");
    expect(p.remainingS).toBeCloseTo(5);
    expect(derivePhase(base({ ticket: { state: "offered", rank: null, ahead: null, replay: false, offer }, nowS: 1006 })).phase).toBe("waiting");
  });

  it("an offer for an OPEN round shows as offered, not spectating", () => {
    const offer = { offer_id: "o", round_id: "7", seat: 2, expires_at: new Date(1005_000).toISOString(), state: "offered" };
    const p = derivePhase(base({ round: round({ status: "OPEN", t0: "0", roster: [{ seat: 0, wallet: "Other" }] }), ticket: { state: "offered", rank: null, ahead: null, replay: false, offer }, nowS: 1000 }));
    expect(p.phase).toBe("offered");
    expect(p.role).toBe("player");
  });

  it("confirming while a join is in flight; never re-offers meanwhile", () => {
    const offer = { offer_id: "o", round_id: "7", seat: 1, expires_at: new Date(1005_000).toISOString(), state: "signed" };
    expect(derivePhase(base({ join: { stage: "sent", roundId: "7" }, ticket: { state: "offered", rank: null, ahead: null, replay: false, offer }, nowS: 1000 })).phase).toBe("confirming");
  });

  it("preparing → picking [t0, t12) → locked [t12, t18) → verifying → settling → results", () => {
    const r = round();
    expect(derivePhase(base({ round: round({ status: "PREPARING", t0: "0" }) })).phase).toBe("preparing");
    expect(derivePhase(base({ round: r, nowS: 995 })).phase).toBe("preparing");
    const pick = derivePhase(base({ round: r, nowS: 1000 }));
    expect(pick.phase).toBe("picking");
    expect(pick.remainingS).toBe(12);
    expect(derivePhase(base({ round: r, nowS: 1011.99 })).phase).toBe("picking");
    expect(derivePhase(base({ round: r, nowS: 1012 })).phase).toBe("locked"); // exactly t12 is locked
    expect(derivePhase(base({ round: r, nowS: 1018 })).phase).toBe("verifying");
    expect(derivePhase(base({ round: r, nowS: 1020, closeVerified: true })).phase).toBe("settling");
    expect(derivePhase(base({ round: round({ status: "FINALIZED" }), nowS: 1030, closeVerified: true })).phase).toBe("results");
    expect(derivePhase(base({ round: round({ status: "CANCELLED" }), nowS: 1030 })).phase).toBe("cancelled");
  });

  it("combined mode waits for every seat to clear before results", () => {
    const fin = round({ status: "FINALIZED" });
    expect(derivePhase(base({ marketOnly: false, round: fin, nowS: 1030, closeVerified: true, outstanding: 2 })).phase).toBe("settling");
    expect(derivePhase(base({ marketOnly: false, round: fin, nowS: 1030, closeVerified: true, outstanding: 0 })).phase).toBe("results");
    // Result not served yet: unknown is not zero (Track B: results flashed before seats cleared).
    expect(derivePhase(base({ marketOnly: false, round: fin, nowS: 1030, closeVerified: true, outstanding: null })).phase).toBe("settling");
    expect(derivePhase(base({ marketOnly: false, round: round({ status: "SETTLING" }), nowS: 1030, closeVerified: true, miningStarted: true })).phase).toBe("mining");
  });

  it("spectators see the live phase but are not players", () => {
    const p = derivePhase(base({ wallet: null, round: round(), nowS: 1003 }));
    expect(p.phase).toBe("picking");
    expect(p.role).toBe("spectator");
    expect(canEdit(p.phase, p.role, 1003, 1012)).toBe(false);
  });

  it("recovery overrides when the arena reports it", () => {
    const a = { ...base().arena!, blocking_reason: "RECOVERY" };
    expect(derivePhase(base({ arena: a, round: round(), nowS: 1003 })).phase).toBe("recovery");
  });

  it("guards", () => {
    expect(canEdit("picking", "player", 1011.9, 1012)).toBe(true);
    expect(canEdit("picking", "player", 1012, 1012)).toBe(false);
    expect(canSignJoin("offered", "review", true)).toBe(true);
    expect(canSignJoin("offered", "signing", true)).toBe(false);
    expect(canSignJoin("offered", "review", false)).toBe(false); // mainnet preview
    expect(canQueue("waiting", true, null)).toBe(true);
    expect(canQueue("waiting", true, "waiting")).toBe(false);
    expect(canReplay("results", { ...base().arena!, replay_allowed: true })).toBe(true);
    expect(canReplay("settling", { ...base().arena!, replay_allowed: true })).toBe(false);
  });
});

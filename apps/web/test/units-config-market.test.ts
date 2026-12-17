import { describe, expect, it } from "vitest";
import { lamports, price, returnPct, signedSol, sol, tokenUnits } from "../src/lib/units.ts";
import { checkApiIdentity, DEPLOYMENTS, selectDeployment } from "../src/config/deployments.ts";
import { interpolate, orbView, watchdog } from "../src/state/market.ts";
import type { MarketTickV2 } from "@orbshot/sdk/v2/market";
import examples from "../../../packages/contracts/examples/market-tick.json" with { type: "json" };

describe("exact amounts", () => {
  it("formats lamports exactly", () => {
    expect(sol(100_000_000n)).toBe("0.10");
    expect(sol("133333334")).toBe("0.133333334");
    expect(sol(1n)).toBe("0.000000001");
    expect(sol(-250_000_000n)).toBe("−0.25");
    expect(signedSol(33_333_334n)).toBe("+0.033333334");
    expect(signedSol(0n)).toBe("±0.00");
    expect(lamports(101515000n)).toBe("101,515,000");
    expect(tokenUnits("123450000000", 11)).toBe("1.2345");
    expect(() => sol(0.1 as unknown as number)).toThrow();
  });
  it("formats returns and prices exactly", () => {
    expect(returnPct("1234567")).toBe("+0.1234%");
    expect(returnPct("-10000000")).toBe("−1.0000%");
    expect(returnPct("0")).toBe("±0.0000%");
    expect(price("9876543210000", -8)).toBe("98,765.4321");
  });
});

describe("pinned deployment", () => {
  it("defaults to the devnet lab and rejects unknown profiles", () => {
    expect(selectDeployment(undefined).id).toBe("devnet-lab");
    expect(() => selectDeployment("mainnet")).toThrow();
    expect(DEPLOYMENTS["mainnet-preview"].signing).toBe(false);
    expect(DEPLOYMENTS["devnet-lab"].marketOnly).toBe(true);
  });
  it("blocks a mismatching API", () => {
    const d = DEPLOYMENTS["devnet-lab"];
    const ok = { genesis_hash: d.genesis!, program_id: d.programId, network: "devnet" };
    expect(checkApiIdentity(d, ok, { ...ok, profile: "lab" })).toEqual([]);
    expect(checkApiIdentity(d, { ...ok, genesis_hash: DEPLOYMENTS["mainnet-preview"].genesis! }, null).join()).toMatch(/genesis/);
    expect(checkApiIdentity(d, { ...ok, program_id: "11111111111111111111111111111111" }, null).join()).toMatch(/program/);
    expect(checkApiIdentity(d, ok, { ...ok, profile: "production" }).join()).toMatch(/profile/);
  });
});

describe("market view", () => {
  const t = examples.live as unknown as MarketTickV2;
  it("draws only received, baseline-backed points", () => {
    const v = orbView(t, "OK", 0);
    expect(v.show).toBe(true);
    expect(v.mode).toBe("live");
    expect(orbView(examples.baseline_pending as unknown as MarketTickV2, "OK", 0).show).toBe(false);
    expect(orbView(examples.verified_close as unknown as MarketTickV2, "OK", 0).mode).toBe("verified");
    const noBase: MarketTickV2 = { ...t, x: { ...t.x, coordinate: null }, y: { ...t.y, coordinate: null }, baseline: { ...t.baseline, status: "pending" } };
    expect(orbView(noBase, "OK", 0).show).toBe(false);
    expect(orbView({ ...t, baseline: { ...t.baseline, status: "mismatch" } }, "OK", 0).incident).toBe(true);
  });
  it("freezes when stale and withdraws when unavailable", () => {
    expect(orbView(t, "STALE", 2000).mode).toBe("stale");
    expect(orbView(t, "UNAVAILABLE", 6000).show).toBe(false);
  });
  it("watchdog: 1.5 s stale, 5 s unavailable, none after close", () => {
    const live = { ...t, phase: "PICKING" as const, quality: "LIVE" as const, close: null };
    expect(watchdog(live, 1000, 2400).watch).toBe("OK");
    expect(watchdog(live, 1000, 2600).watch).toBe("STALE");
    expect(watchdog(live, 1000, 6100).watch).toBe("UNAVAILABLE");
    expect(watchdog({ ...live, phase: "CLOSED" }, 1000, 60000).watch).toBe("OK");
  });
  it("interpolates between known points only, never past the newest", () => {
    expect(interpolate({ x: 0, y: 0 }, { x: 10, y: 20 }, 60, 120)).toEqual({ x: 5, y: 10 });
    expect(interpolate({ x: 0, y: 0 }, { x: 10, y: 20 }, 500, 120)).toEqual({ x: 10, y: 20 });
    expect(interpolate(null, { x: 10, y: 20 }, 0, 120)).toEqual({ x: 10, y: 20 });
  });
});

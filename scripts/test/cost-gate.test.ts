// A23 cost gate: $19.99 / $20.00 / $20.01, round-up, missing/stale/future
// price, changed ELF, rent drift, setup, extra payers and retries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { centsToUsd, decide, lamportsToCentsUp, maxElfUnder, parseUsdMicros, type GateInput, type Rehearsal } from "../src/cost-gate.ts";

const SHA = "ab".repeat(32);
const NOW = new Date("2026-12-16T12:00:00Z");
const reh = (finalSpent: number, txs = 0): Rehearsal => ({
  elf_bytes: 133_824, elf_sha256: SHA, lamports_per_byte: 2575,
  transactions: { count: txs, total_fees: txs * 5000 }, capital: { final_spent: finalSpent, peak_drawdown: finalSpent, conserved: true },
});
// $100/SOL: 1 cent = 100,000 lamports. No priority/retries/setup unless a test adds them.
const base = (finalSpent: number, o: Partial<GateInput> = {}): GateInput => ({
  rehearsal: reh(finalSpent), elf: { bytes: 133_824, sha256: SHA }, now: NOW,
  quote: { usdPerSol: "100", source: "test", at: "2026-12-16T11:59:00Z" }, retries: 0, priorityLamportsPerTx: 0n, ...o,
});

test("A23 boundary: $19.99 passes, $20.00 and $20.01 fail", () => {
  const a = decide(base(199_900_000));
  assert.equal(a.status, "PASS");
  assert.equal(a.total_usd, "19.99");
  assert.equal(a.headroom_usd, "0.01");
  assert.equal(decide(base(200_000_000)).status, "FAIL", "exactly $20.00 is not strictly under $20");
  assert.equal(decide(base(200_100_000)).status, "FAIL");
});

test("A23 rounds every cost up to the cent", () => {
  const r = decide(base(199_900_001)); // $19.99000001 → $20.00
  assert.equal(r.total_usd, "20.00");
  assert.equal(r.status, "FAIL");
  assert.equal(lamportsToCentsUp(1n, 1n), 1n, "any positive cost is at least one cent");
  assert.equal(lamportsToCentsUp(0n, 55_130_000n), 0n);
});

test("A23 blocks on a missing, malformed, stale or future price", () => {
  assert.equal(decide(base(1, { quote: null })).status, "BLOCKED");
  for (const usdPerSol of ["", "abc", "-55", "5e1", "55.1234567", "0", "0.000000"]) {
    const r = decide(base(1, { quote: { usdPerSol, source: "t", at: "2026-12-16T11:59:00Z" } }));
    assert.equal(r.status, "BLOCKED", usdPerSol);
  }
  const stale = decide(base(1, { quote: { usdPerSol: "100", source: "t", at: "2026-12-16T11:54:59Z" } }));
  assert.equal(stale.status, "BLOCKED");
  assert.match(stale.reasons.join(), /stale/);
  assert.equal(decide(base(1, { quote: { usdPerSol: "100", source: "t", at: "2026-12-16T12:05:00Z" } })).status, "BLOCKED", "future quote");
  assert.equal(decide(base(1, { quote: { usdPerSol: "100", source: "", at: "2026-12-16T11:59:00Z" } })).status, "BLOCKED", "no source");
  assert.equal(decide(base(1, { quote: { usdPerSol: "100", source: "t", at: "yesterday" } })).status, "BLOCKED", "bad timestamp");
});

test("A23 blocks when the ELF changed since the rehearsal, or inputs are unknown", () => {
  const changed = decide(base(1, { elf: { bytes: 133_824, sha256: "cd".repeat(32) } }));
  assert.equal(changed.status, "BLOCKED");
  assert.match(changed.reasons.join(), /ELF changed/);
  assert.equal(decide(base(1, { elf: { bytes: 133_825, sha256: SHA } })).status, "BLOCKED", "size drift");
  assert.equal(decide(base(1, { elf: null })).status, "BLOCKED");
  assert.equal(decide(base(1, { rehearsal: null })).status, "BLOCKED");
  assert.equal(decide(base(1, { rehearsal: { ...reh(1), capital: { final_spent: 1, peak_drawdown: 1, conserved: false } } })).status, "BLOCKED", "non-conserving rehearsal");
  assert.equal(decide(base(1, { rehearsal: { ...reh(1), lamports_per_byte: 6960 } })).status, "BLOCKED", "classic-rent rehearsal");
  assert.equal(decide(base(1, { clusterLamportsPerByte: 3000n })).status, "BLOCKED", "cluster rent drift");
  assert.equal(decide(base(1, { allowlistWallets: -1 })).status, "BLOCKED");
  assert.equal(decide(base(1, { extraPayers: [{ name: "keeper", lamports: -1n }] })).status, "BLOCKED");
});

test("A23 counts setup, extra payers, priority fees and retries exactly", () => {
  const r = decide(base(100_000_000, {
    rehearsal: reh(100_000_000, 140), allowlistWallets: 10, retries: 2, priorityLamportsPerTx: 250n,
    extraPayers: [{ name: "keeper", lamports: 20_000_000n }, { name: "admission", lamports: 5_000_000n }],
  }));
  const allowRent = 10n * (80n + 128n) * 2575n; // 5,356,000
  const expect = 100_000_000n + 140n * 250n + 2n * 140n * 5_250n + allowRent + 10n * 5_250n + 25_000_000n;
  assert.equal(r.total_lamports, expect.toString());
  assert.equal(r.components["allowlist_rent"], allowRent.toString());
  assert.equal(r.components["extra_payer:keeper"], "20000000");
  assert.equal(r.status, "PASS");
  // The same extras push a $19.90 deployment over the line.
  assert.equal(decide(base(199_000_000, { extraPayers: [{ name: "keeper", lamports: 1_000_000n }] })).status, "FAIL");
});

test("A23 helpers: decimal parsing, cents formatting, ELF ceiling", () => {
  assert.equal(parseUsdMicros("55.13"), 55_130_000n);
  assert.equal(parseUsdMicros("0.5"), 500_000n);
  assert.equal(centsToUsd(1999n), "19.99");
  assert.equal(centsToUsd(5n), "0.05");
  // fixed 1,000,000 lamports + 2,575/B at $100: $20 → < 200,000,000 lamports.
  const max = maxElfUnder(2000n, 100_000_000n, 1_000_000n, 2575n);
  assert.ok(1_000_000n + max * 2575n < 200_000_000n);
  assert.ok(1_000_000n + (max + 1n) * 2575n >= 200_000_000n - 2575n);
});

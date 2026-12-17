// ORB-LAB-001 §A.3–A.4: the lab profile is entered only when env, genesis,
// program id and on-chain ELF all match the pin. Every wrong-network
// combination is refused. Planner policy: market-only completion for the lab
// binary only; the private PER permission is planned before edits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { assertProductionTarget, CORE_PROGRAM_ID, GENESIS, launchProfile, planRound, ProfileError, requestedProfile, type EntryAccount, type RoundAccount, type RoundSnapshot } from "../src/v2/index.ts";
import { decideLab, elfShaFromProgramData, LAB_DEPLOYMENTS, resolveLabProfile } from "../src/v2/lab/index.ts";

const LAB = LAB_DEPLOYMENTS[0]!;
const env = (o: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({ ORB_PROFILE: "lab", ORB_NETWORK: "devnet", ...o });
const ok: { env: Record<string, string | undefined>; genesis: string; programId: string; elfSha256: string | null } = { env: env(), genesis: GENESIS.devnet, programId: LAB.programId, elfSha256: LAB.elfSha256 };

test("lab profile: accepted only for the exact pinned (env, genesis, program, ELF)", () => {
  assert.equal(decideLab(ok).name, LAB.name);
});

test("lab profile: every wrong-network / wrong-artifact combination is refused", () => {
  const cases: [string, Partial<typeof ok>][] = [
    ["profile unset (production)", { env: { ORB_NETWORK: "devnet" } }],
    ["profile production", { env: env({ ORB_PROFILE: "production" }) }],
    ["profile typo", { env: env({ ORB_PROFILE: "Lab" }) }],
    ["ORB_NETWORK unset", { env: env({ ORB_NETWORK: undefined }) }],
    ["ORB_NETWORK mainnet", { env: env({ ORB_NETWORK: "mainnet" }) }],
    ["mainnet genesis", { genesis: GENESIS.mainnet }],
    ["testnet genesis", { genesis: GENESIS.testnet }],
    ["local validator genesis", { genesis: Keypair.generate().publicKey.toBase58() }],
    ["production program id on devnet", { programId: CORE_PROGRAM_ID.toBase58() }],
    ["unknown program id", { programId: Keypair.generate().publicKey.toBase58() }],
    ["ELF differs (rebuild / upgrade)", { elfSha256: "00".repeat(32) }],
    ["ELF missing (closed program)", { elfSha256: null }],
    ["mainnet genesis + production program", { genesis: GENESIS.mainnet, programId: CORE_PROGRAM_ID.toBase58() }],
    ["mainnet genesis + lab program + matching ELF", { genesis: GENESIS.mainnet, env: env({ ORB_NETWORK: "devnet" }) }],
  ];
  for (const [name, over] of cases) assert.throws(() => decideLab({ ...ok, ...over }), ProfileError, name);
});

test("lab profile: an environment variable alone cannot enable it (chain is read)", async () => {
  const programData = (bytes: Uint8Array) => {
    const pd = new Uint8Array(45 + bytes.length);
    pd.set(bytes, 45);
    return pd;
  };
  const elf = new Uint8Array(LAB.elfBytes).fill(7); // not the pinned bytes
  await assert.rejects(
    resolveLabProfile(env(), { genesis: async () => GENESIS.devnet, programData: async () => programData(elf) }, LAB.programId),
    /on-chain ELF/,
  );
  await assert.rejects(resolveLabProfile(env(), { genesis: async () => GENESIS.mainnet, programData: async () => null }, LAB.programId), /mainnet/);
  assert.equal(elfShaFromProgramData(new Uint8Array(10), LAB.elfBytes), null);
});

test("production target: mainnet takes only the pinned production program; ORB_NETWORK must match genesis", () => {
  assert.equal(assertProductionTarget(GENESIS.mainnet, CORE_PROGRAM_ID.toBase58(), "mainnet"), "mainnet");
  assert.throws(() => assertProductionTarget(GENESIS.mainnet, LAB.programId, "mainnet"), ProfileError);
  assert.throws(() => assertProductionTarget(GENESIS.mainnet, CORE_PROGRAM_ID.toBase58(), "devnet"), ProfileError);
  assert.throws(() => assertProductionTarget(GENESIS.devnet, LAB.programId, "mainnet"), ProfileError);
  assert.equal(assertProductionTarget(GENESIS.devnet, LAB.programId, "devnet"), "devnet", "devnet production profile: planner waits for ORE; chain refuses nothing extra");
  assert.throws(() => requestedProfile({ ORB_PROFILE: "staging" }), ProfileError);
  assert.equal(requestedProfile({}), "production");
});

// ------------------------------------------------------------ planner policy

const W = Array.from({ length: 3 }, () => Keypair.generate().publicKey);
function round(p: Omit<Partial<RoundAccount>, "masks"> & { flags?: number; masks?: Partial<RoundAccount["masks"]> }): RoundAccount {
  const flags = p.flags ?? 0;
  const names = { READY: 1, PAIR_REQUESTED: 2, PAIR_SELECTED: 4, HAS_BEST: 8, MAP_REQUESTED: 16, MAPPED: 32, OUTCOME: 64, COMPLETED: 128 } as const;
  const masks = { funded: 0b11, shot: 0b11, delegated: 0b11, registered: 0, scored: 0, valid: 0, winner: 0, mining: 0, market: 0, release: 0b11, resolved: 0b11, noDeploy: 0b11, checkpoint: 0, sol: 0, ore: 0, closed: 0, ...p.masks };
  return {
    status: "OPEN", aux: 0, cancelReason: 0, roundId: 1n, officialRound: 17n, rulesHash: new Uint8Array(32), createdSlot: 0n, offerDeadline: 15n,
    prepDeadline: 75n, sealedAt: 0n, t0: 30n, tLock: 42n, tEnd: 48n, settleDeadline: 168n, assetX: 1, assetY: 2, entryCount: 2, validCount: 0,
    winnerCount: 0, winningSquare: null, openPrices: [0n, 0n], closePrices: [0n, 0n], x: 0n, y: 0n, bestScore: 0n, grossDeposits: 200_000_000n,
    claimedTotal: 0n, miningReserved: 0n, miningDeployed: 0n, miningReleased: 0n, miningSolPaid: 0n, orePaid: 0n, selectionCommit: new Uint8Array(32),
    map: [], mapSeed: new Uint8Array(32), oreEntropy: new Uint8Array(32), rentPayer: W[2]!, roster: [W[0]!, W[1]!],
    ...p, flags, masks, has: (f: keyof typeof names) => (flags & names[f]) !== 0,
  } as RoundAccount;
}
const entry = (seat: number) => ({ seat, wallet: W[seat]!, miningState: "DISABLED", market: [255, 255], extraCells: [255, 255, 255] }) as unknown as EntryAccount;
const snap = (r: RoundAccount, x: Partial<RoundSnapshot> = {}): RoundSnapshot => ({
  round: r, rules: launchProfile(), entries: [entry(0), entry(1)], shots: {}, evidence: { open: false, close: false },
  board: null, now: { unix: 0n, slot: 500n }, deploymentsPaused: false, orePinOk: false, ...x,
});

test("planner policy: market-only completion only under the lab policy and only with nothing deployed", () => {
  const done = round({ status: "FINALIZED", flags: 1 | 2 | 4 | 8, masks: { market: 0b11 } });
  assert.deepEqual(planRound(snap(done)).map((a) => a.kind), ["wait"], "production waits for the official ORE outcome");
  assert.equal(planRound(snap(done)).at(0)?.reason, "awaiting official ORE reset");
  assert.deepEqual(planRound(snap(done), { marketOnlyLab: true }).map((a) => a.kind), ["publish_result"]);
  const deployed = round({ status: "FINALIZED", flags: 1 | 2 | 4 | 8, masks: { market: 0b11 }, miningDeployed: 1n });
  assert.deepEqual(planRound(snap(deployed), { marketOnlyLab: true }).map((a) => a.kind), ["wait"], "anything deployed still needs the outcome");
  const cancelled = round({ status: "CANCELLED", masks: { market: 0b11 } });
  assert.deepEqual(planRound(snap(cancelled), { marketOnlyLab: true }).map((a) => a.kind), ["publish_result"]);
});

test("planner: the private PER permission is planned for delegated records before t_lock; unknown map plans nothing", () => {
  const live = round({ status: "SCHEDULED", flags: 1 | 2 | 4 });
  const del = Object.fromEntries(W.slice(0, 2).map((w) => [w.toBase58(), "delegated" as const]));
  assert.deepEqual(planRound(snap(live, { shots: del, now: { unix: 20n, slot: 0n } })).map((a) => a.kind), ["wait"], "no permission map: nothing planned");
  const perms = { [W[0]!.toBase58()]: true, [W[1]!.toBase58()]: false };
  const a = planRound(snap(live, { shots: del, permissions: perms, now: { unix: 20n, slot: 0n } }));
  assert.deepEqual(a.map((x) => [x.kind, x.seat]), [["per:init_permission", 1]]);
  assert.deepEqual(planRound(snap(live, { shots: del, permissions: perms, now: { unix: 42n, slot: 0n }, evidence: { open: true, close: false } })).map((x) => x.kind), ["wait"], "not after t_lock");
  void PublicKey;
});

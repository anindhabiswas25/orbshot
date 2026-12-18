// DEVNET LAB ONLY (ORB-LAB-001 §A.2–A.4). Excluded from production images.
//
// The lab runs the privacy-harness build of orbshot-core (market-only: no
// official ORE on devnet, extras refused, publish_result needs no ORE
// outcome when nothing was deployed). Services enter the lab profile only
// when ALL of these hold, read from chain at start (never from a request):
//   ORB_PROFILE=lab and ORB_NETWORK=devnet
//   RPC genesis == the allowlisted cluster (devnet), never mainnet
//   program id  == an allowlisted lab deployment
//   on-chain ELF sha256 == the allowlisted build
// Anything else throws. Changing an environment variable alone cannot
// enable lab behaviour: the chain must match the pin, and on the production
// program the binary itself refuses market-only completion.

import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { CORE_PROGRAM_ID, CorePdas } from "../ids.ts";
import type { PlanPolicy } from "../planner.ts";
import { GENESIS, ProfileError, requestedProfile } from "../profile.ts";

export interface LabDeployment {
  name: string;
  cluster: string;
  programId: string;
  /** sha256 of the deployed ELF (ProgramData bytes 45..45+elfBytes). */
  elfSha256: string;
  elfBytes: number;
  /** sha256 of the .text section (equal for a rebuild from the final commit). */
  textSha256: string;
  build: string;
  /** Upgrade authority of the isolated lab deployment (devnet keeper key). */
  upgradeAuthority: string;
}

/** Pinned lab deployments. Reused only with matching on-chain bytes. */
export const LAB_DEPLOYMENTS: readonly LabDeployment[] = [
  {
    name: "orb-lab-devnet-harness-v3",
    cluster: GENESIS.devnet,
    programId: "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig",
    elfSha256: "4bf966a842eeb3d28991c8337e65567d738c63f9440f7f2224a9e40139d1c32f",
    elfBytes: 130616,
    textSha256: "f655bc6a4e03dc69e01733d1e612040bd1f1c72ba148855d26de5fb8bafd5cb4",
    build: "cargo build-sbf --arch v3 --features privacy-harness (scripts/build-harness.sh)",
    upgradeAuthority: "D7oHkk6kSxrPXzCyTBkyjj4fs3jEJQKWytYSmnBaiXvQ",
  },
];

export interface LabProfile {
  kind: "lab";
  deployment: LabDeployment;
  genesis: string;
  programId: PublicKey;
  /** Planner policy for the market-only binary. */
  policy: Required<PlanPolicy>;
  /** Harness id convention: create_round binds binding_high_water + 1. */
  officialRoundFor(bindingHighWater: bigint): bigint;
  /** extras are refused on chain; refuse them before quoting too. */
  maxExtras: 0;
}

export interface ChainProbe {
  genesis(): Promise<string>;
  /** Raw ProgramData account bytes for `programId`, or null. */
  programData(programId: PublicKey): Promise<Uint8Array | null>;
}

/** Pure decision (unit-tested for every wrong-network combination). */
export function decideLab(input: { env: Record<string, string | undefined>; genesis: string; programId: string; elfSha256: string | null }): LabDeployment {
  if (requestedProfile(input.env) !== "lab") throw new ProfileError("ORB_PROFILE is not lab");
  if (input.env.ORB_NETWORK !== "devnet") throw new ProfileError("the lab profile requires ORB_NETWORK=devnet");
  if (input.genesis === GENESIS.mainnet) throw new ProfileError("refusing the lab profile on mainnet");
  if (input.programId === CORE_PROGRAM_ID.toBase58()) throw new ProfileError("refusing the lab profile on the production program id");
  const d = LAB_DEPLOYMENTS.find((x) => x.programId === input.programId);
  if (!d) throw new ProfileError(`program ${input.programId} is not an allowlisted lab deployment`);
  if (input.genesis !== d.cluster) throw new ProfileError(`lab deployment ${d.name} is pinned to genesis ${d.cluster}, RPC reports ${input.genesis}`);
  if (input.elfSha256 !== d.elfSha256) throw new ProfileError(`on-chain ELF ${input.elfSha256 ?? "missing"} != pinned ${d.elfSha256}`);
  return d;
}

export function elfShaFromProgramData(pd: Uint8Array | null, elfBytes: number): string | null {
  if (!pd || pd.length < 45 + elfBytes) return null;
  return createHash("sha256").update(pd.subarray(45, 45 + elfBytes)).digest("hex");
}

export async function resolveLabProfile(env: Record<string, string | undefined>, chain: ChainProbe, programId: string): Promise<LabProfile> {
  const pid = new PublicKey(programId);
  const genesis = await chain.genesis();
  const pinned = LAB_DEPLOYMENTS.find((x) => x.programId === programId);
  const pd = await chain.programData(pid);
  const d = decideLab({ env, genesis, programId, elfSha256: elfShaFromProgramData(pd, pinned?.elfBytes ?? 0) });
  return {
    kind: "lab",
    deployment: d,
    genesis,
    programId: pid,
    policy: { marketOnlyLab: true },
    officialRoundFor: (hw) => hw + 1n,
    maxExtras: 0,
  };
}

/** ChainProbe over a web3 Connection (or anything with the same two calls). */
export function connectionProbe(conn: { getGenesisHash(): Promise<string>; getAccountInfo(k: PublicKey, c?: "confirmed"): Promise<{ data: Uint8Array } | null> }): ChainProbe {
  return {
    genesis: () => conn.getGenesisHash(),
    programData: async (p) => (await conn.getAccountInfo(new CorePdas(p).programData(), "confirmed"))?.data ?? null,
  };
}

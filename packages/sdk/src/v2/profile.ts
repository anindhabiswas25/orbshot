// Deployment profile guard (ORB-LAB-001 §A.4). Every signing service
// resolves exactly one profile at start and refuses uncertain or conflicting
// configuration. The production profile never loads lab code: the lab
// allowlist and its market-only policy live in ./lab/, which production
// images do not contain (infra/docker/Dockerfile, ORB_PROFILE=production).

import { CORE_PROGRAM_ID } from "./ids.ts";

export const GENESIS = {
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
} as const;

export type ProfileName = "production" | "lab";

export class ProfileError extends Error {}

/** ORB_PROFILE: absent means production. Anything else than the two names is refused. */
export function requestedProfile(env: Record<string, string | undefined>): ProfileName {
  const v = env.ORB_PROFILE ?? "production";
  if (v !== "production" && v !== "lab") throw new ProfileError(`ORB_PROFILE must be production or lab, got ${JSON.stringify(v)}`);
  return v;
}

/**
 * Production profile checks (no lab code involved): on mainnet only the
 * pinned production program id is accepted. Returns the cluster name.
 */
export function assertProductionTarget(genesis: string, programId: string, network: string | undefined): "mainnet" | "devnet" | "testnet" | "local" {
  const cluster = genesis === GENESIS.mainnet ? "mainnet" : genesis === GENESIS.devnet ? "devnet" : genesis === GENESIS.testnet ? "testnet" : "local";
  if (network && network !== cluster && !(network === "localnet" && cluster === "local")) throw new ProfileError(`ORB_NETWORK=${network} but the RPC genesis is ${cluster}`);
  if (cluster === "mainnet" && programId !== CORE_PROGRAM_ID.toBase58()) throw new ProfileError(`mainnet program must be ${CORE_PROGRAM_ID.toBase58()}, got ${programId}`);
  return cluster;
}

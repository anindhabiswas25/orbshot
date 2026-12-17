// Every worker RPC request gets a deadline. Without one a hung HTTP request
// stalls the whole scheduler tick: on devnet (lab round 80) a status poll hung
// for 2.5 min, the close snapshot had already landed, and the round passed its
// settle deadline and was cancelled with refunds.
import type { ConnectionConfig } from "@solana/web3.js";

export const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS ?? 10_000);

export const timedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
  fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(RPC_TIMEOUT_MS) })) as unknown as NonNullable<ConnectionConfig["fetch"]>;

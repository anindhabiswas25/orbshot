// Pinned deployment profiles (ORB-UX-001 §1). The build selects exactly one
// with VITE_ORB_DEPLOYMENT. At runtime the app checks the API's genesis,
// program id and profile against the pin, and the send RPC's genesis against
// the pin before any signature: a mismatch blocks the app. Nothing in the URL
// or in local storage can switch the network.

export type ProfileId = "devnet-lab" | "local-combined" | "mainnet-preview";

export interface Deployment {
  id: ProfileId;
  /** Persistent identity line shown in the header on every page. */
  identity: string;
  network: "devnet" | "localnet" | "mainnet-beta";
  /** Wallet Standard chain the wallet must support. */
  chain: "solana:devnet" | "solana:localnet" | "solana:mainnet";
  /** Expected genesis hash; null = take the local validator's, but require API and RPC to agree. */
  genesis: string | null;
  programId: string;
  /** API profile reported by /v2/health/ready. */
  apiProfile: "lab" | "production";
  /** Public RPC used to send the wallet-signed join and read balances (no API key). */
  rpc: string;
  /** MagicBlock Private Ephemeral Rollup endpoint for private edits. */
  per: string;
  explorer: { base: string; cluster: string } | null;
  /** Lab binary: no extras, no setup, no mining wait. */
  marketOnly: boolean;
  /** Signing allowed in this build. The mainnet preview is read-only. */
  signing: boolean;
  /** Unit label for balances; never shown as real value outside mainnet. */
  unit: "Test SOL" | "Local SOL" | "SOL";
  /** Privacy is emulated (local) or provided by the live PER. */
  privacy: "live-per" | "emulated";
  valueNote: string;
}

export const DEPLOYMENTS: Record<ProfileId, Deployment> = {
  "devnet-lab": {
    id: "devnet-lab",
    identity: "Devnet · Test SOL · Market only",
    network: "devnet",
    chain: "solana:devnet",
    genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    programId: "5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig",
    apiProfile: "lab",
    rpc: "https://api.devnet.solana.com",
    per: "https://devnet-tee.magicblock.app",
    explorer: { base: "https://explorer.solana.com", cluster: "devnet" },
    marketOnly: true,
    signing: true,
    unit: "Test SOL",
    privacy: "live-per",
    valueNote: "Test SOL has no monetary value.",
  },
  "local-combined": {
    id: "local-combined",
    identity: "Local test · No monetary value",
    network: "localnet",
    chain: "solana:localnet",
    genesis: null,
    programId: "EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N",
    apiProfile: "production",
    rpc: "http://127.0.0.1:8899",
    per: "http://127.0.0.1:7799",
    explorer: { base: "https://explorer.solana.com", cluster: "custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899" },
    marketOnly: false,
    signing: true,
    unit: "Local SOL",
    privacy: "emulated",
    valueNote: "Local validator balances have no monetary value. Controlled inputs and emulated privacy are labelled.",
  },
  "mainnet-preview": {
    id: "mainnet-preview",
    identity: "Mainnet · Private beta · Read only",
    network: "mainnet-beta",
    chain: "solana:mainnet",
    genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    programId: "EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N",
    apiProfile: "production",
    rpc: "https://api.mainnet-beta.solana.com",
    per: "https://tee.magicblock.app",
    explorer: { base: "https://explorer.solana.com", cluster: "mainnet-beta" },
    marketOnly: false,
    signing: false,
    unit: "SOL",
    privacy: "live-per",
    valueNote: "Locked until a separately authorized release. Real funds are at risk once enabled.",
  },
};

export function selectDeployment(raw: string | undefined): Deployment {
  const id = (raw ?? "devnet-lab") as ProfileId;
  const d = DEPLOYMENTS[id];
  if (!d) throw new Error(`unknown deployment profile ${raw}`);
  return d;
}

export interface ApiIdentity {
  genesis_hash: string;
  program_id: string;
  profile?: string;
  network?: string;
}

/** Checks the API's identity against the pin. Returns problems; empty = match. */
export function checkApiIdentity(d: Deployment, cfg: ApiIdentity, health: ApiIdentity | null): string[] {
  const out: string[] = [];
  if (d.genesis !== null && cfg.genesis_hash !== d.genesis) out.push(`API genesis ${cfg.genesis_hash} is not the pinned ${d.network} genesis`);
  if (cfg.program_id !== d.programId) out.push(`API program ${cfg.program_id} is not the pinned program`);
  if (cfg.network && cfg.network !== d.network && !(d.network === "localnet" && cfg.network === "localnet")) out.push(`API network ${cfg.network} is not ${d.network}`);
  if (health) {
    if (health.genesis_hash !== cfg.genesis_hash) out.push("health and config report different genesis hashes");
    if (health.profile && health.profile !== d.apiProfile) out.push(`API profile ${health.profile} is not ${d.apiProfile}`);
  }
  return out;
}

export function explorerUrl(d: Deployment, kind: "tx" | "address" | "block", id: string): string | null {
  if (!d.explorer) return null;
  return `${d.explorer.base}/${kind}/${id}?cluster=${d.explorer.cluster}`;
}

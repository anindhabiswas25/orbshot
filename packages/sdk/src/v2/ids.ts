// Program IDs, pinned external accounts and PDAs for orbshot-core (v2).
// Seeds mirror programs/orbshot-core/src/consts.rs.

import { PublicKey } from "@solana/web3.js";
import { u64 } from "./bytes.ts";

export const CORE_PROGRAM_ID = new PublicKey("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N");

export const EXT = {
  system: new PublicKey("11111111111111111111111111111111"),
  token: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  ata: new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
  loader: new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
  ixSysvar: new PublicKey("Sysvar1nstructions1111111111111111111111111"),
  slotHashes: new PublicKey("SysvarS1otHashes111111111111111111111111111"),
  ed25519: new PublicKey("Ed25519SigVerify111111111111111111111111111"),
  pyth: new PublicKey("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"),
  pythStorage: new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"),
  dlp: new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh"),
  magic: new PublicKey("Magic11111111111111111111111111111111111111"),
  magicContext: new PublicKey("MagicContext1111111111111111111111111111111"),
  magicVault: new PublicKey("MagicVau1t999999999999999999999999999999999"),
  acl: new PublicKey("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1"),
  vrf: new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"),
  vrfQueue: new PublicKey("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh"),
  teeValidator: new PublicKey("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo"),
  ore: new PublicKey("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv"),
  oreBoard: new PublicKey("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi"),
  oreConfig: new PublicKey("9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy"),
  oreTreasury: new PublicKey("45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG"),
  oreTreasuryAta: new PublicKey("GwZS8yBuPPkPgY4uh7eEhHN5EEdpkf7EBZ1za6nuP3wF"),
  oreMint: new PublicKey("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp"),
  oreVar: new PublicKey("BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E"),
  oreEntropy: new PublicKey("3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X"),
} as const;

const s = (x: string) => Buffer.from(x);
const pda = (program: PublicKey, ...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds.map((x) => Buffer.from(x)), program)[0];

export class CorePdas {
  constructor(readonly programId: PublicKey = CORE_PROGRAM_ID) {}
  config = () => pda(this.programId, s("config"));
  arena = (arenaId = 0) => pda(this.programId, s("arena"), Uint8Array.of(arenaId));
  rules = (hash: Uint8Array) => pda(this.programId, s("rules"), hash);
  round = (id: bigint) => pda(this.programId, s("round"), u64(id));
  vault = (round: PublicKey) => pda(this.programId, s("vault"), round.toBytes());
  entry = (round: PublicKey, wallet: PublicKey) => pda(this.programId, s("entry"), round.toBytes(), wallet.toBytes());
  shot = (round: PublicKey, wallet: PublicKey) => pda(this.programId, s("shot"), round.toBytes(), wallet.toBytes());
  evidence = (round: PublicKey, kind: 0 | 1) => pda(this.programId, s("evidence"), round.toBytes(), Uint8Array.of(kind));
  walletMiner = (wallet: PublicKey) => pda(this.programId, s("wallet-miner"), wallet.toBytes());
  oreAuth = (wallet: PublicKey) => pda(this.programId, s("ore-auth"), wallet.toBytes());
  allow = (wallet: PublicKey) => pda(this.programId, s("allow"), wallet.toBytes());
  programIdentity = () => pda(this.programId, s("identity"));
  programData = () => pda(EXT.loader, this.programId.toBytes());
  buffer = (delegated: PublicKey) => pda(this.programId, s("buffer"), delegated.toBytes());
}

export const ore = {
  round: (id: bigint) => pda(EXT.ore, s("round"), u64(id)),
  miner: (authority: PublicKey) => pda(EXT.ore, s("miner"), authority.toBytes()),
  automation: (authority: PublicKey) => pda(EXT.ore, s("automation"), authority.toBytes()),
  programData: () => pda(EXT.loader, EXT.ore.toBytes()),
};
export const dlp = {
  record: (delegated: PublicKey) => pda(EXT.dlp, s("delegation"), delegated.toBytes()),
  metadata: (delegated: PublicKey) => pda(EXT.dlp, s("delegation-metadata"), delegated.toBytes()),
};
export const permissionPda = (permissioned: PublicKey) => pda(EXT.acl, s("permission:"), permissioned.toBytes());
export const ata = (owner: PublicKey, mint: PublicKey) => pda(EXT.ata, owner.toBytes(), EXT.token.toBytes(), mint.toBytes());
/** Scoped VRF identity that signs this program's callbacks. */
export const vrfIdentity = (programId = CORE_PROGRAM_ID) => pda(EXT.vrf, s("identity"), programId.toBytes());

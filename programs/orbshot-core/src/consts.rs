//! Pinned external identities and layouts. Every external program, singleton
//! account and byte offset the candidate depends on is declared here once.

use pinocchio::Address;
use solana_address::address;

// ---------------------------------------------------------------- programs
pub const SYSTEM: Address = pinocchio_system::ID;
pub const TOKEN_PROGRAM: Address = address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM: Address = address!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const BPF_UPGRADEABLE_LOADER: Address = address!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const INSTRUCTIONS_SYSVAR: Address = address!("Sysvar1nstructions1111111111111111111111111");
pub const SLOT_HASHES_SYSVAR: Address = address!("SysvarS1otHashes111111111111111111111111111");
pub const ED25519_PROGRAM: Address = address!("Ed25519SigVerify111111111111111111111111111");

// ---------------------------------------------------------------- Pyth Pro (Lazer)
pub const PYTH_PROGRAM: Address = address!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
/// `pyth-lazer-solana-contract` 0.10.0 `STORAGE_ID`.
pub const PYTH_STORAGE: Address = Address::new_from_array([
    42, 109, 225, 199, 127, 174, 116, 113, 78, 156, 43, 125, 245, 28, 89, 122, 141, 218, 138, 70,
    61, 251, 135, 64, 90, 171, 220, 10, 61, 0, 238, 25,
]);
/// Anchor `sha256("global:verify_message")[..8]`.
pub const PYTH_VERIFY_DISC: [u8; 8] = [180, 193, 120, 55, 189, 135, 203, 83];
pub const PYTH_PAYLOAD_MAGIC: u32 = 2_479_346_549;
/// Signed `ChannelId::FIXED_RATE_200` byte inside the payload.
pub const PYTH_CHANNEL_FIXED_RATE_200: u8 = 3;
pub const PYTH_PROP_PRICE: u8 = 0;
pub const PYTH_PROP_EXPONENT: u8 = 4;
pub const PYTH_PROP_CONFIDENCE: u8 = 5;
pub const PYTH_PROP_FEED_UPDATE_TS: u8 = 12;

// ---------------------------------------------------------------- MagicBlock
pub use ephemeral_rollups_pinocchio::acl::consts::PERMISSION_PROGRAM_ID;
pub use ephemeral_rollups_pinocchio::consts::{
    DELEGATION_PROGRAM_ID, MAGIC_ACCOUNT_VAULT_ID, MAGIC_PROGRAM_ID,
};
pub use ephemeral_rollups_pinocchio::vrf::consts::{DEFAULT_QUEUE as VRF_QUEUE, VRF_PROGRAM_ID};
/// MagicBlock devnet TEE validator. Shot records are delegated to it only.
pub const TEE_VALIDATOR: Address = address!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
pub const NO_PERIODIC_COMMITS: u32 = u32::MAX;
/// Delegation record layout (8-byte discriminator).
pub const DLP_RECORD_AUTHORITY: usize = 8;
pub const DLP_RECORD_OWNER: usize = 40;
pub const DLP_RECORD_COMMIT_FREQ: usize = 88;
pub const DLP_RECORD_LEN: usize = 96;

// ---------------------------------------------------------------- official ORE (pinned deployment)
pub const ORE_PROGRAM: Address = address!("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
pub const ORE_BOARD: Address = address!("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
pub const ORE_CONFIG: Address = address!("9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy");
pub const ORE_TREASURY: Address = address!("45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG");
pub const ORE_TREASURY_ATA: Address = address!("GwZS8yBuPPkPgY4uh7eEhHN5EEdpkf7EBZ1za6nuP3wF");
pub const ORE_MINT: Address = address!("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
pub const ORE_ENTROPY_PROGRAM: Address = address!("3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X");
pub const ORE_IX_CHECKPOINT: u8 = 2;
pub const ORE_IX_CLAIM_SOL: u8 = 3;
pub const ORE_IX_CLAIM_ORE: u8 = 4;
pub const ORE_IX_DEPLOY: u8 = 6;
pub const ORE_DISC_MINER: u8 = 103;
pub const ORE_DISC_BOARD: u8 = 105;
pub const ORE_DISC_ROUND: u8 = 109;
/// Board: disc(8) round_id start_slot end_slot ema.
pub const BOARD_ROUND_ID: usize = 8;
pub const BOARD_END_SLOT: usize = 24;
pub const BOARD_LEN: usize = 40;
/// Round @ 0dcb5c7.
pub const ROUND_ID: usize = 8;
pub const ROUND_ENTROPY: usize = 616;
pub const ROUND_CLOSES_AT: usize = 648;
pub const ROUND_WINNER: usize = 920;
pub const ROUND_LEN: usize = 952;
/// Miner @ 0dcb5c7.
pub const MINER_AUTHORITY: usize = 8;
pub const MINER_CHECKPOINT_ID: usize = 48;
pub const MINER_CHECKPOINT_FEE: usize = 56;
pub const MINER_SOL: usize = 64;
pub const MINER_ROUND_ID: usize = 664;
pub const MINER_SOL_RETURNED: usize = 688;
pub const MINER_ORE_REFINED: usize = 696;
pub const MINER_ORE_UNREFINED: usize = 704;
pub const MINER_LEN: usize = 752;
pub const ORE_CHECKPOINT_FEE: u64 = 10_000;
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// Full ClaimORE (basis points).
pub const ORE_CLAIM_ALL_BPS: u64 = 10_000;
/// ProgramData header: u32 state (3), u64 deploy slot, Option<authority>.
pub const PROGRAMDATA_SLOT: usize = 4;

// ---------------------------------------------------------------- seeds
pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_ARENA: &[u8] = b"arena";
pub const SEED_RULES: &[u8] = b"rules";
pub const SEED_ROUND: &[u8] = b"round";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_ENTRY: &[u8] = b"entry";
pub const SEED_SHOT: &[u8] = b"shot";
pub const SEED_EVIDENCE: &[u8] = b"evidence";
pub const SEED_WALLET_MINER: &[u8] = b"wallet-miner";
pub const SEED_ORE_AUTH: &[u8] = b"ore-auth";
pub const SEED_ALLOW: &[u8] = b"allow";
pub const SEED_VRF_IDENTITY: &[u8] = b"identity";
pub const SEED_ORE_MINER: &[u8] = b"miner";
pub const SEED_ORE_AUTOMATION: &[u8] = b"automation";
pub const SEED_ORE_ROUND: &[u8] = b"round";
pub const ARENA_ID: u8 = 0;

// ---------------------------------------------------------------- pause flags
pub const PAUSE_ADMISSIONS: u8 = 1;
pub const PAUSE_DEPLOYMENTS: u8 = 2;

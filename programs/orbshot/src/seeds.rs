//! Canonical PDA seeds (PRD §8.1). Numeric seeds are little-endian.
//! Mirrored in packages/sdk/src/pda.ts.

pub const CONFIG: &[u8] = b"config"; // [CONFIG]
pub const RULES: &[u8] = b"rules"; // [RULES, version_u32_le]
pub const ROUND: &[u8] = b"round"; // [ROUND, id_u64_le]
pub const VAULT: &[u8] = b"vault"; // [VAULT, round]
pub const ENTRY: &[u8] = b"entry"; // [ENTRY, round, wallet]
pub const SHOT: &[u8] = b"shot"; // [SHOT, round, wallet]
pub const CONTROL: &[u8] = b"control"; // [CONTROL, round]
pub const EVIDENCE: &[u8] = b"evidence"; // [EVIDENCE, round, kind_u8]

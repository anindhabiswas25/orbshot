//! Wallet-bound admission grant (PRD §2.2 item 4, §7.1).
//!
//! The queue service signs this exact message with the admission key named in
//! the on-chain Config. `join_round` rebuilds it from its own state and
//! arguments and requires an Ed25519 precompile instruction in the same
//! transaction that verifies the admission key's signature over these bytes.
//! A direct join without a grant, a grant for another wallet, seat, round,
//! cluster or program, an expired grant, and a reused seat all fail.
//!
//! ```text
//! "orbshot:grant:v2" || program_id[32] || cluster[32] || arena u8
//! || round_id u64 || official_round u64 || wallet[32] || seat u8
//! || extras u8 || nonce u64 || expires_at i64 || rules_hash[32]
//! || max_debit u64 || session_signer[32]
//! ```

pub const GRANT_DOMAIN: &[u8] = b"orbshot:grant:v2";
pub const GRANT_LEN: usize = 16 + 32 + 32 + 1 + 8 + 8 + 32 + 1 + 1 + 8 + 8 + 32 + 8 + 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grant {
    pub program_id: [u8; 32],
    pub cluster: [u8; 32],
    pub arena: u8,
    pub round_id: u64,
    pub official_round: u64,
    pub wallet: [u8; 32],
    pub seat: u8,
    pub extras: u8,
    pub nonce: u64,
    pub expires_at: i64,
    pub rules_hash: [u8; 32],
    pub max_debit: u64,
    pub session_signer: [u8; 32],
}

impl Grant {
    pub fn encode(&self) -> [u8; GRANT_LEN] {
        let mut b = [0u8; GRANT_LEN];
        let mut o = 0;
        let mut put = |v: &[u8]| {
            b[o..o + v.len()].copy_from_slice(v);
            o += v.len();
        };
        put(GRANT_DOMAIN);
        put(&self.program_id);
        put(&self.cluster);
        put(&[self.arena]);
        put(&self.round_id.to_le_bytes());
        put(&self.official_round.to_le_bytes());
        put(&self.wallet);
        put(&[self.seat, self.extras]);
        put(&self.nonce.to_le_bytes());
        put(&self.expires_at.to_le_bytes());
        put(&self.rules_hash);
        put(&self.max_debit.to_le_bytes());
        put(&self.session_signer);
        b
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn length() {
        assert_eq!(GRANT_LEN, 219);
        let g = Grant {
            program_id: [1; 32],
            cluster: [2; 32],
            arena: 0,
            round_id: 7,
            official_round: 9,
            wallet: [3; 32],
            seat: 4,
            extras: 2,
            nonce: 5,
            expires_at: 6,
            rules_hash: [7; 32],
            max_debit: 8,
            session_signer: [9; 32],
        };
        let e = g.encode();
        assert_eq!(&e[..16], GRANT_DOMAIN);
        assert_eq!(e[GRANT_LEN - 1], 9);
    }
}

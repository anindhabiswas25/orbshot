//! Orbshot on-chain program. Step 2: shared math, rules, errors, events and
//! seeds. Instructions arrive in Step 3 (escrow core) onward.

use anchor_lang::prelude::*;

pub mod errors;
pub mod events;
pub mod math;
pub mod rules;
pub mod seeds;

declare_id!("7sLK3cgx5uFiBTUzpba3jAbnw73JnADz2xJ1iKKLhZFh");

#[program]
pub mod orbshot {
    use super::*;

    /// Read-only: emits nothing, returns the config hash of `rules` after
    /// validating it. Lets clients check their hash against the program's.
    pub fn check_rules(_ctx: Context<CheckRules>, rules: rules::RulesConfig) -> Result<[u8; 32]> {
        rules.validate()?;
        rules.config_hash()
    }
}

#[derive(Accounts)]
pub struct CheckRules {}

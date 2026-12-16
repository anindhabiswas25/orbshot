//! Orbshot core — ORB-ENG-004 production candidate (native Rust, Pinocchio).
//!
//! One global arena, one active paid round, exact 0.1 SOL entries, private
//! picks in the MagicBlock PER, Pyth Pro settlement evidence, MagicBlock VRF
//! for the pair and the ORE map, and optional per-wallet mining on official
//! ORE through a system-owned `["ore-auth", wallet]` authority. The round's
//! result is published only after the bound ORE round resolves and every
//! seat's payments are proven (`ix::claim::publish_result`).
//!
//! Instruction tags are frozen (one byte); see [`tag`]. Account orders are
//! documented on each handler and mirrored in `idl/orbshot_core.json` and
//! `packages/sdk/src/v2/instructions.ts`.

#![no_std]
#![allow(clippy::too_many_arguments)]
#![cfg_attr(feature = "privacy-harness", allow(unused))]

pub mod consts;
pub mod cpi;
pub mod error;
pub mod ix;
pub mod state;
pub mod validate;

use ephemeral_rollups_pinocchio as er;
use pinocchio::error::ProgramError;
use pinocchio::{AccountView, Address, ProgramResult};

#[cfg(not(feature = "privacy-harness"))]
solana_address::declare_id!("EFaf4rNhbpJVq9GmsaA8ZYV6jX6182XWvNgPQHHT5U5N");
/// Devnet-only live privacy harness (see Cargo.toml `privacy-harness`).
#[cfg(feature = "privacy-harness")]
solana_address::declare_id!("5BZGA4YS1m56NU2fVtsP92JVFo7eQ9M7WvHhcn7hPLig");

// The entrypoint is in `programs/orbshot-core-program` (cdylib-only, LTO).

pub mod tag {
    pub const INITIALIZE_CONFIG: u8 = 0;
    pub const PUBLISH_RULES: u8 = 1;
    pub const SET_PAUSE: u8 = 2;
    pub const PROPOSE_ADMIN: u8 = 3;
    pub const ACCEPT_ADMIN: u8 = 4;
    pub const SET_ADMISSION_SIGNER: u8 = 5;
    pub const SET_ORE_PIN: u8 = 6;
    pub const SET_ALLOWED: u8 = 7;
    pub const CREATE_ROUND: u8 = 10;
    pub const JOIN_ROUND: u8 = 11;
    pub const SEAL_LOBBY: u8 = 12;
    pub const CANCEL_TIMEOUT: u8 = 13;
    pub const REQUEST_PAIR: u8 = 14;
    pub const CONSUME_PAIR: u8 = 15;
    pub const SCHEDULE_ROUND: u8 = 16;
    pub const INIT_SHOT: u8 = 17;
    pub const DELEGATE_SHOT: u8 = 18;
    pub const MARK_READY: u8 = 19;
    pub const INIT_PERMISSION: u8 = 20;
    pub const REPLACE_SELECTION: u8 = 21;
    pub const REVOKE_SESSION: u8 = 22;
    pub const SEAL_AND_RETURN_SHOT: u8 = 23;
    pub const SUBMIT_SNAPSHOT: u8 = 24;
    pub const REGISTER_REVEAL: u8 = 25;
    pub const SCORE_ENTRY: u8 = 26;
    pub const FINALIZE_ROUND: u8 = 27;
    pub const REQUEST_MAPPING: u8 = 28;
    pub const CONSUME_MAPPING: u8 = 29;
    pub const DEPLOY_ORE: u8 = 30;
    pub const RELEASE_UNUSED: u8 = 31;
    pub const CHECKPOINT: u8 = 32;
    pub const SETTLE_MINING_SOL: u8 = 33;
    pub const CLAIM_ORE: u8 = 34;
    pub const RECORD_ORE_OUTCOME: u8 = 35;
    pub const CLAIM_FOR: u8 = 36;
    pub const PUBLISH_RESULT: u8 = 37;
    pub const CLOSE_SHOT: u8 = 38;
    pub const CLOSE_ENTRY: u8 = 39;
    pub const CLOSE_EVIDENCE: u8 = 40;
    pub const CLOSE_VAULT: u8 = 41;
    pub const CLOSE_ROUND: u8 = 42;
}

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    if data.len() >= 8 && data[..8] == er::consts::EXTERNAL_UNDELEGATE_DISCRIMINATOR {
        return ix::shots::undelegate_callback(accounts, &data[8..]);
    }
    let (t, rest) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    use ix::*;
    match *t {
        tag::INITIALIZE_CONFIG => admin::initialize_config(accounts, rest),
        tag::PUBLISH_RULES => admin::publish_rules(accounts, rest),
        tag::SET_PAUSE => admin::set_pause(accounts, rest),
        tag::PROPOSE_ADMIN => admin::propose_admin(accounts, rest),
        tag::ACCEPT_ADMIN => admin::accept_admin(accounts),
        tag::SET_ADMISSION_SIGNER => admin::set_admission_signer(accounts, rest),
        tag::SET_ORE_PIN => admin::set_ore_pin(accounts, rest),
        tag::SET_ALLOWED => admin::set_allowed(accounts, rest),
        tag::CREATE_ROUND => lobby::create_round(accounts, rest),
        tag::JOIN_ROUND => lobby::join_round(accounts, rest),
        tag::SEAL_LOBBY => lobby::seal_lobby(accounts),
        tag::CANCEL_TIMEOUT => lobby::cancel_timeout(accounts),
        tag::REQUEST_PAIR => pair::request_pair(accounts),
        tag::CONSUME_PAIR => pair::consume_pair(accounts, rest),
        tag::SCHEDULE_ROUND => pair::schedule_round(accounts),
        tag::INIT_SHOT => shots::init_shot(accounts),
        tag::DELEGATE_SHOT => shots::delegate_shot(accounts),
        tag::MARK_READY => shots::mark_ready(accounts, rest),
        tag::INIT_PERMISSION => shots::init_permission(accounts),
        tag::REPLACE_SELECTION => shots::replace_selection(accounts, rest),
        tag::REVOKE_SESSION => shots::revoke_session(accounts),
        tag::SEAL_AND_RETURN_SHOT => shots::seal_and_return_shot(accounts),
        tag::SUBMIT_SNAPSHOT => oracle::submit_snapshot(accounts, rest),
        tag::REGISTER_REVEAL => settle::register_reveal(accounts),
        tag::SCORE_ENTRY => settle::score_entry(accounts),
        tag::FINALIZE_ROUND => settle::finalize_round(accounts),
        tag::REQUEST_MAPPING => mining::request_mapping(accounts),
        tag::CONSUME_MAPPING => mining::consume_mapping(accounts, rest),
        tag::DEPLOY_ORE => mining::deploy_ore(accounts),
        tag::RELEASE_UNUSED => mining::release_unused(accounts),
        tag::CHECKPOINT => mining::checkpoint(accounts),
        tag::SETTLE_MINING_SOL => mining::settle_mining_sol(accounts),
        tag::CLAIM_ORE => mining::claim_ore(accounts),
        tag::RECORD_ORE_OUTCOME => mining::record_ore_outcome(accounts),
        tag::CLAIM_FOR => claim::claim_for(accounts),
        tag::PUBLISH_RESULT => claim::publish_result(accounts),
        tag::CLOSE_SHOT => claim::close_shot(accounts),
        tag::CLOSE_ENTRY => claim::close_entry(accounts),
        tag::CLOSE_EVIDENCE => claim::close_evidence(accounts, rest),
        tag::CLOSE_VAULT => claim::close_vault(accounts),
        tag::CLOSE_ROUND => claim::close_round(accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

//! ORB-ENG-003 M00 — optimized stable-Anchor compatibility + performance
//! prototype. NOT the production program and never deployed.
//!
//! Same instruction surface, checks, account order (except where an
//! ephemeral-rollups macro injects accounts) and 1-byte instruction tags as
//! `pino-proto`, so the two binaries can be compared like for like. State is
//! zero-copy (`AccountLoader`), the optimized-Anchor choice.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::system_program::{transfer, Transfer};
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral, vrf, vrf_callback};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;
use ephemeral_rollups_sdk::vrf::{
    consts::DEFAULT_QUEUE,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};
use ore_map::{Sha256, MAX_SELECTIONS, NO_CELL, TILES};
use pyth_lazer_solana_contract::protocol::payload::{PayloadData, PayloadPropertyValue};
use pyth_lazer_solana_contract::protocol::ChannelId;
use session_keys::SessionTokenV2;

declare_id!("3jTvUXPDrkaTDsoZLLYTM9kgzHqaC6Zq37WmzurNpmhR");

pub const ORE_PROGRAM: Pubkey = pubkey!("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
pub const ORE_BOARD: Pubkey = pubkey!("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
pub const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const GENESIS: Pubkey = pubkey!("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
pub const RULES_HASH: [u8; 32] = [0x5a; 32];
pub const TEE_VALIDATOR: Pubkey = pubkey!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
pub const MAX_SESSION_SECONDS: i64 = 300;
pub const MESSAGE_OFFSET: u16 = 6;

pub const SEED_ROUND: &[u8] = b"round";
pub const SEED_ENTRY: &[u8] = b"entry";
pub const SEED_ORE_AUTH: &[u8] = b"ore-auth";

pub const F_CLAIMED: u8 = 1;
pub const F_DEPLOYED: u8 = 2;
pub const F_SOL_SETTLED: u8 = 4;

// ORE Miner layout (official ore-api @ 0dcb5c7, 8-byte discriminator).
const MINER_CHECKPOINT_ID: usize = 8 + 32 + 8;
const MINER_CHECKPOINT_FEE: usize = MINER_CHECKPOINT_ID + 8;
const MINER_SOL: usize = 8 + 32 + 8 + 8 + 8;
const MINER_ROUND_ID: usize = MINER_SOL + 25 * 8 * 3;
const MINER_LEN: usize = 752;
const ORE_CHECKPOINT_FEE: u64 = 10_000;

#[error_code]
pub enum E {
    BadAccount,
    BadSeeds,
    WrongPhase,
    Unauthorized,
    BadSelection,
    AlreadyDone,
    BadOracle,
    WrongTimestamp,
    NotMapped,
    OreMismatch,
    Overflow,
    NothingToClaim,
    MapExhausted,
}

#[account(zero_copy)]
pub struct RoundAcct {
    pub round_id: u64,
    pub official_round: u64,
    pub t0: i64,
    pub t_end: i64,
    pub entry_lamports: u64,
    pub per_tile: u64,
    pub open_px: i64,
    pub close_px: i64,
    pub pot: u64,
    pub claimed: u64,
    pub seed_hash: [u8; 32],
    pub rent_payer: Pubkey,
    pub map: [u8; TILES],
    pub bump: u8,
    pub status: u8,
    pub mapped: u8,
    pub vrf_requested: u8,
    pub entries: u8,
    pub _pad: [u8; 2],
}

#[account(zero_copy)]
pub struct EntryAcct {
    pub deposit: u64,
    pub reserve: u64,
    pub deployed: u64,
    pub recovered: u64,
    pub setup: u64,
    pub wallet: Pubkey,
    pub round: Pubkey,
    pub rent_payer: Pubkey,
    pub deployed_mask: u32,
    pub revision: u32,
    pub cells: [u8; MAX_SELECTIONS],
    pub bump: u8,
    pub flags: u8,
    pub sel_count: u8,
    pub mining_slots: u8,
    pub auth_bump: u8,
    pub _pad: [u8; 6],
}

struct SolSha;
impl Sha256 for SolSha {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        solana_sha256_hasher::hashv(parts).to_bytes()
    }
}

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

fn rd_u64(d: &[u8], o: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(d.get(o..o + 8).ok_or(E::OreMismatch)?.try_into().unwrap()))
}

#[ephemeral]
#[program]
pub mod anchor_proto {
    use super::*;

    #[instruction(discriminator = 0)]
    pub fn init_round(
        ctx: Context<InitRound>,
        round_id: u64,
        official_round: u64,
        t0: i64,
        t_end: i64,
        entry_lamports: u64,
        per_tile: u64,
    ) -> Result<()> {
        require!(t_end > t0 && entry_lamports > 0, E::WrongPhase);
        let r = &mut ctx.accounts.round.load_init()?;
        r.bump = ctx.bumps.round;
        r.round_id = round_id;
        r.official_round = official_round;
        r.t0 = t0;
        r.t_end = t_end;
        r.entry_lamports = entry_lamports;
        r.per_tile = per_tile;
        r.map = [NO_CELL; TILES];
        r.rent_payer = ctx.accounts.payer.key();
        Ok(())
    }

    #[instruction(discriminator = 1)]
    pub fn join(ctx: Context<Join>, slots: u8) -> Result<()> {
        require!((slots as usize) <= MAX_SELECTIONS, E::BadSelection);
        let (deposit, mut reserve) = {
            let r = &mut ctx.accounts.round.load_mut()?;
            require!(now()? < r.t0, E::WrongPhase);
            r.pot = r.pot.checked_add(r.entry_lamports).ok_or(E::Overflow)?;
            r.entries = r.entries.checked_add(1).ok_or(E::Overflow)?;
            (r.entry_lamports, r.per_tile.checked_mul(slots as u64).ok_or(E::Overflow)?)
        };
        if slots > 0 {
            require!(ctx.accounts.ore_auth.lamports() == 0, E::WrongPhase);
            reserve = reserve
                .checked_add(ore_setup_cost(&ctx.accounts.miner, &ctx.accounts.ore_auth.key())?)
                .ok_or(E::Overflow)?;
        }
        let sys = ctx.accounts.system_program.to_account_info();
        transfer(
            CpiContext::new(sys.key(), Transfer { from: ctx.accounts.wallet.to_account_info(), to: ctx.accounts.round.to_account_info() }),
            deposit,
        )?;
        if reserve > 0 {
            transfer(
                CpiContext::new(sys.key(), Transfer { from: ctx.accounts.wallet.to_account_info(), to: ctx.accounts.ore_auth.to_account_info() }),
                reserve,
            )?;
        }
        let e = &mut ctx.accounts.entry.load_init()?;
        e.bump = ctx.bumps.entry;
        e.auth_bump = ctx.bumps.ore_auth;
        e.mining_slots = slots;
        e.wallet = ctx.accounts.wallet.key();
        e.round = ctx.accounts.round.key();
        e.cells = [NO_CELL; MAX_SELECTIONS];
        e.deposit = deposit;
        e.reserve = reserve;
        e.rent_payer = ctx.accounts.wallet.key();
        Ok(())
    }

    #[instruction(discriminator = 2)]
    pub fn set_selection(ctx: Context<SetSelection>, revision: u32, cells: [u8; MAX_SELECTIONS]) -> Result<()> {
        let n = ore_map::validate_selection(&cells).map_err(|_| E::BadSelection)?;
        let (t0, t_end) = {
            let r = ctx.accounts.round.load()?;
            (r.t0, r.t_end)
        };
        let e = &mut ctx.accounts.entry.load_mut()?;
        require_keys_eq!(e.round, ctx.accounts.round.key(), E::BadAccount);
        let ts = now()?;
        require!(ts >= t0 && ts < t_end, E::WrongPhase);
        authorize(&ctx.accounts.signer.key(), e.wallet, ctx.accounts.session_token.as_ref(), ts, t_end)?;
        let mining_only = cells[2..].iter().filter(|&&c| c != NO_CELL).count();
        require!(mining_only == 0 || e.mining_slots > 0, E::BadSelection);
        require!(revision == e.revision + 1, E::BadSelection);
        e.revision = revision;
        e.cells = cells;
        e.sel_count = n as u8;
        Ok(())
    }

    #[instruction(discriminator = 3)]
    pub fn verify_price(ctx: Context<VerifyPrice>, kind: u8, message: Vec<u8>, ed25519_ix_index: u16) -> Result<()> {
        let verified = pyth_lazer_solana_contract::cpi::verify_message(
            CpiContext::new(
                ctx.accounts.pyth_program.key(),
                pyth_lazer_solana_contract::cpi::accounts::VerifyMessage {
                    payer: ctx.accounts.payer.to_account_info(),
                    storage: ctx.accounts.pyth_storage.to_account_info(),
                    treasury: ctx.accounts.pyth_treasury.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    instructions_sysvar: ctx.accounts.instructions_sysvar.to_account_info(),
                },
            ),
            message,
            ed25519_ix_index,
            0,
        )?
        .get();
        let r = &mut ctx.accounts.round.load_mut()?;
        let boundary = if kind == 0 { r.t0 } else { r.t_end };
        require!(now()? >= boundary, E::WrongPhase);
        let want_us = (boundary as u64).checked_mul(1_000_000).ok_or(E::Overflow)?;
        let data = PayloadData::deserialize_slice_le(&verified.payload).map_err(|_| E::BadOracle)?;
        require!(data.timestamp_us.as_micros() == want_us, E::WrongTimestamp);
        require!(data.channel_id == ChannelId::FIXED_RATE_200 && data.feeds.len() == 1, E::BadOracle);
        let (mut price, mut updated) = (0i64, 0u64);
        for p in &data.feeds[0].properties {
            match p {
                PayloadPropertyValue::Price(Some(px)) => price = px.mantissa_i64(),
                PayloadPropertyValue::Exponent(_) | PayloadPropertyValue::Confidence(_) => {}
                PayloadPropertyValue::FeedUpdateTimestamp(Some(t)) => updated = t.as_micros(),
                _ => return err!(E::BadOracle),
            }
        }
        require!(price > 0 && updated <= want_us && want_us - updated <= 1_000_000, E::BadOracle);
        let slot = if kind == 0 { &mut r.open_px } else { &mut r.close_px };
        require!(*slot == 0, E::AlreadyDone);
        *slot = price;
        Ok(())
    }

    #[instruction(discriminator = 4)]
    pub fn request_mapping(ctx: Context<RequestMapping>) -> Result<()> {
        let round_key = ctx.accounts.round.key();
        {
            let r = &mut ctx.accounts.round.load_mut()?;
            require!(now()? >= r.t_end, E::WrongPhase);
            require!(r.vrf_requested == 0, E::AlreadyDone);
            r.vrf_requested = 1;
        }
        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::ConsumeMapping::DISCRIMINATOR.to_vec(),
                caller_seed: round_key.to_bytes(),
                accounts_metas: Some(vec![SerializableAccountMeta { pubkey: round_key, is_signer: false, is_writable: true }]),
                ..Default::default()
            },
            ctx.accounts.program_identity.key(),
        );
        ctx.accounts.invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    #[instruction(discriminator = 5)]
    pub fn consume_mapping(ctx: Context<ConsumeMapping>, vrf_output: [u8; 32]) -> Result<()> {
        let r = &mut ctx.accounts.round.load_mut()?;
        require!(r.vrf_requested == 1 && r.mapped == 0, E::AlreadyDone);
        let input = ore_map::MapInput {
            program_id: &crate::ID.to_bytes(),
            genesis_hash: &GENESIS.to_bytes(),
            orbshot_round: r.round_id,
            official_round: r.official_round,
            rules_hash: &RULES_HASH,
            vrf_output: &vrf_output,
        };
        let seed = ore_map::seed::<SolSha>(&input);
        r.map = ore_map::map_from_seed::<SolSha>(&seed).ok_or(E::MapExhausted)?;
        r.seed_hash = seed;
        r.mapped = 1;
        Ok(())
    }

    #[instruction(discriminator = 6)]
    pub fn delegate_entry(ctx: Context<DelegateEntry>) -> Result<()> {
        let (wallet, round) = {
            let data = ctx.accounts.entry.try_borrow_data()?;
            require!(data.len() == 8 + core::mem::size_of::<EntryAcct>(), E::BadAccount);
            let e: &EntryAcct = bytemuck::from_bytes(&data[8..]);
            (e.wallet, e.round)
        };
        require_keys_eq!(*ctx.accounts.entry.owner, crate::ID, E::BadAccount);
        require_keys_eq!(wallet, ctx.accounts.wallet.key(), E::BadAccount);
        require_keys_eq!(round, ctx.accounts.round.key(), E::BadAccount);
        // Only the entry's wallet may delegate it.
        require_keys_eq!(ctx.accounts.payer.key(), wallet, E::Unauthorized);
        ctx.accounts.delegate_entry(
            &ctx.accounts.payer,
            &[SEED_ENTRY, round.as_ref(), wallet.as_ref()],
            DelegateConfig { commit_frequency_ms: u32::MAX, validator: Some(TEE_VALIDATOR) },
        )?;
        Ok(())
    }

    #[instruction(discriminator = 7)]
    pub fn commit_undelegate(ctx: Context<CommitUndelegate>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.entry.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    #[instruction(discriminator = 8)]
    pub fn ore_deploy(ctx: Context<OreDeploy>) -> Result<()> {
        let (official, map, per_tile) = {
            let r = ctx.accounts.round.load()?;
            require!(r.mapped == 1, E::NotMapped);
            (r.official_round, r.map, r.per_tile)
        };
        {
            let b = ctx.accounts.board.try_borrow_data()?;
            require!(rd_u64(&b, 8)? == official, E::OreMismatch);
        }
        let (mask, wallet, abump) = {
            let e = &mut ctx.accounts.entry.load_mut()?;
            require_keys_eq!(e.round, ctx.accounts.round.key(), E::BadAccount);
            require!(e.flags & F_DEPLOYED == 0, E::AlreadyDone);
            e.flags |= F_DEPLOYED;
            if e.mining_slots == 0 {
                return Ok(());
            }
            let requested = ore_map::mask(&map, &e.cells);
            let (mut mask, mut n) = (0u32, 0u8);
            for i in 0..TILES {
                if requested & (1 << i) != 0 && n < e.mining_slots {
                    mask |= 1 << i;
                    n += 1;
                }
            }
            (mask, e.wallet, e.auth_bump)
        };
        if mask == 0 {
            return Ok(());
        }
        let before = miner_sol(&ctx.accounts.miner, official)?;
        let auth_before = ctx.accounts.ore_auth.lamports();
        let mut data = vec![6u8];
        data.extend_from_slice(&per_tile.to_le_bytes());
        data.extend_from_slice(&mask.to_le_bytes());
        let a = &ctx.accounts;
        let ix = Instruction {
            program_id: ORE_PROGRAM,
            accounts: vec![
                AccountMeta::new(a.ore_auth.key(), true),
                AccountMeta::new(a.ore_auth.key(), false),
                AccountMeta::new(a.automation.key(), false),
                AccountMeta::new(a.board.key(), false),
                AccountMeta::new_readonly(a.config.key(), false),
                AccountMeta::new(a.miner.key(), false),
                AccountMeta::new(a.ore_round.key(), false),
                AccountMeta::new(a.treasury.key(), false),
                AccountMeta::new_readonly(a.system_program.key(), false),
                AccountMeta::new_readonly(a.ore_program.key(), false),
                AccountMeta::new(a.var.key(), false),
                AccountMeta::new_readonly(a.entropy_program.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.ore_auth.to_account_info(),
                a.ore_auth.to_account_info(),
                a.automation.to_account_info(),
                a.board.to_account_info(),
                a.config.to_account_info(),
                a.miner.to_account_info(),
                a.ore_round.to_account_info(),
                a.treasury.to_account_info(),
                a.system_program.to_account_info(),
                a.ore_program.to_account_info(),
                a.var.to_account_info(),
                a.entropy_program.to_account_info(),
            ],
            &[&[SEED_ORE_AUTH, wallet.as_ref(), &[abump]]],
        )?;
        let after = miner_sol(&ctx.accounts.miner, official)?;
        let (mut actual, mut actual_mask) = (0u64, 0u32);
        for i in 0..TILES {
            let d = after[i].checked_sub(before[i]).ok_or(E::OreMismatch)?;
            if d > 0 {
                actual = actual.checked_add(d).ok_or(E::Overflow)?;
                actual_mask |= 1 << i;
            }
        }
        let spent = auth_before.checked_sub(ctx.accounts.ore_auth.lamports()).ok_or(E::OreMismatch)?;
        let setup = spent.checked_sub(actual).ok_or(E::OreMismatch)?;
        let e = &mut ctx.accounts.entry.load_mut()?;
        require!(spent <= e.reserve, E::OreMismatch);
        e.setup = setup;
        e.deployed = actual;
        e.deployed_mask = actual_mask;
        Ok(())
    }

    #[instruction(discriminator = 9)]
    pub fn ore_settle_sol(ctx: Context<OreSettleSol>) -> Result<()> {
        let official = ctx.accounts.round.load()?.official_round;
        let board_round = {
            let b = ctx.accounts.board.try_borrow_data()?;
            rd_u64(&b, 8)?
        };
        let (wallet, abump) = {
            let e = &mut ctx.accounts.entry.load_mut()?;
            require_keys_eq!(e.round, ctx.accounts.round.key(), E::WrongPhase);
            require!(e.flags & F_SOL_SETTLED == 0, E::WrongPhase);
            // A market-only entry owns no part of the authority's balance.
            if e.mining_slots == 0 {
                e.flags |= F_DEPLOYED | F_SOL_SETTLED;
                return Ok(());
            }
            if e.flags & F_DEPLOYED == 0 {
                require!(board_round > official, E::WrongPhase);
                e.flags |= F_DEPLOYED;
            }
            (e.wallet, e.auth_bump)
        };
        let a = &ctx.accounts;
        let seeds: &[&[u8]] = &[SEED_ORE_AUTH, wallet.as_ref(), &[abump]];
        let (mkey, _) = Pubkey::find_program_address(&[b"miner", a.ore_auth.key().as_ref()], &ORE_PROGRAM);
        require_keys_eq!(a.miner.key(), mkey, E::OreMismatch);
        if !a.miner.data_is_empty() {
            {
                let m = a.miner.try_borrow_data()?;
                require!(rd_u64(&m, MINER_CHECKPOINT_ID)? == rd_u64(&m, MINER_ROUND_ID)?, E::WrongPhase);
            }
            let ix = Instruction {
                program_id: ORE_PROGRAM,
                accounts: vec![
                    AccountMeta::new(a.ore_auth.key(), true),
                    AccountMeta::new(a.board.key(), false),
                    AccountMeta::new(a.miner.key(), false),
                    AccountMeta::new_readonly(a.system_program.key(), false),
                    AccountMeta::new_readonly(a.ore_program.key(), false),
                ],
                data: vec![3],
            };
            invoke_signed(
                &ix,
                &[
                    a.ore_auth.to_account_info(),
                    a.board.to_account_info(),
                    a.miner.to_account_info(),
                    a.system_program.to_account_info(),
                    a.ore_program.to_account_info(),
                ],
                &[seeds],
            )?;
        }
        let total = a.ore_auth.lamports();
        {
            let e = &mut ctx.accounts.entry.load_mut()?;
            let unused = e
                .reserve
                .checked_sub(e.deployed)
                .and_then(|v| v.checked_sub(e.setup))
                .ok_or(E::Overflow)?;
            e.recovered = total.saturating_sub(unused);
            e.flags |= F_SOL_SETTLED;
        }
        if total > 0 {
            transfer(
                CpiContext::new_with_signer(
                    a.system_program.key(),
                    Transfer { from: a.ore_auth.to_account_info(), to: a.wallet.to_account_info() },
                    &[seeds],
                ),
                total,
            )?;
        }
        Ok(())
    }

    #[instruction(discriminator = 10)]
    pub fn ore_claim_ore(ctx: Context<OreClaimOre>) -> Result<()> {
        let (wallet, abump) = {
            let e = ctx.accounts.entry.load()?;
            (e.wallet, e.auth_bump)
        };
        let a = &ctx.accounts;
        {
            let w = a.wallet_ata.try_borrow_data()?;
            require!(*a.wallet_ata.owner == TOKEN_PROGRAM && w.len() == 165 && w[32..64] == wallet.to_bytes(), E::BadAccount);
        }
        let seeds: &[&[u8]] = &[SEED_ORE_AUTH, wallet.as_ref(), &[abump]];
        // The cranker fronts the authority token account's rent (ORE makes the
        // authority pay) and gets it back when the account is closed below.
        if a.auth_ata.data_is_empty() {
            transfer(
                CpiContext::new(
                    a.system_program.key(),
                    Transfer { from: a.cranker.to_account_info(), to: a.ore_auth.to_account_info() },
                ),
                Rent::get()?.minimum_balance(165),
            )?;
        }
        let mut data = vec![4u8];
        data.extend_from_slice(&10_000u64.to_le_bytes());
        let ix = Instruction {
            program_id: ORE_PROGRAM,
            accounts: vec![
                AccountMeta::new(a.ore_auth.key(), true),
                AccountMeta::new(a.board.key(), false),
                AccountMeta::new(a.miner.key(), false),
                AccountMeta::new(a.mint.key(), false),
                AccountMeta::new(a.auth_ata.key(), false),
                AccountMeta::new(a.treasury.key(), false),
                AccountMeta::new(a.treasury_ata.key(), false),
                AccountMeta::new_readonly(a.system_program.key(), false),
                AccountMeta::new_readonly(a.token_program.key(), false),
                AccountMeta::new_readonly(a.ata_program.key(), false),
                AccountMeta::new_readonly(a.ore_program.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.ore_auth.to_account_info(),
                a.board.to_account_info(),
                a.miner.to_account_info(),
                a.mint.to_account_info(),
                a.auth_ata.to_account_info(),
                a.treasury.to_account_info(),
                a.treasury_ata.to_account_info(),
                a.system_program.to_account_info(),
                a.token_program.to_account_info(),
                a.ata_program.to_account_info(),
                a.ore_program.to_account_info(),
            ],
            &[seeds],
        )?;
        let amount = rd_u64(&a.auth_ata.try_borrow_data()?, 64)?;
        require!(amount > 0, E::NothingToClaim);
        let mut td = vec![3u8];
        td.extend_from_slice(&amount.to_le_bytes());
        let tix = Instruction {
            program_id: TOKEN_PROGRAM,
            accounts: vec![
                AccountMeta::new(a.auth_ata.key(), false),
                AccountMeta::new(a.wallet_ata.key(), false),
                AccountMeta::new_readonly(a.ore_auth.key(), true),
            ],
            data: td,
        };
        invoke_signed(
            &tix,
            &[a.auth_ata.to_account_info(), a.wallet_ata.to_account_info(), a.ore_auth.to_account_info()],
            &[seeds],
        )?;
        let cix = Instruction {
            program_id: TOKEN_PROGRAM,
            accounts: vec![
                AccountMeta::new(a.auth_ata.key(), false),
                AccountMeta::new(a.cranker.key(), false),
                AccountMeta::new_readonly(a.ore_auth.key(), true),
            ],
            data: vec![9],
        };
        invoke_signed(
            &cix,
            &[a.auth_ata.to_account_info(), a.cranker.to_account_info(), a.ore_auth.to_account_info()],
            &[seeds],
        )?;
        Ok(())
    }

    #[instruction(discriminator = 11)]
    pub fn claim_market(ctx: Context<ClaimMarket>) -> Result<()> {
        let rent_min = Rent::get()?.minimum_balance(8 + core::mem::size_of::<RoundAcct>());
        let amount = {
            let e = &mut ctx.accounts.entry.load_mut()?;
            require_keys_eq!(e.round, ctx.accounts.round.key(), E::BadAccount);
            require_keys_eq!(e.wallet, ctx.accounts.wallet.key(), E::BadAccount);
            require_keys_eq!(e.rent_payer, ctx.accounts.rent_payer.key(), E::BadAccount);
            require!(e.flags & F_CLAIMED == 0, E::AlreadyDone);
            e.flags |= F_CLAIMED;
            e.deposit
        };
        let outstanding = {
            let r = &mut ctx.accounts.round.load_mut()?;
            let outstanding = r.pot.checked_sub(r.claimed).ok_or(E::Overflow)?;
            r.claimed = r.claimed.checked_add(amount).ok_or(E::Overflow)?;
            outstanding
        };
        let round = ctx.accounts.round.to_account_info();
        require!(amount <= outstanding && round.lamports() >= rent_min + outstanding, E::Overflow);
        **round.try_borrow_mut_lamports()? -= amount;
        **ctx.accounts.wallet.try_borrow_mut_lamports()? += amount;
        Ok(())
    }
}

fn authorize(signer: &Pubkey, owner: Pubkey, token: Option<&Account<SessionTokenV2>>, now: i64, round_end: i64) -> Result<()> {
    if *signer == owner {
        return Ok(());
    }
    let token = token.ok_or(E::Unauthorized)?;
    let (expected, _) = Pubkey::find_program_address(
        &[SessionTokenV2::SEED_PREFIX.as_bytes(), crate::ID.as_ref(), signer.as_ref(), owner.as_ref()],
        &session_keys::ID,
    );
    require_keys_eq!(token.key(), expected, E::Unauthorized);
    require_keys_eq!(token.authority, owner, E::Unauthorized);
    require_keys_eq!(token.target_program, crate::ID, E::Unauthorized);
    require_keys_eq!(token.session_signer, *signer, E::Unauthorized);
    require!(now < token.valid_until, E::Unauthorized);
    require!(token.valid_until - now <= MAX_SESSION_SECONDS, E::Unauthorized);
    require!(token.valid_until <= round_end, E::Unauthorized);
    Ok(())
}

fn ore_setup_cost(miner: &UncheckedAccount, authority: &Pubkey) -> Result<u64> {
    let (mkey, _) = Pubkey::find_program_address(&[b"miner", authority.as_ref()], &ORE_PROGRAM);
    require_keys_eq!(miner.key(), mkey, E::OreMismatch);
    if miner.data_is_empty() {
        return Ok(Rent::get()?.minimum_balance(MINER_LEN) + ORE_CHECKPOINT_FEE);
    }
    require!(*miner.owner == ORE_PROGRAM && miner.data_len() == MINER_LEN, E::OreMismatch);
    let d = miner.try_borrow_data()?;
    require!(rd_u64(&d, MINER_CHECKPOINT_ID)? == rd_u64(&d, MINER_ROUND_ID)?, E::WrongPhase);
    Ok(if rd_u64(&d, MINER_CHECKPOINT_FEE)? == 0 { ORE_CHECKPOINT_FEE } else { 0 })
}

fn miner_sol(miner: &UncheckedAccount, round_id: u64) -> Result<[u64; TILES]> {
    let mut sol = [0u64; TILES];
    if miner.data_is_empty() {
        return Ok(sol);
    }
    require!(*miner.owner == ORE_PROGRAM && miner.data_len() == MINER_LEN, E::OreMismatch);
    let d = miner.try_borrow_data()?;
    if rd_u64(&d, MINER_ROUND_ID)? != round_id {
        return Ok(sol);
    }
    for (i, s) in sol.iter_mut().enumerate() {
        *s = rd_u64(&d, MINER_SOL + 8 * i)?;
    }
    Ok(sol)
}

// ------------------------------------------------------------------ accounts

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct InitRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + core::mem::size_of::<RoundAcct>(), seeds = [SEED_ROUND, &round_id.to_le_bytes()], bump)]
    pub round: AccountLoader<'info, RoundAcct>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Join<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(mut)]
    pub round: AccountLoader<'info, RoundAcct>,
    #[account(init, payer = wallet, space = 8 + core::mem::size_of::<EntryAcct>(), seeds = [SEED_ENTRY, round.key().as_ref(), wallet.key().as_ref()], bump)]
    pub entry: AccountLoader<'info, EntryAcct>,
    #[account(mut, seeds = [SEED_ORE_AUTH, wallet.key().as_ref()], bump)]
    pub ore_auth: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: the authority's canonical ORE miner, verified in `ore_setup_cost`.
    pub miner: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SetSelection<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub entry: AccountLoader<'info, EntryAcct>,
    pub round: AccountLoader<'info, RoundAcct>,
    pub session_token: Option<Account<'info, SessionTokenV2>>,
}

#[derive(Accounts)]
pub struct VerifyPrice<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub round: AccountLoader<'info, RoundAcct>,
    /// CHECK: pinned Pyth Lazer program.
    #[account(address = pyth_lazer_solana_contract::ID)]
    pub pyth_program: UncheckedAccount<'info>,
    /// CHECK: pinned Pyth Lazer storage.
    #[account(address = pyth_lazer_solana_contract::STORAGE_ID)]
    pub pyth_storage: UncheckedAccount<'info>,
    /// CHECK: checked by the verifier against storage.
    #[account(mut)]
    pub pyth_treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: instructions sysvar.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestMapping<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub round: AccountLoader<'info, RoundAcct>,
    /// CHECK: the base-layer VRF queue, pinned.
    #[account(mut, address = DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct ConsumeMapping<'info> {
    #[account(mut)]
    pub round: AccountLoader<'info, RoundAcct>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateEntry<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: seed only; bound to the entry's data in the handler.
    pub wallet: UncheckedAccount<'info>,
    /// CHECK: seed only; bound to the entry's data in the handler.
    pub round: UncheckedAccount<'info>,
    /// CHECK: canonical entry PDA, checked in the handler.
    #[account(mut, del, seeds = [SEED_ENTRY, round.key().as_ref(), wallet.key().as_ref()], bump)]
    pub entry: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitUndelegate<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub entry: AccountLoader<'info, EntryAcct>,
}

#[derive(Accounts)]
pub struct OreDeploy<'info> {
    pub cranker: Signer<'info>,
    pub round: AccountLoader<'info, RoundAcct>,
    #[account(mut)]
    pub entry: AccountLoader<'info, EntryAcct>,
    #[account(mut, seeds = [SEED_ORE_AUTH, entry.load()?.wallet.as_ref()], bump = entry.load()?.auth_bump)]
    pub ore_auth: SystemAccount<'info>,
    /// CHECK: validated by ORE (automation PDA of the authority).
    #[account(mut)]
    pub automation: UncheckedAccount<'info>,
    /// CHECK: pinned ORE board.
    #[account(mut, address = ORE_BOARD)]
    pub board: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    pub config: UncheckedAccount<'info>,
    /// CHECK: validated by ORE (miner PDA of the authority).
    #[account(mut)]
    pub miner: UncheckedAccount<'info>,
    /// CHECK: validated by ORE (round PDA of the board's round).
    #[account(mut)]
    pub ore_round: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: pinned ORE program.
    #[account(address = ORE_PROGRAM)]
    pub ore_program: UncheckedAccount<'info>,
    /// CHECK: ORE entropy var, validated by ORE (first deploy of a round).
    #[account(mut)]
    pub var: UncheckedAccount<'info>,
    /// CHECK: entropy program, validated by ORE.
    pub entropy_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OreSettleSol<'info> {
    pub cranker: Signer<'info>,
    pub round: AccountLoader<'info, RoundAcct>,
    #[account(mut)]
    pub entry: AccountLoader<'info, EntryAcct>,
    /// CHECK: must be the entry's wallet.
    #[account(mut, address = entry.load()?.wallet @ E::WrongPhase)]
    pub wallet: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_ORE_AUTH, wallet.key().as_ref()], bump = entry.load()?.auth_bump)]
    pub ore_auth: SystemAccount<'info>,
    /// CHECK: pinned ORE board.
    #[account(mut, address = ORE_BOARD, owner = ORE_PROGRAM)]
    pub board: UncheckedAccount<'info>,
    /// CHECK: canonical miner, checked in the handler.
    #[account(mut)]
    pub miner: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: pinned ORE program.
    #[account(address = ORE_PROGRAM)]
    pub ore_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OreClaimOre<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    pub entry: AccountLoader<'info, EntryAcct>,
    #[account(mut, seeds = [SEED_ORE_AUTH, entry.load()?.wallet.as_ref()], bump = entry.load()?.auth_bump)]
    pub ore_auth: SystemAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub board: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub miner: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub mint: UncheckedAccount<'info>,
    /// CHECK: authority ATA, created/validated by ORE.
    #[account(mut)]
    pub auth_ata: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    #[account(mut)]
    pub treasury_ata: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: pinned SPL Token.
    #[account(address = TOKEN_PROGRAM)]
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: validated by ORE.
    pub ata_program: UncheckedAccount<'info>,
    /// CHECK: pinned ORE program.
    #[account(address = ORE_PROGRAM)]
    pub ore_program: UncheckedAccount<'info>,
    /// CHECK: token account owned by the entry wallet, checked in the handler.
    #[account(mut)]
    pub wallet_ata: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimMarket<'info> {
    #[account(mut)]
    pub round: AccountLoader<'info, RoundAcct>,
    #[account(mut, close = rent_payer)]
    pub entry: AccountLoader<'info, EntryAcct>,
    /// CHECK: must be the entry's wallet (checked in the handler).
    #[account(mut)]
    pub wallet: UncheckedAccount<'info>,
    /// CHECK: must be the entry's rent payer (checked in the handler).
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

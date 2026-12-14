//! Orbshot Phase 0 integration spikes (PRD §15.3 gates G1–G3, research plan Step 1).
//!
//! THROWAWAY CODE. Devnet only. Each instruction group proves one third-party
//! assumption the production program depends on:
//!   1. Pyth Pro signed exact-time price verification  (`verify_price`)
//!   2. PER private record: delegate → private permission → owner/session writes
//!      → clock probing → time-gated commit+undelegate    (`*_probe`)
//!   3. MagicBlock VRF request + scoped callback + PRD §6 pair selection (`*_pair`)
//! Nothing here holds player funds.

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use anchor_lang::system_program::{transfer, Transfer};
use ephemeral_rollups_sdk::{
    access_control::{
        instructions::CreateEphemeralPermissionCpi,
        structs::{
            EphemeralMembersArgs, EphemeralPermission, Member, PERMISSION_SEED, TX_BALANCES_FLAG,
            TX_LOGS_FLAG, TX_MESSAGE_FLAG,
        },
    },
    anchor::{commit, delegate, ephemeral, vrf, vrf_callback},
    consts::{EPHEMERAL_VAULT_ID, MAGIC_PROGRAM_ID, PERMISSION_PROGRAM_ID},
    cpi::DelegateConfig,
    ephem::MagicIntentBundleBuilder,
    vrf::{
        consts::DEFAULT_QUEUE,
        instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
};
use pyth_lazer_solana_contract::protocol::{
    api::Channel,
    payload::{PayloadData, PayloadPropertyValue},
    time::FixedRate,
};
use session_keys::SessionTokenV2;

declare_id!("HvgzkmZ3s8XcSGudHHvZeZB1K6ajCqNCr67NcLke4Wjw");

// ---------------------------------------------------------------- constants

pub const PROBE_SEED: &[u8] = b"probe";
pub const PRICE_PROBE_SEED: &[u8] = b"price_probe";
pub const PAIR_PROBE_SEED: &[u8] = b"pair_probe";

/// Grid limits (PRD §2.3): 81 cells, max 2 shots.
pub const MAX_CELL: u8 = 80;
pub const MAX_SHOTS: usize = 2;
/// Session tokens may not outlive this many seconds from now (PRD §7.3: 5 min).
pub const MAX_SESSION_SECONDS: i64 = 300;

/// Snapshot policy (PRD §2.1 / §5.1).
pub const EXPECTED_EXPONENT: i16 = -8;
pub const MAX_PRICE_MANTISSA: i64 = 1_000_000_000_000_000; // 10^15
pub const MAX_FEED_AGE_US: u64 = 1_000_000;
pub const MAX_CONF_BPS: i128 = 100;
pub const CHANNEL_INTERVAL_US: u64 = 200_000;

/// Candidate asset registry, sorted ascending (Pyth Lazer IDs, research A3.5).
pub const ASSETS: [u32; 6] = [1, 2, 6, 13, 14, 15]; // BTC ETH SOL DOGE XRP BNB
pub const PAIR_DOMAIN: &[u8] = b"orbshot:pair:v1";
pub const PAIR_MAX_ATTEMPTS: u32 = 32;

#[ephemeral]
#[program]
pub mod orbshot_spike {
    use super::*;

    // ============================================================ 1. PYTH

    /// Verify a Pyth Pro `solana`-format signed update and enforce the PRD §5.1
    /// snapshot policy. `message` MUST be the first argument so it sits at a
    /// fixed offset (8 discriminator + 4 vec len = 12) in the instruction data,
    /// where the preceding ed25519 instruction points.
    pub fn verify_price(
        ctx: Context<VerifyPrice>,
        message: Vec<u8>,
        expected_timestamp_us: u64,
        feed_a: u32,
        feed_b: u32,
    ) -> Result<()> {
        require!(feed_a < feed_b, SpikeError::WrongFeed);
        require!(
            expected_timestamp_us % CHANNEL_INTERVAL_US == 0,
            SpikeError::WrongTimestamp
        );

        // CPI into the official verifier: checks the ed25519 ix, trusted signer
        // registry, offsets and the "solana" format magic. Costs the storage's
        // single_update_fee (1 lamport on devnet as of 2026-12-14).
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
            0, // ed25519 instruction is instruction #0
            0, // first (only) signature
        )?
        .get();

        let data = PayloadData::deserialize_slice_le(&verified.payload)
            .map_err(|_| error!(SpikeError::InvalidOracleProof))?;

        // Channel and timestamp are inside the signed payload (research A3.6).
        require!(
            data.channel_id == Channel::FixedRate(FixedRate::RATE_200_MS).id(),
            SpikeError::WrongChannel
        );
        require!(
            data.timestamp_us.as_micros() == expected_timestamp_us,
            SpikeError::WrongTimestamp
        );
        // Exactly the two requested feeds, no substitutes, no extras.
        require!(data.feeds.len() == 2, SpikeError::WrongFeed);

        let probe = &mut ctx.accounts.price_probe;
        probe.payer = ctx.accounts.payer.key();
        probe.timestamp_us = expected_timestamp_us;
        probe.signer = verified.public_key;
        for (slot, want) in [feed_a, feed_b].into_iter().enumerate() {
            let feed = data
                .feeds
                .iter()
                .find(|f| f.feed_id.0 == want)
                .ok_or(error!(SpikeError::WrongFeed))?;
            let parsed = parse_feed(&feed.properties, expected_timestamp_us)?;
            probe.feeds[slot] = FeedObservation {
                feed_id: want,
                price: parsed.0,
                exponent: parsed.1,
                confidence: parsed.2,
                feed_update_us: parsed.3,
            };
            msg!(
                "feed {} price {} exp {} conf {} updated_us {}",
                want,
                parsed.0,
                parsed.1,
                parsed.2,
                parsed.3
            );
        }
        probe.verified_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    // ============================================================ 2. PER

    /// Base layer: create the probe (stand-in for a `ShotRecord`) and pre-fund
    /// the rent for its ER permission account (it pays for itself on the ER).
    pub fn init_probe(ctx: Context<InitProbe>, t_end: i64) -> Result<()> {
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.probe.to_account_info(),
                },
            ),
            ephemeral_rollups_sdk::ephemeral_accounts::rent(
                EphemeralPermission::size_of(1) as u32,
            ),
        )?;
        let probe = &mut ctx.accounts.probe;
        probe.owner = ctx.accounts.owner.key();
        probe.t_end = t_end;
        probe.revision = 0;
        probe.count = 0;
        probe.cells = [0; MAX_SHOTS];
        probe.sealed = false;
        probe.bump = ctx.bumps.probe;
        Ok(())
    }

    /// Base layer: delegate the probe to the TEE validator.
    pub fn delegate_probe(ctx: Context<DelegateProbe>) -> Result<()> {
        let validator = ctx.accounts.validator.as_ref().map(|v| v.key());
        ctx.accounts.delegate_probe(
            &ctx.accounts.payer,
            &[PROBE_SEED, ctx.accounts.owner.key().as_ref()],
            DelegateConfig {
                validator,
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// ER: create the per-account permission, private from birth, with the
    /// owner as the only member (research A3.1). Anyone may call; the content
    /// is fixed by the program, not the caller.
    pub fn init_permission(ctx: Context<PermissionCtx>) -> Result<()> {
        if ctx.accounts.permission.lamports() > 0 {
            msg!("permission exists");
            return Ok(());
        }
        let owner = ctx.accounts.probe.owner;
        let bump = ctx.accounts.probe.bump;
        let seeds: &[&[u8]] = &[PROBE_SEED, owner.as_ref(), &[bump]];
        CreateEphemeralPermissionCpi {
            payer: ctx.accounts.probe.to_account_info(),
            permissioned_account: ctx.accounts.probe.to_account_info(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            args: EphemeralMembersArgs {
                is_private: true,
                members: vec![Member {
                    flags: TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG,
                    pubkey: owner,
                }],
            },
        }
        .invoke_signed(&[seeds])?;
        Ok(())
    }

    /// ER: full replacement of the shot list (PRD §7.2) by the owner or a
    /// valid SessionTokenV2 signer. Records the PER clock for drift analysis.
    pub fn write_probe(ctx: Context<WriteProbe>, revision: u32, cells: Vec<u8>) -> Result<()> {
        authorize_owner_or_session(
            &ctx.accounts.signer,
            ctx.accounts.probe.owner,
            ctx.accounts.session_token.as_ref(),
        )?;
        let clock = Clock::get()?;
        let probe = &mut ctx.accounts.probe;
        require!(!probe.sealed, SpikeError::InputClosed);
        require!(clock.unix_timestamp < probe.t_end, SpikeError::InputClosed);
        require!(cells.len() <= MAX_SHOTS, SpikeError::InvalidShotCount);
        for (i, c) in cells.iter().enumerate() {
            require!(*c <= MAX_CELL, SpikeError::InvalidCell);
            if i > 0 {
                require!(cells[i - 1] < *c, SpikeError::DuplicateCell); // strictly ascending
            }
        }
        require!(
            revision == probe.revision.checked_add(1).ok_or(SpikeError::Overflow)?,
            SpikeError::InvalidRevision
        );
        probe.revision = revision;
        probe.count = cells.len() as u8;
        probe.cells = [0; MAX_SHOTS];
        probe.cells[..cells.len()].copy_from_slice(&cells);
        probe.last_clock = clock.unix_timestamp;
        probe.last_slot = clock.slot;
        probe.write_count = probe.write_count.saturating_add(1);
        msg!("probe clock {} slot {}", clock.unix_timestamp, clock.slot);
        Ok(())
    }

    /// Any layer: record Clock for drift measurement (writes only when delegated
    /// on ER; on base it just logs).
    pub fn clock_probe(_ctx: Context<ClockProbe>) -> Result<()> {
        let clock = Clock::get()?;
        msg!(
            "clock unix {} slot {} epoch {}",
            clock.unix_timestamp,
            clock.slot,
            clock.epoch
        );
        Ok(())
    }

    /// ER: seal and return. Gated by the ER clock (research A3.8): nothing can
    /// leave the TEE before `t_end`.
    pub fn seal_and_return(ctx: Context<SealAndReturn>) -> Result<()> {
        let clock = Clock::get()?;
        require!(
            clock.unix_timestamp >= ctx.accounts.probe.t_end,
            SpikeError::RevealTooEarly
        );
        ctx.accounts.probe.sealed = true;
        ctx.accounts.probe.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.probe.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    // ============================================================ 3. VRF

    /// Base layer: request randomness once per pair probe. The caller seed is
    /// derived from program state, never supplied by a player (research A3.3).
    pub fn request_pair(ctx: Context<RequestPair>, nonce: u64) -> Result<()> {
        let probe = &mut ctx.accounts.pair_probe;
        require!(!probe.requested, SpikeError::VrfAlreadyRequested);
        probe.payer = ctx.accounts.payer.key();
        probe.nonce = nonce;
        probe.requested = true;
        probe.requested_at = Clock::get()?.unix_timestamp;
        let probe_key = probe.key();
        let seed = hashv(&[PAIR_DOMAIN, probe_key.as_ref(), &nonce.to_le_bytes()]).to_bytes();

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: instruction::ConsumePair::DISCRIMINATOR.to_vec(),
                caller_seed: seed,
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: probe_key,
                    is_signer: false,
                    is_writable: true,
                }]),
                ..Default::default()
            },
            ctx.accounts.program_identity.key(),
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    /// VRF callback (scoped identity enforced by `#[vrf_callback]`). Late or
    /// duplicate callbacks are a no-op, never an error (research A3.3).
    pub fn consume_pair(ctx: Context<ConsumePair>, randomness: [u8; 32]) -> Result<()> {
        let probe = &mut ctx.accounts.pair_probe;
        if !probe.requested || probe.fulfilled {
            msg!("ignoring unexpected VRF callback");
            return Ok(());
        }
        let (x, y) = select_pair(&probe.key(), &randomness, &ASSETS)?;
        probe.randomness = randomness;
        probe.asset_x = x;
        probe.asset_y = y;
        probe.fulfilled = true;
        probe.fulfilled_at = Clock::get()?.unix_timestamp;
        msg!("pair selected x={} y={}", x, y);
        Ok(())
    }
}

// ================================================================== helpers

/// Returns (price, exponent, confidence, feed_update_us) after PRD §5.1 checks.
fn parse_feed(props: &[PayloadPropertyValue], snapshot_us: u64) -> Result<(i64, i16, i64, u64)> {
    let mut price = None;
    let mut exponent = None;
    let mut confidence = None;
    let mut updated = None;
    for p in props {
        match p {
            PayloadPropertyValue::Price(v) => price = Some(v.map(|x| x.mantissa_i64())),
            PayloadPropertyValue::Exponent(v) => exponent = Some(*v),
            PayloadPropertyValue::Confidence(v) => confidence = Some(v.map(|x| x.mantissa_i64())),
            PayloadPropertyValue::FeedUpdateTimestamp(v) => updated = Some(v.map(|t| t.as_micros())),
            _ => {}
        }
    }
    // Every field is mandatory; a missing property fails certification.
    let price = price.flatten().ok_or(error!(SpikeError::InvalidPrice))?;
    let exponent = exponent.ok_or(error!(SpikeError::WrongExponent))?;
    let confidence = confidence.flatten().ok_or(error!(SpikeError::BadConfidence))?;
    let updated = updated.flatten().ok_or(error!(SpikeError::StalePrice))?;

    require!(price > 0 && price <= MAX_PRICE_MANTISSA, SpikeError::InvalidPrice);
    require!(exponent == EXPECTED_EXPONENT, SpikeError::WrongExponent);
    require!(confidence >= 0, SpikeError::BadConfidence);
    require!(
        (confidence as i128) * 10_000 <= (price as i128) * MAX_CONF_BPS,
        SpikeError::BadConfidence
    );
    require!(updated <= snapshot_us, SpikeError::StalePrice); // no future data
    require!(snapshot_us - updated <= MAX_FEED_AGE_US, SpikeError::StalePrice);
    Ok((price, exponent, confidence, updated))
}

/// PRD §7.3: owner wallet, or a SessionTokenV2 scoped to this program, this
/// owner and this signer, unexpired and short-lived.
fn authorize_owner_or_session(
    signer: &Signer,
    owner: Pubkey,
    token: Option<&Account<SessionTokenV2>>,
) -> Result<()> {
    if signer.key() == owner {
        return Ok(());
    }
    let token = token.ok_or(error!(SpikeError::UnauthorizedSession))?;
    let (expected, _) = Pubkey::find_program_address(
        &[
            SessionTokenV2::SEED_PREFIX.as_bytes(),
            crate::ID.as_ref(),
            signer.key().as_ref(),
            owner.as_ref(),
        ],
        &session_keys::ID,
    );
    let now = Clock::get()?.unix_timestamp;
    require_keys_eq!(token.key(), expected, SpikeError::UnauthorizedSession);
    require_keys_eq!(token.authority, owner, SpikeError::UnauthorizedSession);
    require_keys_eq!(token.target_program, crate::ID, SpikeError::UnauthorizedSession);
    require_keys_eq!(token.session_signer, signer.key(), SpikeError::UnauthorizedSession);
    require!(now < token.valid_until, SpikeError::UnauthorizedSession);
    require!(
        token.valid_until - now <= MAX_SESSION_SECONDS,
        SpikeError::UnauthorizedSession
    );
    Ok(())
}

/// PRD §6: uniform over unordered pairs via SHA-256 rejection sampling.
pub fn select_pair(round: &Pubkey, randomness: &[u8; 32], assets: &[u32]) -> Result<(u32, u32)> {
    let n = assets.len() as u64;
    require!(n >= 2, SpikeError::InvalidRoster);
    let m = n * (n - 1) / 2;
    let limit: u128 = ((1u128 << 64) / m as u128) * m as u128;
    for counter in 0..PAIR_MAX_ATTEMPTS {
        let h = hashv(&[PAIR_DOMAIN, round.as_ref(), randomness, &counter.to_le_bytes()]);
        let word = u64::from_le_bytes(h.to_bytes()[..8].try_into().unwrap());
        if (word as u128) >= limit {
            continue;
        }
        let mut idx = word % m;
        for i in 0..n {
            let row = n - 1 - i;
            if idx < row {
                let j = i + 1 + idx;
                return Ok((assets[i as usize], assets[j as usize]));
            }
            idx -= row;
        }
    }
    err!(SpikeError::PairSelectionExhausted)
}

// ================================================================== accounts

#[derive(Accounts)]
pub struct VerifyPrice<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + PriceProbe::INIT_SPACE,
        seeds = [PRICE_PROBE_SEED, payer.key().as_ref()],
        bump
    )]
    pub price_probe: Account<'info, PriceProbe>,
    /// CHECK: address pinned to the official verifier program.
    #[account(address = pyth_lazer_solana_contract::ID)]
    pub pyth_program: UncheckedAccount<'info>,
    /// CHECK: address pinned; deserialized and validated by the verifier.
    #[account(address = pyth_lazer_solana_contract::STORAGE_ID)]
    pub pyth_storage: UncheckedAccount<'info>,
    /// CHECK: checked by the verifier (`has_one = treasury` on storage).
    #[account(mut)]
    pub pyth_treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: address pinned to the instructions sysvar.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct InitProbe<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Probe::INIT_SPACE,
        seeds = [PROBE_SEED, owner.key().as_ref()],
        bump
    )]
    pub probe: Account<'info, Probe>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateProbe<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: only used as a PDA seed.
    pub owner: UncheckedAccount<'info>,
    /// CHECK: the probe PDA to delegate.
    #[account(mut, del, seeds = [PROBE_SEED, owner.key().as_ref()], bump)]
    pub probe: UncheckedAccount<'info>,
    /// CHECK: validator identity, checked by the delegation program.
    pub validator: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct PermissionCtx<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [PROBE_SEED, probe.owner.as_ref()], bump = probe.bump)]
    pub probe: Account<'info, Probe>,
    /// CHECK: PDA of the permission program for this probe.
    #[account(
        mut,
        seeds = [PERMISSION_SEED, probe.key().as_ref()],
        bump,
        seeds::program = PERMISSION_PROGRAM_ID,
    )]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: pinned.
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: pinned.
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: pinned.
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct WriteProbe<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [PROBE_SEED, probe.owner.as_ref()], bump = probe.bump)]
    pub probe: Account<'info, Probe>,
    pub session_token: Option<Account<'info, SessionTokenV2>>,
}

#[derive(Accounts)]
pub struct ClockProbe<'info> {
    pub signer: Signer<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct SealAndReturn<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [PROBE_SEED, probe.owner.as_ref()], bump = probe.bump)]
    pub probe: Account<'info, Probe>,
}

#[vrf]
#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct RequestPair<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + PairProbe::INIT_SPACE,
        seeds = [PAIR_PROBE_SEED, payer.key().as_ref(), &nonce.to_le_bytes()],
        bump
    )]
    pub pair_probe: Account<'info, PairProbe>,
    /// CHECK: the base-layer VRF queue.
    #[account(mut, address = DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct ConsumePair<'info> {
    #[account(mut)]
    pub pair_probe: Account<'info, PairProbe>,
}

// ================================================================== state

#[account]
#[derive(InitSpace)]
pub struct PriceProbe {
    pub payer: Pubkey,
    pub signer: Pubkey,
    pub timestamp_us: u64,
    pub verified_at: i64,
    pub feeds: [FeedObservation; 2],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct FeedObservation {
    pub feed_id: u32,
    pub price: i64,
    pub exponent: i16,
    pub confidence: i64,
    pub feed_update_us: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Probe {
    pub owner: Pubkey,
    pub t_end: i64,
    pub revision: u32,
    pub count: u8,
    pub cells: [u8; MAX_SHOTS],
    pub last_clock: i64,
    pub last_slot: u64,
    pub write_count: u32,
    pub sealed: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PairProbe {
    pub payer: Pubkey,
    pub nonce: u64,
    pub requested: bool,
    pub fulfilled: bool,
    pub requested_at: i64,
    pub fulfilled_at: i64,
    pub randomness: [u8; 32],
    pub asset_x: u32,
    pub asset_y: u32,
}

#[error_code]
pub enum SpikeError {
    #[msg("invalid oracle proof")]
    InvalidOracleProof,
    #[msg("wrong channel")]
    WrongChannel,
    #[msg("wrong timestamp")]
    WrongTimestamp,
    #[msg("wrong feed")]
    WrongFeed,
    #[msg("invalid price")]
    InvalidPrice,
    #[msg("wrong exponent")]
    WrongExponent,
    #[msg("bad confidence")]
    BadConfidence,
    #[msg("stale price")]
    StalePrice,
    #[msg("input closed")]
    InputClosed,
    #[msg("invalid shot count")]
    InvalidShotCount,
    #[msg("invalid cell")]
    InvalidCell,
    #[msg("duplicate or unsorted cell")]
    DuplicateCell,
    #[msg("invalid revision")]
    InvalidRevision,
    #[msg("unauthorized session")]
    UnauthorizedSession,
    #[msg("reveal too early")]
    RevealTooEarly,
    #[msg("VRF already requested")]
    VrfAlreadyRequested,
    #[msg("invalid roster")]
    InvalidRoster,
    #[msg("pair selection exhausted")]
    PairSelectionExhausted,
    #[msg("arithmetic overflow")]
    Overflow,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_selection_is_deterministic_distinct_and_ordered() {
        let round = Pubkey::new_from_array([7u8; 32]);
        let mut seen = std::collections::BTreeSet::new();
        for r in 0u8..=255 {
            let (x, y) = select_pair(&round, &[r; 32], &ASSETS).unwrap();
            assert!(x < y, "lower asset id must be X");
            assert!(ASSETS.contains(&x) && ASSETS.contains(&y));
            assert_eq!((x, y), select_pair(&round, &[r; 32], &ASSETS).unwrap());
            seen.insert((x, y));
        }
        assert_eq!(seen.len(), 15, "all 15 pairs reachable for 6 assets");
    }
}

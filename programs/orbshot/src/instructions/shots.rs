//! Private shot lane (PRD §7, §8.2): blank records on base, delegation to
//! the TEE validator, readiness verified on base, writes and sealed return
//! inside the PER.
//!
//! Lane safety: a record is `armed` only by `delegate_shot`, in the same
//! instruction that hands it to the delegation program, and it comes back
//! `sealed`. While delegated, base sees it owned by the delegation program,
//! so Anchor refuses it. `replace_shots` and `seal_and_return_shot` therefore
//! can only ever execute inside the PER.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};
use ephemeral_rollups_sdk::{
    access_control::{
        instructions::CreateEphemeralPermissionCpi,
        structs::{
            EphemeralMembersArgs, EphemeralPermission, Member, PERMISSION_SEED, TX_BALANCES_FLAG,
            TX_LOGS_FLAG, TX_MESSAGE_FLAG,
        },
    },
    anchor::{commit, delegate},
    consts::{DELEGATION_PROGRAM_ID, EPHEMERAL_VAULT_ID, MAGIC_PROGRAM_ID, PERMISSION_PROGRAM_ID},
    cpi::DelegateConfig,
    dlp_api::state::DelegationRecord,
    ephem::{FoldableIntentBuilder, MagicIntentBundleBuilder},
};
use session_keys::SessionTokenV2;

use crate::errors::OrbshotError;
use crate::events::*;
use crate::math::{self, low_mask};
use crate::seeds;
use crate::state::*;

/// MagicBlock devnet TEE validator (`devnet-tee.magicblock.app`). Records are
/// delegated to this identity only; `mark_ready` verifies it on base.
pub const TEE_VALIDATOR: Pubkey = pubkey!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
/// Periodic commits would publish private state mid-round: never enabled.
pub const NO_PERIODIC_COMMITS: u32 = u32::MAX;
/// Session tokens may not outlive this many seconds from the write (PRD §7.3).
pub const MAX_SESSION_SECONDS: i64 = 300;

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

// =============================================================== base: init

#[derive(Accounts)]
pub struct InitShot<'info> {
    /// Storage sponsor: pays the record and its future permission rent.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
    #[account(seeds = [seeds::RULES, &round.rules_version.to_le_bytes()], bump = rules.bump)]
    pub rules: Box<Account<'info, Rules>>,
    #[account(
        seeds = [seeds::ENTRY, round.key().as_ref(), entry.wallet.as_ref()],
        bump = entry.bump,
        has_one = round @ OrbshotError::WrongRound,
    )]
    pub entry: Box<Account<'info, Entry>>,
    #[account(
        init,
        payer = payer,
        space = 8 + ShotRecord::INIT_SPACE,
        seeds = [seeds::SHOT, round.key().as_ref(), entry.wallet.as_ref()],
        bump,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
    pub system_program: Program<'info, System>,
}

/// Permissionless while PREPARING: exactly one blank record per seat (the
/// `init` constraint makes a second one impossible). No choices are inputs.
pub fn init_shot_handler(ctx: Context<InitShot>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Preparing, OrbshotError::WrongPhase);
    require!(now()? < round.prep_deadline, OrbshotError::PrepExpired);

    // The record pays for its own ER permission account later (it signs the
    // CPI as payer), so fund that rent now.
    let permission_rent = ephemeral_rollups_sdk::ephemeral_accounts::rent(EphemeralPermission::size_of(1) as u32);
    transfer(
        CpiContext::new(
            ctx.accounts.system_program.key(),
            Transfer {
                from: ctx.accounts.payer.to_account_info(),
                to: ctx.accounts.shot.to_account_info(),
            },
        ),
        permission_rent,
    )?;

    let entry = &ctx.accounts.entry;
    ctx.accounts.shot.set_inner(ShotRecord {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.shot,
        round: round.key(),
        wallet: entry.wallet,
        seat: entry.seat,
        rules_hash: round.rules_hash,
        max_shots: ctx.accounts.rules.rules.max_shots,
        armed: false,
        t0: 0,
        t_lock: 0,
        t_end: 0,
        revision: 0,
        count: 0,
        cells: [0; 2],
        last_accepted_at: 0,
        sealed: false,
        sealed_at: 0,
        rent_payer: ctx.accounts.payer.key(),
    });
    round.shot_bitmap |= 1u32 << entry.seat;
    Ok(())
}

// =========================================================== base: delegate

#[delegate]
#[derive(Accounts)]
pub struct DelegateShot<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [seeds::ROUND, &round.round_id.to_le_bytes()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    /// CHECK: only a seed; binding to the record is checked from its data.
    pub wallet: UncheckedAccount<'info>,
    /// CHECK: the canonical record PDA, deserialized and checked in the handler.
    #[account(mut, del, seeds = [seeds::SHOT, round.key().as_ref(), wallet.key().as_ref()], bump)]
    pub shot: UncheckedAccount<'info>,
    /// CHECK: pinned TEE validator identity.
    #[account(address = TEE_VALIDATOR @ OrbshotError::InvalidDelegation)]
    pub validator: UncheckedAccount<'info>,
}

/// Permissionless once SCHEDULED and before t0. Copies the frozen schedule
/// into the blank record, arms it and delegates it to the TEE validator with
/// periodic commits disabled. Delegation snapshots the bytes as they are now.
pub fn delegate_shot_handler(ctx: Context<DelegateShot>) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(round.status == RoundStatus::Scheduled, OrbshotError::WrongPhase);
    require!(now()? < round.t0, OrbshotError::NotReady);
    let shot_info = ctx.accounts.shot.to_account_info();
    require_keys_eq!(*shot_info.owner, crate::ID, OrbshotError::InvalidDelegation);
    let seat;
    {
        let mut data = shot_info.try_borrow_mut_data()?;
        let mut rec = ShotRecord::try_deserialize(&mut &data[..])?;
        require_keys_eq!(rec.round, round.key(), OrbshotError::WrongRound);
        require!(!rec.armed && rec.revision == 0 && !rec.sealed, OrbshotError::InvalidDelegation);
        rec.armed = true;
        rec.t0 = round.t0;
        rec.t_lock = round.t_lock;
        rec.t_end = round.t_end;
        seat = rec.seat;
        rec.try_serialize(&mut &mut data[..])?;
    }
    let round_key = round.key();
    let wallet = ctx.accounts.wallet.key();
    ctx.accounts.delegate_shot(
        &ctx.accounts.payer,
        &[seeds::SHOT, round_key.as_ref(), wallet.as_ref()],
        DelegateConfig { commit_frequency_ms: NO_PERIODIC_COMMITS, validator: Some(TEE_VALIDATOR) },
    )?;
    emit!(ShotDelegated { version: EVENT_VERSION, round_id: round.round_id, seat });
    Ok(())
}

// ========================================================= base: mark_ready

#[derive(Accounts)]
pub struct MarkReady<'info> {
    #[account(
        mut,
        seeds = [seeds::ROUND, &round.round_id.to_le_bytes()],
        bump = round.bump,
    )]
    pub round: Box<Account<'info, Round>>,
}

/// Permissionless, before t0, in as many batches as needed. For each listed
/// seat, `remaining_accounts` holds `[shot, delegation_record]`. Verified from
/// chain state only (no backend assertion): the record is the canonical PDA,
/// owned by the delegation program, delegated to the TEE validator by this
/// program with periodic commits off, and its snapshot is the armed, blank
/// record with this round's schedule. When every seat is verified the round
/// is ready.
pub fn mark_ready_handler<'info>(ctx: Context<'info, MarkReady<'info>>, seats: Vec<u8>) -> Result<()> {
    let round_key = ctx.accounts.round.key();
    let round = &mut ctx.accounts.round;
    require!(round.status == RoundStatus::Scheduled, OrbshotError::WrongPhase);
    require!(now()? < round.t0, OrbshotError::NotReady);
    require!(ctx.remaining_accounts.len() == seats.len() * 2, OrbshotError::InvalidDelegation);

    for (i, &seat) in seats.iter().enumerate() {
        require!(seat < round.entry_count, OrbshotError::InvalidRoster);
        let shot = &ctx.remaining_accounts[2 * i];
        let record = &ctx.remaining_accounts[2 * i + 1];
        let wallet = round.roster[seat as usize];
        let (want_shot, _) =
            Pubkey::find_program_address(&[seeds::SHOT, round_key.as_ref(), wallet.as_ref()], &crate::ID);
        require_keys_eq!(shot.key(), want_shot, OrbshotError::InvalidDelegation);
        require_keys_eq!(*shot.owner, DELEGATION_PROGRAM_ID, OrbshotError::InvalidDelegation);
        let (want_record, _) =
            Pubkey::find_program_address(&[b"delegation", shot.key.as_ref()], &DELEGATION_PROGRAM_ID);
        require_keys_eq!(record.key(), want_record, OrbshotError::InvalidDelegation);
        require_keys_eq!(*record.owner, DELEGATION_PROGRAM_ID, OrbshotError::InvalidDelegation);
        {
            let data = record.try_borrow_data()?;
            let rec = DelegationRecord::try_from_bytes_with_discriminator(&data)
                .map_err(|_| error!(OrbshotError::InvalidDelegation))?;
            require!(rec.authority.to_bytes() == TEE_VALIDATOR.to_bytes(), OrbshotError::InvalidDelegation);
            require!(rec.owner.to_bytes() == crate::ID.to_bytes(), OrbshotError::InvalidDelegation);
            require!(rec.commit_frequency_ms == NO_PERIODIC_COMMITS as u64, OrbshotError::InvalidDelegation);
        }
        let data = shot.try_borrow_data()?;
        let rec = ShotRecord::try_deserialize(&mut &data[..]).map_err(|_| error!(OrbshotError::InvalidDelegation))?;
        require!(
            rec.round == round_key
                && rec.wallet == wallet
                && rec.seat == seat
                && rec.armed
                && !rec.sealed
                && rec.revision == 0
                && rec.count == 0
                && (rec.t0, rec.t_lock, rec.t_end) == (round.t0, round.t_lock, round.t_end),
            OrbshotError::InvalidDelegation
        );
        round.delegated_bitmap |= 1u32 << seat;
    }

    if !round.ready && round.delegated_bitmap == low_mask(round.entry_count) {
        round.ready = true;
        emit!(RoundReady { version: EVENT_VERSION, round_id: round.round_id });
    }
    Ok(())
}

// ============================================================ PER: permission

#[derive(Accounts)]
pub struct InitPermission<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [seeds::SHOT, shot.round.as_ref(), shot.wallet.as_ref()],
        bump = shot.bump,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
    /// CHECK: the permission PDA for this record.
    #[account(
        mut,
        seeds = [PERMISSION_SEED, shot.key().as_ref()],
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

/// PER, permissionless and idempotent. The record itself signs and pays, so
/// the content is fixed by the program: private from birth, the owning
/// wallet the only member, no authority flag for anyone.
pub fn init_permission_handler(ctx: Context<InitPermission>) -> Result<()> {
    require!(ctx.accounts.shot.armed, OrbshotError::InvalidExecutionLane);
    // Idempotent only for the real thing: an account merely holding lamports
    // (e.g. pre-funded by a stranger) is not a permission, so creation is
    // attempted and fails loudly instead of silently leaving the record public.
    let shot_key = ctx.accounts.shot.key();
    if *ctx.accounts.permission.owner == PERMISSION_PROGRAM_ID {
        require_private(&ctx.accounts.permission.to_account_info(), &shot_key)?;
        msg!("permission exists");
        return Ok(());
    }
    let shot = &ctx.accounts.shot;
    let (round, wallet, bump) = (shot.round, shot.wallet, shot.bump);
    let signer_seeds: &[&[u8]] = &[seeds::SHOT, round.as_ref(), wallet.as_ref(), &[bump]];
    CreateEphemeralPermissionCpi {
        payer: ctx.accounts.shot.to_account_info(),
        permissioned_account: ctx.accounts.shot.to_account_info(),
        permission: ctx.accounts.permission.to_account_info(),
        vault: ctx.accounts.ephemeral_vault.to_account_info(),
        magic_program: ctx.accounts.magic_program.to_account_info(),
        permission_program: ctx.accounts.permission_program.to_account_info(),
        args: EphemeralMembersArgs {
            is_private: true,
            members: vec![Member { flags: TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG, pubkey: wallet }],
        },
    }
    .invoke_signed(&[signer_seeds])?;
    Ok(())
}

// ================================================================ PER: shots

#[derive(Accounts)]
pub struct ReplaceShots<'info> {
    /// The owning wallet, or a session signer for it.
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [seeds::SHOT, shot.round.as_ref(), shot.wallet.as_ref()],
        bump = shot.bump,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
    /// CHECK: must be this record's private permission (checked in handler).
    #[account(seeds = [PERMISSION_SEED, shot.key().as_ref()], bump, seeds::program = PERMISSION_PROGRAM_ID)]
    pub permission: UncheckedAccount<'info>,
    pub session_token: Option<Account<'info, SessionTokenV2>>,
}

/// PRD §7.3: the owning wallet, or a SessionTokenV2 scoped to this program,
/// this wallet and this signer, unexpired and short-lived.
///
/// Round scope (ORB-ENG-002 §7): the token must expire no later than this
/// round's `t_end`. Rounds never overlap (one active round; the next round's
/// t0 is after this round's t_end), so a token usable here is expired before
/// any other round accepts input: a leaked or reused session key cannot write
/// a later round's record.
pub fn authorize_owner_or_session(
    signer: &Pubkey,
    owner: Pubkey,
    token: Option<&Account<SessionTokenV2>>,
    now: i64,
    round_end: i64,
) -> Result<()> {
    if *signer == owner {
        return Ok(());
    }
    let token = token.ok_or(error!(OrbshotError::UnauthorizedSession))?;
    let (expected, _) = Pubkey::find_program_address(
        &[SessionTokenV2::SEED_PREFIX.as_bytes(), crate::ID.as_ref(), signer.as_ref(), owner.as_ref()],
        &session_keys::ID,
    );
    require_keys_eq!(token.key(), expected, OrbshotError::UnauthorizedSession);
    require_keys_eq!(token.authority, owner, OrbshotError::UnauthorizedSession);
    require_keys_eq!(token.target_program, crate::ID, OrbshotError::UnauthorizedSession);
    require_keys_eq!(token.session_signer, *signer, OrbshotError::UnauthorizedSession);
    require!(now < token.valid_until, OrbshotError::UnauthorizedSession);
    require!(token.valid_until - now <= MAX_SESSION_SECONDS, OrbshotError::UnauthorizedSession);
    require!(token.valid_until <= round_end, OrbshotError::UnauthorizedSession);
    Ok(())
}

/// The record's permission exists, is private and covers this record.
fn require_private(permission: &AccountInfo, shot: &Pubkey) -> Result<()> {
    require_keys_eq!(*permission.owner, PERMISSION_PROGRAM_ID, OrbshotError::InvalidDelegation);
    let data = permission.try_borrow_data()?;
    let p = EphemeralPermission::from_bytes(&data).map_err(|_| error!(OrbshotError::InvalidDelegation))?;
    require!(p.private, OrbshotError::InvalidDelegation);
    require!(p.permissioned_account.to_bytes() == shot.to_bytes(), OrbshotError::InvalidDelegation);
    Ok(())
}

/// PER: full replacement of the shot list (PRD §7.2). Accepted only inside
/// `[t0, t_lock)` on the PER clock, with the next revision, into a record
/// whose private permission exists. Zero cells clears the list.
pub fn replace_shots_handler(ctx: Context<ReplaceShots>, revision: u32, cells: Vec<u8>) -> Result<()> {
    let clock = Clock::get()?;
    let shot_key = ctx.accounts.shot.key();
    let shot = &mut ctx.accounts.shot;
    require!(shot.armed, OrbshotError::InvalidExecutionLane);
    require!(!shot.sealed, OrbshotError::InputClosed);
    authorize_owner_or_session(
        ctx.accounts.signer.key,
        shot.wallet,
        ctx.accounts.session_token.as_ref(),
        clock.unix_timestamp,
        shot.t_end,
    )?;
    require!(
        shot.t0 <= clock.unix_timestamp && clock.unix_timestamp < shot.t_lock,
        OrbshotError::InputClosed
    );
    require_private(&ctx.accounts.permission.to_account_info(), &shot_key)?;
    require!(cells.len() <= shot.max_shots as usize, OrbshotError::InvalidShotCount);
    if !cells.is_empty() {
        math::validate_cells(&cells)?;
    }
    require!(
        Some(revision) == shot.revision.checked_add(1),
        OrbshotError::InvalidRevision
    );
    shot.revision = revision;
    shot.count = cells.len() as u8;
    shot.cells = [0; 2];
    shot.cells[..cells.len()].copy_from_slice(&cells);
    shot.last_accepted_at = clock.unix_timestamp;
    Ok(())
}

// ============================================================ PER: seal+return

#[commit]
#[derive(Accounts)]
pub struct SealAndReturnShot<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [seeds::SHOT, shot.round.as_ref(), shot.wallet.as_ref()],
        bump = shot.bump,
    )]
    pub shot: Box<Account<'info, ShotRecord>>,
}

/// PER, permissionless, at or after t_end on the PER clock: seal and return
/// the record to base through this program's own commit+undelegate. No caller
/// input reaches the record.
pub fn seal_and_return_shot_handler(ctx: Context<SealAndReturnShot>) -> Result<()> {
    let now = now()?;
    let shot = &mut ctx.accounts.shot;
    require!(shot.armed, OrbshotError::InvalidExecutionLane);
    require!(now >= shot.t_end, OrbshotError::RevealTooEarly);
    if !shot.sealed {
        shot.sealed = true;
        shot.sealed_at = now;
    }
    shot.exit(&crate::ID)?;
    MagicIntentBundleBuilder::new(
        ctx.accounts.payer.to_account_info(),
        ctx.accounts.magic_context.to_account_info(),
        ctx.accounts.magic_program.to_account_info(),
    )
    .commit_and_undelegate(&[ctx.accounts.shot.to_account_info()])
    .build_and_invoke()?;
    Ok(())
}

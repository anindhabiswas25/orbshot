//! Official ORE adapter (pinned deployment, layouts @ 0dcb5c7). Every read
//! checks owner, address, discriminator and length; every CPI passes exact
//! pinned accounts. The authority is the system-owned `["ore-auth", wallet]`
//! PDA, so ORE's own rules attribute each position to exactly one wallet.

use crate::consts::*;
use crate::error::E;
use crate::state::Config;
use crate::validate::{is, rd_u64, R};
use orbshot_spec::map::TILES;
use pinocchio::cpi::{invoke_signed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use pinocchio::{AccountView, Address, ProgramResult};

fn ore_owned(a: &AccountView, disc: u8, len: usize) -> R<()> {
    if !a.owned_by(&ORE_PROGRAM) || a.data_len() != len {
        return Err(E::OreMismatch.into());
    }
    let d = a.try_borrow()?;
    if d[0] != disc {
        return Err(E::OreMismatch.into());
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub struct Board {
    pub round_id: u64,
    pub end_slot: u64,
}

pub fn board(a: &AccountView) -> R<Board> {
    is(a, &ORE_BOARD)?;
    ore_owned(a, ORE_DISC_BOARD, BOARD_LEN)?;
    let d = a.try_borrow()?;
    Ok(Board {
        round_id: rd_u64(&d, BOARD_ROUND_ID)?,
        end_slot: rd_u64(&d, BOARD_END_SLOT)?,
    })
}

/// Fail closed on any upgrade of the official program: the ProgramData
/// deploy slot must equal the approved pin. A pin of 0 disables mining.
pub fn check_pin(cfg: &Config, programdata: &AccountView) -> ProgramResult {
    let pin = cfg.ore_program_slot.get();
    if pin == 0 {
        return Err(E::ProviderChanged.into());
    }
    if programdata.address().to_bytes() != cfg.ore_programdata
        || !programdata.owned_by(&BPF_UPGRADEABLE_LOADER)
    {
        return Err(E::ProviderChanged.into());
    }
    let d = programdata.try_borrow()?;
    if d.len() < 12 || d[0..4] != [3, 0, 0, 0] || rd_u64(&d, PROGRAMDATA_SLOT)? != pin {
        return Err(E::ProviderChanged.into());
    }
    Ok(())
}

pub fn ore_round_pda(id: u64) -> Address {
    Address::find_program_address(&[SEED_ORE_ROUND, &id.to_le_bytes()], &ORE_PROGRAM).0
}
pub fn miner_pda(auth: &Address) -> Address {
    Address::find_program_address(&[SEED_ORE_MINER, auth.as_ref()], &ORE_PROGRAM).0
}
pub fn automation_pda(auth: &Address) -> Address {
    Address::find_program_address(&[SEED_ORE_AUTOMATION, auth.as_ref()], &ORE_PROGRAM).0
}

#[derive(Clone, Copy, Default)]
pub struct Miner {
    pub exists: bool,
    pub checkpoint_id: u64,
    pub checkpoint_fee: u64,
    pub round_id: u64,
    pub sol: [u64; TILES],
    pub sol_returned: u64,
    pub ore_refined: u64,
    pub ore_unrefined: u64,
}

/// The canonical miner of `auth` (address checked), or an empty one.
pub fn miner(a: &AccountView, auth: &Address) -> R<Miner> {
    if a.address() != &miner_pda(auth) {
        return Err(E::OreMismatch.into());
    }
    if a.data_len() == 0 {
        return Ok(Miner::default());
    }
    ore_owned(a, ORE_DISC_MINER, MINER_LEN)?;
    let d = a.try_borrow()?;
    if d[MINER_AUTHORITY..MINER_AUTHORITY + 32] != *auth.as_ref() {
        return Err(E::OreMismatch.into());
    }
    let mut m = Miner {
        exists: true,
        checkpoint_id: rd_u64(&d, MINER_CHECKPOINT_ID)?,
        checkpoint_fee: rd_u64(&d, MINER_CHECKPOINT_FEE)?,
        round_id: rd_u64(&d, MINER_ROUND_ID)?,
        sol: [0; TILES],
        sol_returned: rd_u64(&d, MINER_SOL_RETURNED)?,
        ore_refined: rd_u64(&d, MINER_ORE_REFINED)?,
        ore_unrefined: rd_u64(&d, MINER_ORE_UNREFINED)?,
    };
    for (i, s) in m.sol.iter_mut().enumerate() {
        *s = rd_u64(&d, MINER_SOL + 8 * i)?;
    }
    Ok(m)
}

#[derive(Clone, Copy)]
pub struct OreRound {
    pub id: u64,
    pub entropy: [u8; 32],
    pub closes_at: u64,
    pub winner: [u8; 32],
}

/// The bound official round, or `None` once ORE has closed it. Only ORE's
/// own `close` can empty the canonical round PDA, and only after
/// `closes_at` with the board already past it (checked by the callers):
/// an empty account at this exact address is objective expiry evidence.
/// ORE's checkpoint treats it the same way (the miner forfeits).
pub fn ore_round_or_closed(a: &AccountView, id: u64) -> R<Option<OreRound>> {
    if a.address() != &ore_round_pda(id) {
        return Err(E::OreMismatch.into());
    }
    if a.data_len() == 0 {
        return Ok(None);
    }
    ore_round(a, id).map(Some)
}

pub fn ore_round(a: &AccountView, id: u64) -> R<OreRound> {
    if a.address() != &ore_round_pda(id) {
        return Err(E::OreMismatch.into());
    }
    ore_owned(a, ORE_DISC_ROUND, ROUND_LEN)?;
    let d = a.try_borrow()?;
    let mut r = OreRound {
        id: rd_u64(&d, ROUND_ID)?,
        entropy: [0; 32],
        closes_at: rd_u64(&d, ROUND_CLOSES_AT)?,
        winner: [0; 32],
    };
    r.entropy
        .copy_from_slice(&d[ROUND_ENTROPY..ROUND_ENTROPY + 32]);
    r.winner
        .copy_from_slice(&d[ROUND_WINNER..ROUND_WINNER + 32]);
    if r.id != id {
        return Err(E::OreMismatch.into());
    }
    Ok(r)
}

/// Official RNG: XOR of the four u64 words, `None` for zero / all-ones entropy.
pub fn rng(entropy: &[u8; 32]) -> Option<u64> {
    if entropy == &[0; 32] || entropy == &[0xff; 32] {
        return None;
    }
    let w = |i: usize| {
        let mut b = [0u8; 8];
        b.copy_from_slice(&entropy[8 * i..8 * i + 8]);
        u64::from_le_bytes(b)
    };
    Some(w(0) ^ w(1) ^ w(2) ^ w(3))
}

pub struct DeployAccounts<'a> {
    pub authority: &'a AccountView,
    pub automation: &'a AccountView,
    pub board: &'a AccountView,
    pub config: &'a AccountView,
    pub miner: &'a AccountView,
    pub round: &'a AccountView,
    pub treasury: &'a AccountView,
    pub system: &'a AccountView,
    pub ore: &'a AccountView,
    pub var: &'a AccountView,
    pub entropy: &'a AccountView,
}

pub fn deploy(a: &DeployAccounts, amount: u64, mask: u32, signer: &[Signer]) -> ProgramResult {
    is(a.ore, &ORE_PROGRAM)?;
    is(a.config, &ORE_CONFIG)?;
    is(a.treasury, &ORE_TREASURY)?;
    is(a.system, &SYSTEM)?;
    is(a.entropy, &ORE_ENTROPY_PROGRAM)?;
    if a.automation.address() != &automation_pda(a.authority.address()) {
        return Err(E::OreMismatch.into());
    }
    let mut data = [0u8; 13];
    data[0] = ORE_IX_DEPLOY;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9..13].copy_from_slice(&mask.to_le_bytes());
    let metas = [
        InstructionAccount::writable_signer(a.authority.address()),
        InstructionAccount::writable(a.authority.address()),
        InstructionAccount::writable(a.automation.address()),
        InstructionAccount::writable(a.board.address()),
        InstructionAccount::readonly(a.config.address()),
        InstructionAccount::writable(a.miner.address()),
        InstructionAccount::writable(a.round.address()),
        InstructionAccount::writable(a.treasury.address()),
        InstructionAccount::readonly(a.system.address()),
        InstructionAccount::readonly(a.ore.address()),
        InstructionAccount::writable(a.var.address()),
        InstructionAccount::readonly(a.entropy.address()),
    ];
    let ix = InstructionView {
        program_id: &ORE_PROGRAM,
        accounts: &metas,
        data: &data,
    };
    invoke_signed(
        &ix,
        &[
            a.authority,
            a.authority,
            a.automation,
            a.board,
            a.config,
            a.miner,
            a.round,
            a.treasury,
            a.system,
            a.ore,
            a.var,
            a.entropy,
        ],
        signer,
    )
}

/// Permissionless official checkpoint; `payer` signs (receives the bot fee
/// only inside ORE's last 12 hours).
#[allow(clippy::too_many_arguments)]
pub fn checkpoint(
    payer: &AccountView,
    authority: &AccountView,
    automation: &AccountView,
    board: &AccountView,
    miner: &AccountView,
    round: &AccountView,
    treasury: &AccountView,
    system: &AccountView,
) -> ProgramResult {
    is(treasury, &ORE_TREASURY)?;
    is(system, &SYSTEM)?;
    if automation.address() != &automation_pda(authority.address()) {
        return Err(E::OreMismatch.into());
    }
    let metas = [
        InstructionAccount::writable_signer(payer.address()),
        InstructionAccount::writable(authority.address()),
        InstructionAccount::readonly(automation.address()),
        InstructionAccount::readonly(board.address()),
        InstructionAccount::writable(miner.address()),
        InstructionAccount::writable(round.address()),
        InstructionAccount::writable(treasury.address()),
        InstructionAccount::readonly(system.address()),
    ];
    let ix = InstructionView {
        program_id: &ORE_PROGRAM,
        accounts: &metas,
        data: &[ORE_IX_CHECKPOINT],
    };
    invoke_signed(
        &ix,
        &[
            payer, authority, automation, board, miner, round, treasury, system,
        ],
        &[],
    )
}

pub fn claim_sol(
    authority: &AccountView,
    board: &AccountView,
    miner: &AccountView,
    system: &AccountView,
    ore: &AccountView,
    signer: &[Signer],
) -> ProgramResult {
    is(ore, &ORE_PROGRAM)?;
    is(system, &SYSTEM)?;
    let metas = [
        InstructionAccount::writable_signer(authority.address()),
        InstructionAccount::writable(board.address()),
        InstructionAccount::writable(miner.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(ore.address()),
    ];
    let ix = InstructionView {
        program_id: &ORE_PROGRAM,
        accounts: &metas,
        data: &[ORE_IX_CLAIM_SOL],
    };
    invoke_signed(&ix, &[authority, board, miner, system, ore], signer)
}

pub struct ClaimOreAccounts<'a> {
    pub authority: &'a AccountView,
    pub board: &'a AccountView,
    pub miner: &'a AccountView,
    pub mint: &'a AccountView,
    pub recipient: &'a AccountView,
    pub treasury: &'a AccountView,
    pub treasury_ata: &'a AccountView,
    pub system: &'a AccountView,
    pub token: &'a AccountView,
    pub ata_program: &'a AccountView,
    pub ore: &'a AccountView,
}

pub fn claim_ore(a: &ClaimOreAccounts, signer: &[Signer]) -> ProgramResult {
    is(a.ore, &ORE_PROGRAM)?;
    is(a.mint, &ORE_MINT)?;
    is(a.treasury, &ORE_TREASURY)?;
    is(a.treasury_ata, &ORE_TREASURY_ATA)?;
    is(a.token, &TOKEN_PROGRAM)?;
    is(a.ata_program, &ATA_PROGRAM)?;
    is(a.system, &SYSTEM)?;
    let mut data = [0u8; 9];
    data[0] = ORE_IX_CLAIM_ORE;
    data[1..9].copy_from_slice(&ORE_CLAIM_ALL_BPS.to_le_bytes());
    let metas = [
        InstructionAccount::writable_signer(a.authority.address()),
        InstructionAccount::writable(a.board.address()),
        InstructionAccount::writable(a.miner.address()),
        InstructionAccount::writable(a.mint.address()),
        InstructionAccount::writable(a.recipient.address()),
        InstructionAccount::writable(a.treasury.address()),
        InstructionAccount::writable(a.treasury_ata.address()),
        InstructionAccount::readonly(a.system.address()),
        InstructionAccount::readonly(a.token.address()),
        InstructionAccount::readonly(a.ata_program.address()),
        InstructionAccount::readonly(a.ore.address()),
    ];
    let ix = InstructionView {
        program_id: &ORE_PROGRAM,
        accounts: &metas,
        data: &data,
    };
    invoke_signed(
        &ix,
        &[
            a.authority,
            a.board,
            a.miner,
            a.mint,
            a.recipient,
            a.treasury,
            a.treasury_ata,
            a.system,
            a.token,
            a.ata_program,
            a.ore,
        ],
        signer,
    )
}

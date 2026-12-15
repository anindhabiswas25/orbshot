//! ORB-ENG-003 M00 — native Rust / Pinocchio compatibility + performance
//! prototype. NOT the production program and never deployed.
//!
//! Covers the hardest instruction shapes of the market-plus-mining program
//! with the same surface as `anchor-proto`, so binary size and compute can be
//! compared like for like:
//!
//! | tag | instruction           | integration exercised                         |
//! |-----|-----------------------|-----------------------------------------------|
//! | 0   | init_round            | PDA create, compact fixed-layout state        |
//! | 1   | join                  | SOL escrow (market) + separate mining reserve |
//! | 2   | set_selection         | owner-or-session-key authorization            |
//! | 3   | verify_price          | Pyth Lazer verify CPI + Ed25519 + payload parse |
//! | 4   | request_mapping       | MagicBlock VRF request CPI (scoped identity)  |
//! | 5   | consume_mapping       | VRF callback, 25-of-81 map (ore-map v1-draft) |
//! | 6   | delegate_entry        | MagicBlock delegation CPI                     |
//! | 7   | commit_undelegate     | MagicBlock commit+undelegate (ER only)        |
//! | 8   | ore_deploy            | official ORE `Deploy` CPI, PDA miner authority|
//! | 9   | ore_settle_sol        | ORE `ClaimSOL` CPI + release to the wallet    |
//! | 10  | ore_claim_ore         | ORE `ClaimORE` CPI + SPL transfer to wallet   |
//! | 11  | claim_market          | escrow payout + close entry to rent payer     |
//! | ext | undelegate callback   | delegation program → owner program            |

#![no_std]

use ephemeral_rollups_pinocchio as er;
use ore_map::{Sha256, MAX_SELECTIONS, NO_CELL, TILES};
use pinocchio::{
    address::Address,
    cpi::{invoke_signed, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    AccountView, ProgramResult,
};
use pinocchio_system::instructions::{CreateAccount, Transfer};

solana_address::declare_id!("GH4KCecqu2MHFQMVWBWZVUbcisNBHFC3oGy9jR5cF374");

#[cfg(not(feature = "no-entrypoint"))]
mod entry {
    pinocchio::program_entrypoint!(crate::process);
    pinocchio::default_allocator!();
    pinocchio::nostd_panic_handler!();
}

// ------------------------------------------------------------------ consts

pub const ORE_PROGRAM: Address = solana_address::address!("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
pub const ORE_BOARD: Address = solana_address::address!("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
pub const PYTH_PROGRAM: Address = solana_address::address!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
/// Pyth Lazer storage PDA (pyth-lazer-solana-contract 0.10.0 `STORAGE_ID`).
pub const PYTH_STORAGE: Address = Address::new_from_array([
    42, 109, 225, 199, 127, 174, 116, 113, 78, 156, 43, 125, 245, 28, 89, 122,
    141, 218, 138, 70, 61, 251, 135, 64, 90, 171, 220, 10, 61, 0, 238, 25,
]);
pub const SESSION_PROGRAM: Address = solana_address::address!("KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5");
pub const TOKEN_PROGRAM: Address = solana_address::address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const INSTRUCTIONS_SYSVAR: Address = solana_address::address!("Sysvar1nstructions1111111111111111111111111");
pub const SYSTEM: Address = pinocchio_system::ID;
/// Cluster binding for the mapping domain (devnet genesis in the prototype).
pub const GENESIS: Address = solana_address::address!("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
/// Rules hash bound into the mapping (fixed in the prototype).
pub const RULES_HASH: [u8; 32] = [0x5a; 32];
pub const VRF_IDENTITY: Address =
    Address::new_from_array(er::vrf::pda::scoped_vrf_identity_const(&ID).0);
pub const IDENTITY: ([u8; 32], u8) = er::vrf::pda::program_identity_pda_const(&ID);
pub const TEE_VALIDATOR: Address = solana_address::address!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
pub const SESSION_TOKEN_DISC: [u8; 8] = [178, 3, 85, 254, 13, 116, 128, 41];
pub const MAX_SESSION_SECONDS: i64 = 300;
pub const CHANNEL_FIXED_RATE_200: u8 = 3;

pub const SEED_ROUND: &[u8] = b"round";
pub const SEED_ENTRY: &[u8] = b"entry";
pub const SEED_ORE_AUTH: &[u8] = b"ore-auth";
pub const SEED_IDENTITY: &[u8] = b"identity";

const TAG_ROUND: u8 = 1;
const TAG_ENTRY: u8 = 2;
const VERSION: u8 = 1;

// ------------------------------------------------------------------ errors

#[repr(u32)]
pub enum E {
    BadAccount = 0x100,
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
impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ------------------------------------------------------------------ layout
// All fields are byte arrays: alignment 1, so a checked-length cast is sound.

#[repr(C)]
pub struct RoundAcct {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub status: u8,
    pub mapped: u8,
    pub vrf_requested: u8,
    pub entries: u8,
    pub _pad: u8,
    pub round_id: [u8; 8],
    pub official_round: [u8; 8],
    pub t0: [u8; 8],
    pub t_end: [u8; 8],
    pub entry_lamports: [u8; 8],
    pub per_tile: [u8; 8],
    pub open_px: [u8; 8],
    pub close_px: [u8; 8],
    pub pot: [u8; 8],
    pub claimed: [u8; 8],
    pub map: [u8; TILES],
    pub _pad2: [u8; 7],
    pub seed_hash: [u8; 32],
    pub rent_payer: [u8; 32],
}
pub const ROUND_LEN: usize = core::mem::size_of::<RoundAcct>();

#[repr(C)]
pub struct EntryAcct {
    pub tag: u8,
    pub version: u8,
    pub bump: u8,
    pub flags: u8,
    pub sel_count: u8,
    pub mining_slots: u8,
    pub auth_bump: u8,
    pub _pad: u8,
    pub wallet: [u8; 32],
    pub round: [u8; 32],
    pub cells: [u8; MAX_SELECTIONS],
    pub _pad2: [u8; 3],
    pub deposit: [u8; 8],
    pub reserve: [u8; 8],
    pub deployed: [u8; 8],
    pub recovered: [u8; 8],
    pub deployed_mask: [u8; 4],
    pub revision: [u8; 4],
    /// ORE one-time miner setup actually charged to the reserve (rent + fee).
    pub setup: [u8; 8],
    pub rent_payer: [u8; 32],
}
pub const ENTRY_LEN: usize = core::mem::size_of::<EntryAcct>();

pub const F_CLAIMED: u8 = 1;
pub const F_DEPLOYED: u8 = 2;
pub const F_SOL_SETTLED: u8 = 4;

#[inline(always)]
fn u64_(b: &[u8; 8]) -> u64 {
    u64::from_le_bytes(*b)
}
#[inline(always)]
fn i64_(b: &[u8; 8]) -> i64 {
    i64::from_le_bytes(*b)
}

fn load<'a, T>(acc: &'a mut AccountView, len: usize, tag: u8) -> Result<&'a mut T, ProgramError> {
    if !acc.owned_by(&ID) || acc.data_len() != len {
        return Err(E::BadAccount.into());
    }
    acc.check_borrow_mut()?;
    // SAFETY: owner + exact length checked; T is align-1 POD of size `len`;
    // borrow state checked and the reference does not outlive this instruction.
    let data = unsafe { acc.borrow_unchecked_mut() };
    if data[0] != tag || data[1] != VERSION {
        return Err(E::BadAccount.into());
    }
    Ok(unsafe { &mut *(data.as_mut_ptr() as *mut T) })
}

fn now() -> Result<Clock, ProgramError> {
    Clock::get()
}

fn read<const N: usize>(d: &[u8], o: usize) -> Result<[u8; N], ProgramError> {
    d.get(o..o + N)
        .and_then(|s| s.try_into().ok())
        .ok_or(ProgramError::InvalidInstructionData)
}

struct SolSha;
impl Sha256 for SolSha {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        let mut out = [0u8; 32];
        #[cfg(target_os = "solana")]
        unsafe {
            pinocchio::syscalls::sol_sha256(parts as *const _ as *const u8, parts.len() as u64, out.as_mut_ptr());
        }
        #[cfg(not(target_os = "solana"))]
        {
            let _ = parts;
            out = [0u8; 32];
        }
        out
    }
}

// ------------------------------------------------------------------ dispatch

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    if data.len() >= 8 && data[..8] == er::consts::EXTERNAL_UNDELEGATE_DISCRIMINATOR {
        return undelegate_callback(accounts, &data[8..]);
    }
    let (tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match *tag {
        0 => init_round(accounts, rest),
        1 => join(accounts, rest),
        2 => set_selection(accounts, rest),
        3 => verify_price(accounts, rest),
        4 => request_mapping(accounts),
        5 => consume_mapping(accounts, rest),
        6 => delegate_entry(accounts),
        7 => commit_undelegate(accounts),
        8 => ore_deploy(accounts),
        9 => ore_settle_sol(accounts),
        10 => ore_claim_ore(accounts),
        11 => claim_market(accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ------------------------------------------------------------------ 0 init_round

#[inline(never)]
fn init_round(accounts: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [payer, round, _system, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let round_id: [u8; 8] = read(d, 0)?;
    let (key, bump) = Address::find_program_address(&[SEED_ROUND, &round_id], &ID);
    if round.address() != &key {
        return Err(E::BadSeeds.into());
    }
    let b = [bump];
    let seeds = [Seed::from(SEED_ROUND), Seed::from(&round_id), Seed::from(&b)];
    CreateAccount::with_minimum_balance(payer, round, ROUND_LEN as u64, &ID, None)?
        .invoke_signed(&[Signer::from(&seeds)])?;
    let mut data = round.try_borrow_mut()?;
    data[0] = TAG_ROUND;
    data[1] = VERSION;
    drop(data);
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    r.bump = bump;
    r.round_id = round_id;
    r.official_round = read(d, 8)?;
    r.t0 = read(d, 16)?;
    r.t_end = read(d, 24)?;
    r.entry_lamports = read(d, 32)?;
    r.per_tile = read(d, 40)?;
    if i64_(&r.t_end) <= i64_(&r.t0) || u64_(&r.entry_lamports) == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    r.map = [NO_CELL; TILES];
    r.rent_payer = payer.address().to_bytes();
    Ok(())
}

// ------------------------------------------------------------------ 1 join

#[inline(never)]
fn join(accounts: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [wallet, round, entry, ore_auth, _system, miner, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let slots = *d.first().ok_or(ProgramError::InvalidInstructionData)?;
    if slots as usize > MAX_SELECTIONS {
        return Err(E::BadSelection.into());
    }
    let round_key = *round.address();
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    if now()?.unix_timestamp >= i64_(&r.t0) {
        return Err(E::WrongPhase.into());
    }
    let deposit = u64_(&r.entry_lamports);
    let mut reserve = u64_(&r.per_tile).checked_mul(slots as u64).ok_or(E::Overflow)?;
    r.pot = u64_(&r.pot).checked_add(deposit).ok_or(E::Overflow)?.to_le_bytes();
    r.entries = r.entries.checked_add(1).ok_or(E::Overflow)?;

    let (ekey, ebump) = Address::find_program_address(&[SEED_ENTRY, round_key.as_ref(), wallet.address().as_ref()], &ID);
    let (akey, abump) = Address::find_program_address(&[SEED_ORE_AUTH, wallet.address().as_ref()], &ID);
    if entry.address() != &ekey || ore_auth.address() != &akey || !ore_auth.owned_by(&SYSTEM) {
        return Err(E::BadSeeds.into());
    }
    if slots > 0 {
        // One open mining position per wallet: the authority PDA is swept to
        // zero at settlement and the official miner must be checkpointed, so
        // everything the authority later holds belongs to this entry alone.
        if ore_auth.lamports() != 0 {
            return Err(E::WrongPhase.into());
        }
        reserve = reserve.checked_add(ore_setup_cost(miner, ore_auth.address())?).ok_or(E::Overflow)?;
    }
    // Market escrow and mining reserve are separate accounts.
    Transfer { from: wallet, to: round, lamports: deposit }.invoke()?;
    if reserve > 0 {
        Transfer { from: wallet, to: ore_auth, lamports: reserve }.invoke()?;
    }
    let b = [ebump];
    let seeds = [Seed::from(SEED_ENTRY), Seed::from(round_key.as_ref()), Seed::from(wallet.address().as_ref()), Seed::from(&b)];
    CreateAccount::with_minimum_balance(wallet, entry, ENTRY_LEN as u64, &ID, None)?
        .invoke_signed(&[Signer::from(&seeds)])?;
    let mut data = entry.try_borrow_mut()?;
    data[0] = TAG_ENTRY;
    data[1] = VERSION;
    drop(data);
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    e.bump = ebump;
    e.auth_bump = abump;
    e.mining_slots = slots;
    e.wallet = wallet.address().to_bytes();
    e.round = round_key.to_bytes();
    e.cells = [NO_CELL; MAX_SELECTIONS];
    e.deposit = deposit.to_le_bytes();
    e.reserve = reserve.to_le_bytes();
    e.rent_payer = wallet.address().to_bytes();
    Ok(())
}

/// One-time cost ORE `Deploy` charges the authority: Miner rent on first use
/// plus the checkpoint fee whenever the miner holds none.
fn ore_setup_cost(miner: &AccountView, authority: &Address) -> Result<u64, ProgramError> {
    let (mkey, _) = Address::find_program_address(&[b"miner", authority.as_ref()], &ORE_PROGRAM);
    if miner.address() != &mkey {
        return Err(E::OreMismatch.into());
    }
    if miner.data_len() == 0 {
        return Ok(Rent::get()?.try_minimum_balance(MINER_LEN)? + ORE_CHECKPOINT_FEE);
    }
    if !miner.owned_by(&ORE_PROGRAM) || miner.data_len() != MINER_LEN {
        return Err(E::OreMismatch.into());
    }
    let d = miner.try_borrow()?;
    if u64::from_le_bytes(read(&d, MINER_CHECKPOINT_ID)?) != u64::from_le_bytes(read(&d, MINER_ROUND_ID)?) {
        return Err(E::WrongPhase.into());
    }
    Ok(if u64::from_le_bytes(read(&d, MINER_CHECKPOINT_FEE)?) == 0 { ORE_CHECKPOINT_FEE } else { 0 })
}

/// The authority passed must be the entry's own `["ore-auth", wallet]` PDA
/// (stored bump) and system-owned. Every mining handler checks this before
/// reading balances or mutating state.
fn check_auth(ore_auth: &AccountView, wallet: &[u8; 32], bump: u8) -> ProgramResult {
    let k = Address::create_program_address(&[SEED_ORE_AUTH, wallet, &[bump]], &ID).map_err(|_| E::BadSeeds)?;
    if ore_auth.address() != &k || !ore_auth.owned_by(&SYSTEM) {
        return Err(E::BadSeeds.into());
    }
    Ok(())
}

// ------------------------------------------------------------------ 2 set_selection

#[inline(never)]
fn set_selection(accounts: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [signer, entry, round, token, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if !signer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let revision = u32::from_le_bytes(read(d, 0)?);
    let cells: [u8; MAX_SELECTIONS] = read(d, 4)?;
    let n = ore_map::validate_selection(&cells).map_err(|_| E::BadSelection)?;
    let round_key = *round.address();
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    let (t0, t_end) = (i64_(&r.t0), i64_(&r.t_end));
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    if e.round != round_key.to_bytes() {
        return Err(E::BadAccount.into());
    }
    let ts = now()?.unix_timestamp;
    if ts < t0 || ts >= t_end {
        return Err(E::WrongPhase.into());
    }
    authorize(signer.address(), &Address::new_from_array(e.wallet), token, ts, t_end)?;
    // First two cells are the market picks; mining-only cells need a reserve.
    let mining_only = cells[2..].iter().filter(|&&c| c != NO_CELL).count();
    if mining_only > 0 && e.mining_slots == 0 {
        return Err(E::BadSelection.into());
    }
    if revision != u32::from_le_bytes(e.revision) + 1 {
        return Err(E::BadSelection.into());
    }
    e.revision = revision.to_le_bytes();
    e.cells = cells;
    e.sel_count = n as u8;
    Ok(())
}

fn authorize(signer: &Address, owner: &Address, token: &AccountView, now: i64, round_end: i64) -> ProgramResult {
    if signer == owner {
        return Ok(());
    }
    let (expected, _) = Address::find_program_address(
        &[b"session_token_v2", ID.as_ref(), signer.as_ref(), owner.as_ref()],
        &SESSION_PROGRAM,
    );
    if token.address() != &expected || !token.owned_by(&SESSION_PROGRAM) || token.data_len() < 144 {
        return Err(E::Unauthorized.into());
    }
    let t = token.try_borrow()?;
    let valid_until = i64::from_le_bytes(read(&t, 136)?);
    if t[..8] != SESSION_TOKEN_DISC
        || &t[8..40] != owner.as_ref()
        || &t[40..72] != ID.as_ref()
        || &t[72..104] != signer.as_ref()
        || now >= valid_until
        || valid_until - now > MAX_SESSION_SECONDS
        || valid_until > round_end
    {
        return Err(E::Unauthorized.into());
    }
    Ok(())
}

// ------------------------------------------------------------------ 3 verify_price

/// Signed message offset inside this instruction's data:
/// tag(1) kind(1) ed25519_index(2) len(2) message...
pub const MESSAGE_OFFSET: u16 = 6;

#[inline(never)]
fn verify_price(accounts: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [payer, round, pyth, storage, treasury, system, ix_sysvar, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if pyth.address() != &PYTH_PROGRAM || storage.address() != &PYTH_STORAGE || ix_sysvar.address() != &INSTRUCTIONS_SYSVAR {
        return Err(E::BadAccount.into());
    }
    let kind = *d.first().ok_or(ProgramError::InvalidInstructionData)?;
    let ed_idx: [u8; 2] = read(d, 1)?;
    let len = u16::from_le_bytes(read(d, 3)?) as usize;
    let message = d.get(5..5 + len).ok_or(ProgramError::InvalidInstructionData)?;

    // Anchor ix: sha256("global:verify_message")[..8] ++ borsh(Vec<u8>, u16, u8)
    const VERIFY_DISC: [u8; 8] = [180, 193, 120, 55, 189, 135, 203, 83];
    let mut buf = [0u8; 8 + 4 + 512 + 3];
    if len > 512 {
        return Err(ProgramError::InvalidInstructionData);
    }
    buf[..8].copy_from_slice(&VERIFY_DISC);
    buf[8..12].copy_from_slice(&(len as u32).to_le_bytes());
    buf[12..12 + len].copy_from_slice(message);
    buf[12 + len..14 + len].copy_from_slice(&ed_idx);
    buf[14 + len] = 0;
    let metas = [
        InstructionAccount::writable_signer(payer.address()),
        InstructionAccount::readonly(storage.address()),
        InstructionAccount::writable(treasury.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(ix_sysvar.address()),
    ];
    let ix = InstructionView { program_id: &PYTH_PROGRAM, accounts: &metas, data: &buf[..15 + len] };
    invoke_signed(&ix, &[&*payer, &*storage, &*treasury, &*system, &*ix_sysvar], &[])?;
    let ret = pinocchio::cpi::get_return_data().ok_or(E::BadOracle)?;
    if ret.program_id() != &PYTH_PROGRAM {
        return Err(E::BadOracle.into());
    }
    // VerifiedMessage { public_key: [32], payload: Vec<u8> }
    let rd = ret.as_slice();
    let plen = u32::from_le_bytes(read(rd, 32)?) as usize;
    let payload = rd.get(36..36 + plen).ok_or(E::BadOracle)?;

    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    let boundary = if kind == 0 { i64_(&r.t0) } else { i64_(&r.t_end) };
    let ts = now()?.unix_timestamp;
    if ts < boundary {
        return Err(E::WrongPhase.into());
    }
    let want_us = (boundary as u64).checked_mul(1_000_000).ok_or(E::Overflow)?;
    let px = parse_price(payload, want_us)?;
    let slot = if kind == 0 { &mut r.open_px } else { &mut r.close_px };
    if u64_(slot) != 0 {
        return Err(E::AlreadyDone.into());
    }
    *slot = px.to_le_bytes();
    Ok(())
}

/// Minimal fail-closed Lazer payload parser: one feed; only the price,
/// exponent, confidence and feed-update-timestamp properties are accepted.
fn parse_price(p: &[u8], want_us: u64) -> Result<i64, ProgramError> {
    const MAGIC: u32 = 2479346549;
    if u32::from_le_bytes(read(p, 0)?) != MAGIC {
        return Err(E::BadOracle.into());
    }
    if u64::from_le_bytes(read(p, 4)?) != want_us {
        return Err(E::WrongTimestamp.into());
    }
    if p.get(12) != Some(&CHANNEL_FIXED_RATE_200) || p.get(13) != Some(&1) {
        return Err(E::BadOracle.into());
    }
    let nprops = *p.get(18).ok_or(E::BadOracle)?;
    let mut o = 19;
    let (mut price, mut updated) = (0i64, 0u64);
    for _ in 0..nprops {
        let id = *p.get(o).ok_or(E::BadOracle)?;
        o += 1;
        match id {
            0 => {
                price = i64::from_le_bytes(read(p, o)?);
                o += 8
            }
            4 => o += 2,
            5 => o += 8,
            12 => {
                if p.get(o) != Some(&1) {
                    return Err(E::BadOracle.into());
                }
                updated = u64::from_le_bytes(read(p, o + 1)?);
                o += 9
            }
            _ => return Err(E::BadOracle.into()),
        }
    }
    if o != p.len() || price <= 0 || updated > want_us || want_us - updated > 1_000_000 {
        return Err(E::BadOracle.into());
    }
    Ok(price)
}

// ------------------------------------------------------------------ 4/5 VRF mapping

#[inline(never)]
fn request_mapping(accounts: &mut [AccountView]) -> ProgramResult {
    // Same order as Anchor's `#[vrf]` expansion: declared, then injected.
    let [payer, round, queue, identity, vrf, slot_hashes, system, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if vrf.address() != &er::vrf::consts::VRF_PROGRAM_ID || queue.address() != &er::vrf::consts::DEFAULT_QUEUE {
        return Err(E::BadAccount.into());
    }
    let round_key = *round.address();
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    // Mapping randomness only after t18 (selections irrevocably locked).
    if now()?.unix_timestamp < i64_(&r.t_end) {
        return Err(E::WrongPhase.into());
    }
    if r.vrf_requested != 0 {
        return Err(E::AlreadyDone.into());
    }
    r.vrf_requested = 1;
    let (id_key, id_bump) = IDENTITY;
    if identity.address().as_array() != &id_key {
        return Err(E::BadSeeds.into());
    }
    let metas = [InstructionAccount::writable(&round_key)];
    let req = er::vrf::types::RequestRandomness {
        high_priority: false,
        caller_seed: round_key.to_bytes(),
        callback_program_id: &ID,
        callback_discriminator: &[5],
        callback_accounts_metas: &metas,
        callback_args: &[],
    };
    let cpi = er::vrf::instruction::RequestRandomnessCpi {
        payer,
        program_identity: identity,
        oracle_queue: queue,
        system_program: system,
        slot_hashes,
        vrf_program: vrf,
        request: req,
    };
    let mut buf = [0u8; 160];
    let b = [id_bump];
    let seeds = [Seed::from(SEED_IDENTITY), Seed::from(&b)];
    cpi.invoke_signed(&mut buf, &[Signer::from(&seeds)])
}

#[inline(never)]
fn consume_mapping(accounts: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [identity, round, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if !identity.is_signer() || identity.address() != &VRF_IDENTITY {
        return Err(E::Unauthorized.into());
    }
    let vrf_output: [u8; 32] = read(d, 0)?;
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    if r.vrf_requested != 1 || r.mapped != 0 {
        return Err(E::AlreadyDone.into());
    }
    let input = ore_map::MapInput {
        program_id: ID.as_array(),
        genesis_hash: GENESIS.as_array(),
        orbshot_round: u64_(&r.round_id),
        official_round: u64_(&r.official_round),
        rules_hash: &RULES_HASH,
        vrf_output: &vrf_output,
    };
    let seed = ore_map::seed::<SolSha>(&input);
    r.map = ore_map::map_from_seed::<SolSha>(&seed).ok_or(E::MapExhausted)?;
    r.seed_hash = seed;
    r.mapped = 1;
    Ok(())
}

// ------------------------------------------------------------------ 6/7/ext delegation

#[inline(never)]
fn delegate_entry(accounts: &mut [AccountView]) -> ProgramResult {
    if accounts.len() < 8 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let (wallet, round, bump) = {
        let e: &mut EntryAcct = load(&mut accounts[1], ENTRY_LEN, TAG_ENTRY)?;
        (e.wallet, e.round, e.bump)
    };
    if accounts[7].address() != &er::consts::DELEGATION_PROGRAM_ID {
        return Err(E::BadAccount.into());
    }
    // Only the entry's wallet may delegate it (a third party could otherwise
    // freeze the entry's claim by handing it to the delegation program).
    if !accounts[0].is_signer() || accounts[0].address().as_array() != &wallet {
        return Err(E::Unauthorized.into());
    }
    // [payer, entry, owner_program, buffer, record, metadata, system]
    er::instruction::delegate::delegate_account(
        &mut accounts[..7],
        &[SEED_ENTRY, &round, &wallet],
        bump,
        er::types::DelegateConfig { commit_frequency_ms: u32::MAX, validator: Some(TEE_VALIDATOR) },
    )
}

#[inline(never)]
fn commit_undelegate(accounts: &mut [AccountView]) -> ProgramResult {
    let [payer, entry, magic_context, magic_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    {
        let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
        e.flags |= 0; // a real seal would set a sealed bit here
    }
    er::instruction::commit_and_undelegate::commit_and_undelegate_accounts(
        payer,
        core::slice::from_ref(entry),
        magic_context,
        magic_program,
        None,
        None,
    )
}

#[inline(never)]
fn undelegate_callback(accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let [delegated, buffer, payer, _system, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    er::instruction::undelegate::undelegate(delegated, &ID, buffer, payer, args)
}

// ------------------------------------------------------------------ 8 ore_deploy

/// ORE Miner layout offsets (official ore-api @ 0dcb5c7, 8-byte discriminator).
const MINER_CHECKPOINT_ID: usize = 8 + 32 + 8;
const MINER_CHECKPOINT_FEE: usize = MINER_CHECKPOINT_ID + 8;
const MINER_SOL: usize = 8 + 32 + 8 + 8 + 8;
const ORE_CHECKPOINT_FEE: u64 = 10_000;
const MINER_ROUND_ID: usize = MINER_SOL + 25 * 8 * 3;
const MINER_LEN: usize = 752;

fn miner_sol(miner: &AccountView, round_id: u64) -> Result<[u64; TILES], ProgramError> {
    let mut sol = [0u64; TILES];
    if miner.data_len() == 0 {
        return Ok(sol);
    }
    if !miner.owned_by(&ORE_PROGRAM) || miner.data_len() != MINER_LEN {
        return Err(E::OreMismatch.into());
    }
    let d = miner.try_borrow()?;
    if u64::from_le_bytes(read(&d, MINER_ROUND_ID)?) != round_id {
        return Ok(sol);
    }
    for (i, s) in sol.iter_mut().enumerate() {
        *s = u64::from_le_bytes(read(&d, MINER_SOL + 8 * i)?);
    }
    Ok(sol)
}

#[inline(never)]
fn ore_deploy(accounts: &mut [AccountView]) -> ProgramResult {
    // `var`/`entropy` are forwarded for ORE's first-deploy entropy CPI.
    let [_cranker, round, entry, ore_auth, automation, board, config, miner, ore_round, treasury, system, ore, var, entropy, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if ore.address() != &ORE_PROGRAM || board.address() != &ORE_BOARD {
        return Err(E::OreMismatch.into());
    }
    let round_key = *round.address();
    let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
    if r.mapped != 1 {
        return Err(E::NotMapped.into());
    }
    let official = u64_(&r.official_round);
    let (map, per_tile) = (r.map, u64_(&r.per_tile));
    // Bind to the official round the mapping was drawn for.
    {
        let b = board.try_borrow()?;
        if u64::from_le_bytes(read(&b, 8)?) != official {
            return Err(E::OreMismatch.into());
        }
    }
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    if e.round != round_key.to_bytes() {
        return Err(E::BadAccount.into());
    }
    if e.flags & F_DEPLOYED != 0 {
        return Err(E::AlreadyDone.into());
    }
    e.flags |= F_DEPLOYED;
    if e.mining_slots == 0 {
        return Ok(());
    }
    let requested = ore_map::mask(&map, &e.cells);
    let reserve = u64_(&e.reserve);
    let can = e.mining_slots as u32;
    // Cap selected tiles by the reserve, lowest official tile first.
    let mut mask = 0u32;
    let mut n = 0;
    for i in 0..TILES {
        if requested & (1 << i) != 0 && n < can {
            mask |= 1 << i;
            n += 1;
        }
    }
    if mask == 0 {
        return Ok(());
    }
    let wallet = e.wallet;
    let abump = e.auth_bump;
    check_auth(ore_auth, &wallet, abump)?;
    let before = miner_sol(miner, official)?;
    let auth_before = ore_auth.lamports();

    let mut data = [0u8; 13];
    data[0] = 6;
    data[1..9].copy_from_slice(&per_tile.to_le_bytes());
    data[9..13].copy_from_slice(&mask.to_le_bytes());
    let metas = [
        InstructionAccount::writable_signer(ore_auth.address()),
        InstructionAccount::writable(ore_auth.address()),
        InstructionAccount::writable(automation.address()),
        InstructionAccount::writable(board.address()),
        InstructionAccount::readonly(config.address()),
        InstructionAccount::writable(miner.address()),
        InstructionAccount::writable(ore_round.address()),
        InstructionAccount::writable(treasury.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(ore.address()),
        InstructionAccount::writable(var.address()),
        InstructionAccount::readonly(entropy.address()),
    ];
    let ix = InstructionView { program_id: &ORE_PROGRAM, accounts: &metas, data: &data };
    let b = [abump];
    let seeds = [Seed::from(SEED_ORE_AUTH), Seed::from(&wallet), Seed::from(&b)];
    invoke_signed(
        &ix,
        &[&*ore_auth, &*ore_auth, &*automation, &*board, &*config, &*miner, &*ore_round, &*treasury, &*system, &*ore, &*var, &*entropy],
        &[Signer::from(&seeds)],
    )?;

    // Actual position delta, not the requested mask (ORE may skip tiles).
    let after = miner_sol(miner, official)?;
    let (mut actual, mut actual_mask) = (0u64, 0u32);
    for i in 0..TILES {
        let d = after[i].checked_sub(before[i]).ok_or(E::OreMismatch)?;
        if d > 0 {
            actual = actual.checked_add(d).ok_or(E::Overflow)?;
            actual_mask |= 1 << i;
        }
    }
    let spent = auth_before.checked_sub(ore_auth.lamports()).ok_or(E::OreMismatch)?;
    let setup = spent.checked_sub(actual).ok_or(E::OreMismatch)?;
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    if spent > reserve {
        return Err(E::OreMismatch.into());
    }
    e.setup = setup.to_le_bytes();
    e.deployed = actual.to_le_bytes();
    e.deployed_mask = actual_mask.to_le_bytes();
    Ok(())
}

// ------------------------------------------------------------------ 9 ore_settle_sol

#[inline(never)]
fn ore_settle_sol(accounts: &mut [AccountView]) -> ProgramResult {
    let [_cranker, round, entry, wallet, ore_auth, board, miner, system, ore, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if ore.address() != &ORE_PROGRAM || board.address() != &ORE_BOARD {
        return Err(E::OreMismatch.into());
    }
    let official = {
        let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
        u64_(&r.official_round)
    };
    let board_round = {
        let b = board.try_borrow()?;
        if !board.owned_by(&ORE_PROGRAM) {
            return Err(E::OreMismatch.into());
        }
        u64::from_le_bytes(read(&b, 8)?)
    };
    let round_key = *round.address();
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    if e.round != round_key.to_bytes() || wallet.address().as_array() != &e.wallet || e.flags & F_SOL_SETTLED != 0 {
        return Err(E::WrongPhase.into());
    }
    check_auth(ore_auth, &e.wallet, e.auth_bump)?;
    // A market-only entry owns no part of the authority's balance (which may
    // belong to the same wallet's mining entry in another round).
    if e.mining_slots == 0 {
        e.flags |= F_DEPLOYED | F_SOL_SETTLED;
        return Ok(());
    }
    // Never deployed: the reserve is released once the official round it was
    // drawn for can no longer accept a deployment.
    if e.flags & F_DEPLOYED == 0 {
        if board_round <= official {
            return Err(E::WrongPhase.into());
        }
        e.flags |= F_DEPLOYED;
    }
    let (wallet_b, abump) = (e.wallet, e.auth_bump);
    let b = [abump];
    let seeds = [Seed::from(SEED_ORE_AUTH), Seed::from(&wallet_b), Seed::from(&b)];
    // The miner must be the authority's canonical ORE miner, or a cranker
    // could pass an empty account, skip the checkpoint gate and sweep early.
    let (mkey, _) = Address::find_program_address(&[b"miner", ore_auth.address().as_ref()], &ORE_PROGRAM);
    if miner.address() != &mkey {
        return Err(E::OreMismatch.into());
    }
    if miner.data_len() > 0 {
        // The official position must be checkpointed (terminal) first.
        {
            let m = miner.try_borrow()?;
            let checkpoint_id = u64::from_le_bytes(read(&m, 8 + 32 + 8)?);
            if checkpoint_id != u64::from_le_bytes(read(&m, MINER_ROUND_ID)?) {
                return Err(E::WrongPhase.into());
            }
        }
        let metas = [
            InstructionAccount::writable_signer(ore_auth.address()),
            InstructionAccount::writable(board.address()),
            InstructionAccount::writable(miner.address()),
            InstructionAccount::readonly(system.address()),
            InstructionAccount::readonly(ore.address()),
        ];
        let ix = InstructionView { program_id: &ORE_PROGRAM, accounts: &metas, data: &[3] };
        invoke_signed(&ix, &[&*ore_auth, &*board, &*miner, &*system, &*ore], &[Signer::from(&seeds)])?;
    }
    let total = ore_auth.lamports();
    let unused = u64_(&e.reserve)
        .checked_sub(u64_(&e.deployed))
        .and_then(|v| v.checked_sub(u64_(&e.setup)))
        .ok_or(E::Overflow)?;
    e.recovered = total.saturating_sub(unused).to_le_bytes();
    e.flags |= F_SOL_SETTLED;
    if total > 0 {
        Transfer { from: ore_auth, to: wallet, lamports: total }.invoke_signed(&[Signer::from(&seeds)])?;
    }
    Ok(())
}

// ------------------------------------------------------------------ 10 ore_claim_ore

#[inline(never)]
fn ore_claim_ore(accounts: &mut [AccountView]) -> ProgramResult {
    let [cranker, entry, ore_auth, board, miner, mint, auth_ata, treasury, treasury_ata, system, token, ata_prog, ore, wallet_ata, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if ore.address() != &ORE_PROGRAM || token.address() != &TOKEN_PROGRAM {
        return Err(E::OreMismatch.into());
    }
    let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
    let (wallet_b, abump) = (e.wallet, e.auth_bump);
    check_auth(ore_auth, &wallet_b, abump)?;
    // Destination must be a token account owned by the entry wallet.
    {
        let w = wallet_ata.try_borrow()?;
        if !wallet_ata.owned_by(&TOKEN_PROGRAM) || w.len() != 165 || w[32..64] != wallet_b {
            return Err(E::BadAccount.into());
        }
    }
    let b = [abump];
    let seeds = [Seed::from(SEED_ORE_AUTH), Seed::from(&wallet_b), Seed::from(&b)];
    // ORE creates the authority's token account with the authority as payer.
    // The cranker fronts that rent and gets it back when the account is
    // closed below, so the player's swept mining funds are never touched.
    if auth_ata.data_len() == 0 {
        if !cranker.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        let rent = Rent::get()?.try_minimum_balance(165)?;
        Transfer { from: cranker, to: ore_auth, lamports: rent }.invoke()?;
    }
    let mut data = [0u8; 9];
    data[0] = 4;
    data[1..9].copy_from_slice(&10_000u64.to_le_bytes());
    let metas = [
        InstructionAccount::writable_signer(ore_auth.address()),
        InstructionAccount::writable(board.address()),
        InstructionAccount::writable(miner.address()),
        InstructionAccount::writable(mint.address()),
        InstructionAccount::writable(auth_ata.address()),
        InstructionAccount::writable(treasury.address()),
        InstructionAccount::writable(treasury_ata.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(token.address()),
        InstructionAccount::readonly(ata_prog.address()),
        InstructionAccount::readonly(ore.address()),
    ];
    let ix = InstructionView { program_id: &ORE_PROGRAM, accounts: &metas, data: &data };
    invoke_signed(
        &ix,
        &[&*ore_auth, &*board, &*miner, &*mint, &*auth_ata, &*treasury, &*treasury_ata, &*system, &*token, &*ata_prog, &*ore],
        &[Signer::from(&seeds)],
    )?;
    let amount = {
        let a = auth_ata.try_borrow()?;
        u64::from_le_bytes(read(&a, 64)?)
    };
    if amount == 0 {
        return Err(E::NothingToClaim.into());
    }
    // SPL Token Transfer (3) auth_ata -> wallet_ata, authority = ore_auth PDA.
    let mut td = [0u8; 9];
    td[0] = 3;
    td[1..9].copy_from_slice(&amount.to_le_bytes());
    let tmetas = [
        InstructionAccount::writable(auth_ata.address()),
        InstructionAccount::writable(wallet_ata.address()),
        InstructionAccount::readonly_signer(ore_auth.address()),
    ];
    let tix = InstructionView { program_id: &TOKEN_PROGRAM, accounts: &tmetas, data: &td };
    invoke_signed(&tix, &[&*auth_ata, &*wallet_ata, &*ore_auth], &[Signer::from(&seeds)])?;
    // SPL Token CloseAccount (9): rent back to the cranker who fronted it.
    let cmetas = [
        InstructionAccount::writable(auth_ata.address()),
        InstructionAccount::writable(cranker.address()),
        InstructionAccount::readonly_signer(ore_auth.address()),
    ];
    let cix = InstructionView { program_id: &TOKEN_PROGRAM, accounts: &cmetas, data: &[9] };
    invoke_signed(&cix, &[&*auth_ata, &*cranker, &*ore_auth], &[Signer::from(&seeds)])
}

// ------------------------------------------------------------------ 11 claim_market

#[inline(never)]
fn claim_market(accounts: &mut [AccountView]) -> ProgramResult {
    let [round, entry, wallet, rent_payer, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let round_key = *round.address();
    let rent_min = Rent::get()?.try_minimum_balance(ROUND_LEN)?;
    let (amount, outstanding) = {
        let e: &mut EntryAcct = load(entry, ENTRY_LEN, TAG_ENTRY)?;
        if e.round != round_key.to_bytes() || wallet.address().as_array() != &e.wallet || rent_payer.address().as_array() != &e.rent_payer {
            return Err(E::BadAccount.into());
        }
        if e.flags & F_CLAIMED != 0 {
            return Err(E::AlreadyDone.into());
        }
        e.flags |= F_CLAIMED;
        let r: &mut RoundAcct = load(round, ROUND_LEN, TAG_ROUND)?;
        // Prototype entitlement: refund of the deposit (cancellation path).
        let amount = u64_(&e.deposit);
        let outstanding = u64_(&r.pot).checked_sub(u64_(&r.claimed)).ok_or(E::Overflow)?;
        r.claimed = u64_(&r.claimed).checked_add(amount).ok_or(E::Overflow)?.to_le_bytes();
        (amount, outstanding)
    };
    if amount > outstanding || round.lamports() < rent_min + outstanding {
        return Err(E::Overflow.into());
    }
    round.set_lamports(round.lamports() - amount);
    wallet.set_lamports(wallet.lamports().checked_add(amount).ok_or(E::Overflow)?);
    // Close the entry: rent back to whoever paid it.
    let rent = entry.lamports();
    rent_payer.set_lamports(rent_payer.lamports().checked_add(rent).ok_or(E::Overflow)?);
    entry.set_lamports(0);
    entry.close()
}

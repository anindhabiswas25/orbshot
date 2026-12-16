//! Config, rules and governance. Prospective only: a published rules
//! version applies to rounds created afterwards; a running round keeps the
//! rules hash it was created with.

use crate::consts::*;
use crate::error::E;
use crate::state::*;
use crate::validate::*;
use crate::ID;
use orbshot_spec::rules::{RulesV2, RULES_LEN};
use pinocchio::cpi::Seed;
use pinocchio::{AccountView, ProgramResult};

/// `[authority (s,w), config (w), arena (w), program_data, system]`
/// args: admin[32] admission_signer[32] cluster[32] ore_programdata[32] ore_program_slot u64.
/// Only this program's upgrade authority may initialize (no front-running).
#[inline(never)]
pub fn initialize_config(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [authority, config, arena, program_data, _system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(authority)?;
    let mut x = Args::new(d);
    let (admin, admission, cluster, ore_pd, ore_slot) = (
        x.take::<32>()?,
        x.take::<32>()?,
        x.take::<32>()?,
        x.take::<32>()?,
        x.u64()?,
    );
    x.end()?;
    if admin == [0; 32] || admission == [0; 32] || cluster == [0; 32] {
        return Err(E::InvalidRules.into());
    }
    let (pd, _) = find(&[ID.as_ref()], &BPF_UPGRADEABLE_LOADER);
    is(program_data, &pd)?;
    {
        let b = program_data.try_borrow()?;
        if !program_data.owned_by(&BPF_UPGRADEABLE_LOADER)
            || b.len() < 45
            || b[0..4] != [3, 0, 0, 0]
            || b[12] != 1
            || b[13..45] != key(authority)
        {
            return Err(E::Unauthorized.into());
        }
    }
    let (ck, cb) = find(&[SEED_CONFIG], &ID);
    let (ak, ab) = find(&[SEED_ARENA, &[ARENA_ID]], &ID);
    is(config, &ck)?;
    is(arena, &ak)?;
    let cbb = [cb];
    create::<Config>(
        authority,
        config,
        &[Seed::from(SEED_CONFIG), Seed::from(&cbb)],
        cb,
    )?;
    let abb = [ab];
    let aid = [ARENA_ID];
    create::<Arena>(
        authority,
        arena,
        &[Seed::from(SEED_ARENA), Seed::from(&aid), Seed::from(&abb)],
        ab,
    )?;
    let c: &mut Config = load_mut(config)?;
    c.admin = admin;
    c.admission_signer = admission;
    c.cluster = cluster;
    c.ore_programdata = ore_pd;
    c.ore_program_slot.set(ore_slot);
    c.next_round_id.set(1);
    Ok(())
}

fn admin_cfg<'a>(admin: &AccountView, config: &'a AccountView) -> R<&'a mut Config> {
    signer(admin)?;
    let c: &mut Config = load_mut(config)?;
    if c.admin != key(admin) {
        return Err(E::Unauthorized.into());
    }
    Ok(c)
}

/// `[admin (s,w), config (w), rules (w), system]` args: encoded RulesV2.
/// Validates the single launch profile and makes it active for new rounds.
#[inline(never)]
pub fn publish_rules(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, rules, _system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let c = admin_cfg(admin, config)?;
    if d.len() != RULES_LEN {
        return Err(E::InvalidRules.into());
    }
    let r = RulesV2::decode(d).map_err(E::from)?;
    r.validate_launch_profile().map_err(E::from)?;
    let hash = r.hash::<SolSha>();
    let (rk, rb) = find(&[SEED_RULES, &hash], &ID);
    is(rules, &rk)?;
    let rbb = [rb];
    create::<Rules>(
        admin,
        rules,
        &[Seed::from(SEED_RULES), Seed::from(&hash), Seed::from(&rbb)],
        rb,
    )?;
    let ra: &mut Rules = load_mut(rules)?;
    ra.hash = hash;
    ra.bytes.copy_from_slice(d);
    c.active_rules = hash;
    Ok(())
}

/// `[admin (s), config (w)]` args: flags u8 (bit0 admissions, bit1 deployments).
/// Pausing never blocks claims, releases, checkpoints or recovery.
#[inline(never)]
pub fn set_pause(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let c = admin_cfg(admin, config)?;
    let mut x = Args::new(d);
    let f = x.u8()?;
    x.end()?;
    if f & !(PAUSE_ADMISSIONS | PAUSE_DEPLOYMENTS) != 0 {
        return Err(E::InvalidRules.into());
    }
    c.pause = f;
    Ok(())
}

/// `[admin (s), config (w)]` args: new_admin[32] (zero cancels).
#[inline(never)]
pub fn propose_admin(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let c = admin_cfg(admin, config)?;
    let mut x = Args::new(d);
    c.pending_admin = x.take()?;
    x.end()
}

/// `[pending_admin (s), config (w)]`
#[inline(never)]
pub fn accept_admin(a: &mut [AccountView]) -> ProgramResult {
    let [pending, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(pending)?;
    let c: &mut Config = load_mut(config)?;
    if c.pending_admin == [0; 32] || c.pending_admin != key(pending) {
        return Err(E::Unauthorized.into());
    }
    c.admin = c.pending_admin;
    c.pending_admin = [0; 32];
    Ok(())
}

/// `[admin (s), config (w)]` args: admission_signer[32]. Outstanding grants
/// signed by the old key stop verifying immediately.
#[inline(never)]
pub fn set_admission_signer(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let c = admin_cfg(admin, config)?;
    let mut x = Args::new(d);
    let k = x.take::<32>()?;
    x.end()?;
    if k == [0; 32] {
        return Err(E::InvalidRules.into());
    }
    c.admission_signer = k;
    Ok(())
}

/// `[admin (s), config (w)]` args: ore_program_slot u64 (0 disables mining).
/// Re-pinning after an upstream upgrade is a governance decision taken only
/// after the compatibility revalidation in the runbook.
#[inline(never)]
pub fn set_ore_pin(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    let c = admin_cfg(admin, config)?;
    let mut x = Args::new(d);
    c.ore_program_slot.set(x.u64()?);
    x.end()
}

/// `[admin (s,w), config, allow (w), system]` args: wallet[32], allowed u8.
/// Creates the wallet's allowlist entry on first use (admin pays its rent)
/// and sets it. Removal (`allowed = 0`) only blocks future joins; funded
/// entries keep every refund and payout right.
#[inline(never)]
pub fn set_allowed(a: &mut [AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config, allow, _system, ..] = a else {
        return Err(E::InvalidAccount.into());
    };
    signer(admin)?;
    let c: &mut Config = load(config)?; // read-only: allowlist edits never lock Config
    if c.admin != key(admin) {
        return Err(E::Unauthorized.into());
    }
    let mut x = Args::new(d);
    let (wallet, allowed) = (x.take::<32>()?, x.u8()?);
    x.end()?;
    if allowed > 1 || wallet == [0; 32] {
        return Err(E::InvalidRules.into());
    }
    let (k, b) = find(&[SEED_ALLOW, &wallet], &ID);
    is(allow, &k)?;
    if allow.data_len() == 0 {
        let bb = [b];
        create::<Allow>(
            admin,
            allow,
            &[Seed::from(SEED_ALLOW), Seed::from(&wallet), Seed::from(&bb)],
            b,
        )?;
        let e: &mut Allow = load_mut(allow)?;
        e.wallet = wallet;
        e.rent_payer = key(admin);
    }
    let e: &mut Allow = load_mut(allow)?;
    e.allowed = allowed;
    e.updated_slot.set(now()?.slot);
    Ok(())
}

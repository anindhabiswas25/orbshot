//! Step 3 money path on LiteSVM: config, rules, lobby, native SOL escrow,
//! timeouts, claims and vault close. Needs `anchor build` first (loads
//! target/deploy/orbshot.so).

mod common;
use common::*;

// ------------------------------------------------------------------ tests

#[test]
fn only_upgrade_authority_can_initialize_once() {
    let mut env = Env::new();
    let stranger = env.funded(10_000_000_000);
    expect_anchor_err(env.initialize_config(&stranger), anchor_lang::error::ErrorCode::ConstraintRaw as u32);
    let admin = env.admin.insecure_clone();
    env.initialize_config(&admin).unwrap();
    let c: Config = env.account(&config_pda());
    assert_eq!(c.admin, admin.pubkey());
    assert_eq!((c.paused, c.active_rules_version, c.next_round_id), (false, 0, 0));
    assert!(env.initialize_config(&admin).is_err(), "re-initialization must fail");
}

#[test]
fn rules_are_validated_sequential_and_admin_only() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    env.initialize_config(&admin).unwrap();
    let stranger = env.funded(10_000_000_000);
    expect_anchor_err(env.publish(&stranger, rules(1)), anchor_lang::error::ErrorCode::ConstraintHasOne as u32);
    let mut bad = rules(1);
    bad.min_players = 2;
    expect_err(env.publish(&admin, bad), OrbshotError::InvalidRules);
    let mut low = rules(1);
    low.entry_lamports = 999_999;
    expect_err(env.publish(&admin, low), OrbshotError::InvalidRules);
    expect_err(env.publish(&admin, rules(2)), OrbshotError::InvalidRules); // skips v1
    env.publish(&admin, rules(1)).unwrap();
    assert!(env.publish(&admin, rules(1)).is_err(), "a version is immutable once published");
    env.publish(&admin, rules(2)).unwrap();
    let stored: orbshot::state::Rules = env.account(&rules_pda(2));
    assert_eq!(stored.config_hash, rules(2).config_hash().unwrap());
    assert_eq!(env.account::<Config>(&config_pda()).active_rules_version, 2);
}

/// Exit gate: 3 wallets join, the lobby seals, preparation times out, all
/// are refunded to their own wallets, and the vault closes.
#[test]
fn three_join_then_prep_timeout_refunds_everyone() {
    let mut env = Env::ready();
    let round = env.create_round(0).unwrap();
    let vault = vault_pda(&round);
    let vault_rent = env.lamports(&vault);
    let players: Vec<Keypair> = (0..3).map(|_| env.funded(1_000_000_000)).collect();
    for p in &players {
        env.join(&round, p).unwrap();
    }
    let r: Round = env.account(&round);
    assert_eq!((r.entry_count, r.gross_deposits), (3, 3 * D));
    assert_eq!(&r.roster[..3], &players.iter().map(|p| p.pubkey()).collect::<Vec<_>>()[..]);
    assert_eq!(env.lamports(&vault), vault_rent + 3 * D);
    let e: Entry = env.account(&entry_pda(&round, &players[1].pubkey()));
    assert_eq!((e.seat, e.deposit_lamports, e.wallet), (1, D, players[1].pubkey()));

    expect_err(env.seal(&round), OrbshotError::WrongPhase); // not full, deadline not reached
    env.set_time(T0 + 60);
    let late = env.funded(1_000_000_000);
    expect_err(env.join(&round, &late), OrbshotError::LobbyExpired);
    env.seal(&round).unwrap();
    let r: Round = env.account(&round);
    assert_eq!(r.status, RoundStatus::Preparing);
    assert_eq!(r.prep_deadline, T0 + 60 + 90);
    expect_err(env.join(&round, &late), OrbshotError::WrongPhase);

    expect_err(env.claim(&round, &players[0].pubkey()), OrbshotError::WrongPhase);
    expect_err(env.cancel(&round), OrbshotError::WrongPhase); // before prep deadline
    env.set_time(T0 + 150);
    env.cancel(&round).unwrap();
    let r: Round = env.account(&round);
    assert_eq!(r.status, RoundStatus::Cancelled);
    assert_eq!(r.cancel_reason, custom(OrbshotError::PrepExpired));
    assert_eq!(r.refund_liability, 3 * D);
    assert_eq!(env.account::<Config>(&config_pda()).active_round, Pubkey::default());
    expect_err(env.cancel(&round), OrbshotError::AlreadyFinalized);

    expect_err(env.close_vault(&round), OrbshotError::OutstandingLiability);
    for p in &players {
        let before = env.lamports(&p.pubkey());
        env.claim(&round, &p.pubkey()).unwrap();
        assert_eq!(env.lamports(&p.pubkey()), before + D);
        expect_err(env.claim(&round, &p.pubkey()), OrbshotError::AlreadyClaimed);
    }
    assert_eq!(env.lamports(&vault), vault_rent);
    let keeper_before = env.lamports(&env.keeper.pubkey());
    env.close_vault(&round).unwrap();
    assert_eq!(env.lamports(&vault), 0);
    assert!(env.lamports(&env.keeper.pubkey()) >= keeper_before + vault_rent - 10_000);
}

/// Exit gate: lobby times out with fewer than 3; a donation to the vault is
/// excluded from refunds and returned to the rent payer on close.
#[test]
fn under_min_lobby_cancels_and_donation_is_excluded() {
    let mut env = Env::ready();
    let round = env.create_round(0).unwrap();
    let vault = vault_pda(&round);
    let vault_rent = env.lamports(&vault);
    let a = env.funded(1_000_000_000);
    let b = env.funded(1_000_000_000);
    env.join(&round, &a).unwrap();
    env.join(&round, &b).unwrap();

    // Unsolicited lamports straight to the vault: not a join.
    let donor = env.funded(10_000_000_000);
    let gift = anchor_lang::solana_program::system_instruction::transfer(&donor.pubkey(), &vault, 777_000_000);
    env.send(&[gift], &donor, &[]).unwrap();
    assert_eq!(env.account::<Round>(&round).gross_deposits, 2 * D);

    expect_err(env.cancel(&round), OrbshotError::WrongPhase); // deadline not reached
    env.set_time(T0 + 61);
    env.seal(&round).unwrap(); // seal at deadline with 2 < 3 cancels
    let r: Round = env.account(&round);
    assert_eq!(r.status, RoundStatus::Cancelled);
    assert_eq!(r.cancel_reason, custom(OrbshotError::InsufficientPlayers));

    // The next lobby can open once this one is terminal.
    env.create_round(1).unwrap();

    for w in [&a, &b] {
        let before = env.lamports(&w.pubkey());
        env.claim(&round, &w.pubkey()).unwrap();
        assert_eq!(env.lamports(&w.pubkey()) - before, D, "refund is exactly the deposit");
    }
    assert_eq!(env.lamports(&vault), vault_rent + 777_000_000);
    let keeper_before = env.lamports(&env.keeper.pubkey());
    env.close_vault(&round).unwrap();
    let returned = env.lamports(&env.keeper.pubkey()) + 5_000 - keeper_before;
    assert_eq!(returned, vault_rent + 777_000_000, "rent + surplus go to the rent payer");
}

/// Exit gate: claims go only to the original wallet.
#[test]
fn claim_pays_only_the_original_wallet() {
    let mut env = Env::ready();
    let round = env.create_round(0).unwrap();
    let a = env.funded(1_000_000_000);
    env.join(&round, &a).unwrap();
    env.set_time(T0 + 60);
    env.seal(&round).unwrap();
    let thief = env.funded(1_000_000_000);
    // Entry of `a`, recipient `thief`: the entry PDA no longer matches the seeds.
    expect_anchor_err(env.claim_to(&round, &a.pubkey(), &thief.pubkey()), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
    // The thief has no entry of its own.
    expect_anchor_err(env.claim(&round, &thief.pubkey()), anchor_lang::error::ErrorCode::AccountNotInitialized as u32);
    let before = env.lamports(&a.pubkey());
    env.claim(&round, &a.pubkey()).unwrap(); // anyone (the keeper) can pay the fee
    assert_eq!(env.lamports(&a.pubkey()), before + D);
}

#[test]
fn join_guards() {
    let mut env = Env::ready();
    let round = env.create_round(0).unwrap();
    let a = env.funded(1_000_000_000);
    let hash = env.account::<Round>(&round).rules_hash;
    expect_err(env.join_with(&round, &a, [7; 32], D), OrbshotError::WrongRulesHash);
    expect_err(env.join_with(&round, &a, hash, D - 1), OrbshotError::WrongEntryAmount);
    env.join(&round, &a).unwrap();
    expect_err(env.join(&round, &a), OrbshotError::AlreadyJoined);
    // Too poor to pay the entry: rejected atomically, no seat taken.
    let poor = env.funded(50_000_000);
    assert!(env.join(&round, &poor).is_err());
    assert_eq!(env.account::<Round>(&round).entry_count, 1);
    assert!(env.svm.get_account(&entry_pda(&round, &poor.pubkey())).map_or(true, |a: Account| a.lamports == 0));
}

#[test]
fn full_lobby_seals_early_and_rejects_the_21st() {
    let mut env = Env::ready();
    let round = env.create_round(0).unwrap();
    let players: Vec<Keypair> = (0..20).map(|_| env.funded(1_000_000_000)).collect();
    for p in &players {
        env.join(&round, p).unwrap();
    }
    let extra = env.funded(1_000_000_000);
    expect_err(env.join(&round, &extra), OrbshotError::LobbyFull);
    env.seal(&round).unwrap(); // full: no need to wait for the deadline
    let r: Round = env.account(&round);
    assert_eq!((r.status, r.entry_count, r.gross_deposits), (RoundStatus::Preparing, 20, 20 * D));
}

#[test]
fn one_active_round_and_sequential_ids() {
    let mut env = Env::ready();
    expect_err(env.create_round(1), OrbshotError::WrongRound);
    let round = env.create_round(0).unwrap();
    expect_err(env.create_round(1), OrbshotError::WrongPhase);
    assert_eq!(env.account::<Config>(&config_pda()).active_round, round);
    env.set_time(T0 + 60);
    env.seal(&round).unwrap(); // 0 players: cancelled
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Cancelled);
    env.close_vault(&round).unwrap(); // nothing owed
    env.create_round(1).unwrap();
}

#[test]
fn pause_blocks_new_rounds_and_joins_but_not_claims() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let round = env.create_round(0).unwrap();
    let a = env.funded(1_000_000_000);
    env.join(&round, &a).unwrap();
    env.admin_ix(&admin, ix::SetPause { paused: true }.data()).unwrap();
    let b = env.funded(1_000_000_000);
    expect_err(env.join(&round, &b), OrbshotError::Paused);
    env.set_time(T0 + 60);
    env.seal(&round).unwrap(); // existing obligations proceed while paused
    expect_err(env.create_round(1), OrbshotError::Paused);
    env.claim(&round, &a.pubkey()).unwrap();
    let stranger = env.funded(1_000_000_000);
    expect_anchor_err(
        env.admin_ix(&stranger, ix::SetPause { paused: false }.data()),
        anchor_lang::error::ErrorCode::ConstraintHasOne as u32,
    );
}

#[test]
fn two_step_admin_rotation() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let next = env.funded(1_000_000_000);
    let stranger = env.funded(1_000_000_000);
    env.admin_ix(&admin, ix::ProposeAdmin { new_admin: next.pubkey() }.data()).unwrap();
    expect_err(env.accept_admin(&stranger), OrbshotError::UnauthorizedSession);
    env.accept_admin(&next).unwrap();
    let c: Config = env.account(&config_pda());
    assert_eq!((c.admin, c.pending_admin), (next.pubkey(), Pubkey::default()));
    expect_anchor_err(
        env.admin_ix(&admin, ix::SetPause { paused: true }.data()),
        anchor_lang::error::ErrorCode::ConstraintHasOne as u32,
    );
    env.admin_ix(&next, ix::SetPause { paused: true }.data()).unwrap();
}

/// Conservation across many lobby sizes and donations: every seat gets back
/// exactly its deposit and the vault ends at rent + donation.
#[test]
fn refunds_conserve_lamports_for_every_lobby_size() {
    for (i, n) in [0usize, 1, 2, 3, 7, 20].into_iter().enumerate() {
        let mut env = Env::ready();
        let round = env.create_round(0).unwrap();
        let vault = vault_pda(&round);
        let rent = env.lamports(&vault);
        let players: Vec<Keypair> = (0..n).map(|_| env.funded(1_000_000_000)).collect();
        for p in &players {
            env.join(&round, p).unwrap();
        }
        let donation = 1_000 * (i as u64 + 1);
        let donor = env.funded(1_000_000_000);
        let gift = anchor_lang::solana_program::system_instruction::transfer(&donor.pubkey(), &vault, donation);
        env.send(&[gift], &donor, &[]).unwrap();
        env.set_time(env.now() + 60);
        env.seal(&round).unwrap();
        if n >= 3 {
            env.set_time(env.now() + 90);
            env.cancel(&round).unwrap();
        }
        let r: Round = env.account(&round);
        assert_eq!(r.status, RoundStatus::Cancelled, "n={n}");
        for p in &players {
            let before = env.lamports(&p.pubkey());
            env.claim(&round, &p.pubkey()).unwrap();
            assert_eq!(env.lamports(&p.pubkey()) - before, D, "n={n}");
        }
        let r: Round = env.account(&round);
        assert_eq!((r.claimed_total, r.outstanding()), (n as u64 * D, 0), "n={n}");
        assert_eq!(env.lamports(&vault), rent + donation, "n={n}");
    }
}

#[test]
fn claim_refuses_an_alternate_vault_and_a_live_round() {
    let mut env = Env::ready();
    let r0 = env.create_round(0).unwrap();
    let a = env.funded(1_000_000_000);
    env.join(&r0, &a).unwrap();
    env.set_time(T0 + 60);
    env.seal(&r0).unwrap(); // 1 player: cancelled, `a` owed a refund

    let r1 = env.create_round(1).unwrap();
    let b = env.funded(1_000_000_000);
    env.join(&r1, &b).unwrap();
    // A live round pays nothing.
    expect_err(env.claim(&r1, &b.pubkey()), OrbshotError::WrongPhase);
    // r0's entry paid out of r1's vault (which holds b's deposit): seeds refuse it.
    let ix = Instruction {
        program_id: ID,
        accounts: acc::ClaimFor { round: r0, vault: vault_pda(&r1), entry: entry_pda(&r0, &a.pubkey()), wallet: a.pubkey() }
            .to_account_metas(None),
        data: ix::ClaimFor {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    expect_anchor_err(env.send(&[ix], &keeper, &[]), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
    let held = env.lamports(&vault_pda(&r1));
    env.claim(&r0, &a.pubkey()).unwrap();
    assert_eq!(env.lamports(&vault_pda(&r1)), held, "r1's vault untouched");
}

//! Step 3 money path on LiteSVM: config, rules, lobby, native SOL escrow,
//! timeouts, claims and vault close. Needs `anchor build` first (loads
//! target/deploy/orbshot.so).

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use litesvm::LiteSVM;
use orbshot::errors::OrbshotError;
use orbshot::rules::{AssetProfile, RulesConfig};
use orbshot::state::{Config, Entry, Round, RoundStatus};
use orbshot::{accounts as acc, instruction as ix, seeds, ID};
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::{error::InstructionError, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

type Pubkey = anchor_lang::prelude::Pubkey;

const D: u64 = 100_000_000;
const SYSTEM: Pubkey = anchor_lang::system_program::ID;
const T0: i64 = 1_800_000_000;

// ------------------------------------------------------------------ harness

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
}

fn so_path() -> String {
    format!("{}/../../target/deploy/orbshot.so", env!("CARGO_MANIFEST_DIR"))
}

fn rules(version: u32) -> RulesConfig {
    let owner: Pubkey = "PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd".parse().unwrap();
    let asset = |id: u16, t: &str, lazer: u32, step: u64, feed: &str| {
        let mut ticker = [0u8; 8];
        ticker[..t.len()].copy_from_slice(t.as_bytes());
        AssetProfile {
            asset_id: id,
            ticker,
            lazer_feed_id: lazer,
            exponent: -8,
            cell_step_ppb: step,
            er_feed: feed.parse().unwrap(),
            er_feed_owner: owner,
            profile_version: 1,
        }
    };
    RulesConfig {
        version,
        program_version: 1,
        entry_lamports: D,
        min_players: 3,
        max_players: 20,
        lobby_timeout_s: 60,
        prep_timeout_s: 90,
        start_lead_s: 15,
        prediction_s: 12,
        suspense_s: 6,
        settlement_window_s: 120,
        grid_cols: 9,
        grid_rows: 9,
        max_shots: 2,
        fee_bps: 0,
        channel: 1,
        max_staleness_us: 1_000_000,
        max_conf_bps: 100,
        max_price_mantissa: 1_000_000_000_000_000,
        max_abs_return_ppb: 1_000_000_000,
        assets: vec![
            asset(1, "BTC", 1, 297_000, "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr"),
            asset(2, "ETH", 2, 285_000, "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG"),
            asset(3, "SOL", 6, 290_000, "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"),
        ],
    }
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &ID).0
}
fn config_pda() -> Pubkey {
    pda(&[seeds::CONFIG])
}
fn rules_pda(v: u32) -> Pubkey {
    pda(&[seeds::RULES, &v.to_le_bytes()])
}
fn round_pda(id: u64) -> Pubkey {
    pda(&[seeds::ROUND, &id.to_le_bytes()])
}
fn vault_pda(round: &Pubkey) -> Pubkey {
    pda(&[seeds::VAULT, round.as_ref()])
}
fn entry_pda(round: &Pubkey, wallet: &Pubkey) -> Pubkey {
    pda(&[seeds::ENTRY, round.as_ref(), wallet.as_ref()])
}
fn program_data() -> Pubkey {
    Pubkey::find_program_address(&[ID.as_ref()], &anchor_lang::solana_program::bpf_loader_upgradeable::ID).0
}

fn custom(e: OrbshotError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        let so = std::fs::read(so_path()).expect("run `anchor build` first");
        svm.add_program(ID, &so).unwrap();
        let admin = Keypair::new();
        // LiteSVM deploys with no upgrade authority: make `admin` the authority
        // (ProgramData header: u32 tag, u64 slot, Option<Pubkey> at byte 12).
        let mut pd = svm.get_account(&program_data()).unwrap();
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
        svm.set_account(program_data(), pd).unwrap();

        let keeper = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
        svm.airdrop(&keeper.pubkey(), 100_000_000_000).unwrap();
        let mut env = Self { svm, admin, keeper };
        env.set_time(T0);
        env
    }

    fn set_time(&mut self, unix: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = unix;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }
    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Result<(), InstructionError> {
        let mut signers: Vec<&Keypair> = vec![payer];
        signers.extend(extra.iter().filter(|k| k.pubkey() != payer.pubkey()));
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let tx = Transaction::new(&signers, msg, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        match res {
            Ok(_) => Ok(()),
            Err(f) => match f.err {
                solana_transaction::TransactionError::InstructionError(_, e) => Err(e),
                other => panic!("transaction error {other:?}\n{}", f.meta.logs.join("\n")),
            },
        }
    }

    fn account<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let a = self.svm.get_account(key).expect("account exists");
        T::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn lamports(&self, key: &Pubkey) -> u64 {
        self.svm.get_account(key).map(|a| a.lamports).unwrap_or(0)
    }
    fn funded(&mut self, lamports: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), lamports).unwrap();
        k
    }

    // ---- instruction builders
    fn initialize_config(&mut self, signer: &Keypair) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::InitializeConfig {
                config: config_pda(),
                authority: signer.pubkey(),
                program: ID,
                program_data: program_data(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::InitializeConfig { admin: self.admin.pubkey(), treasury: self.admin.pubkey() }.data(),
        };
        self.send(&[ix], signer, &[])
    }
    fn publish(&mut self, signer: &Keypair, r: RulesConfig) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::PublishRules {
                config: config_pda(),
                rules_account: rules_pda(r.version),
                admin: signer.pubkey(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::PublishRules { rules: r }.data(),
        };
        self.send(&[ix], signer, &[])
    }
    fn admin_ix(&mut self, signer: &Keypair, data: Vec<u8>) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::AdminOnly { config: config_pda(), admin: signer.pubkey() }.to_account_metas(None),
            data,
        };
        self.send(&[ix], signer, &[])
    }
    fn accept_admin(&mut self, signer: &Keypair) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::AcceptAdmin { config: config_pda(), pending_admin: signer.pubkey() }.to_account_metas(None),
            data: ix::AcceptAdmin {}.data(),
        };
        self.send(&[ix], signer, &[])
    }
    fn create_round(&mut self, id: u64) -> Result<Pubkey, InstructionError> {
        let config: Config = self.account(&config_pda());
        let round = round_pda(id);
        let ix = Instruction {
            program_id: ID,
            accounts: acc::CreateRound {
                config: config_pda(),
                rules: rules_pda(config.active_rules_version),
                round,
                vault: vault_pda(&round),
                payer: self.keeper.pubkey(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::CreateRound { expected_round_id: id }.data(),
        };
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &keeper, &[]).map(|_| round)
    }
    fn join_with(&mut self, round: &Pubkey, wallet: &Keypair, hash: [u8; 32], amount: u64) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::JoinRound {
                config: config_pda(),
                round: *round,
                vault: vault_pda(round),
                entry: entry_pda(round, &wallet.pubkey()),
                wallet: wallet.pubkey(),
                payer: wallet.pubkey(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::JoinRound { expected_rules_hash: hash, entry_lamports: amount }.data(),
        };
        self.send(&[ix], wallet, &[])
    }
    fn join(&mut self, round: &Pubkey, wallet: &Keypair) -> Result<(), InstructionError> {
        let hash = self.account::<Round>(round).rules_hash;
        self.join_with(round, wallet, hash, D)
    }
    fn transition(&mut self, round: &Pubkey, data: Vec<u8>) -> Result<(), InstructionError> {
        let r: Round = self.account(round);
        let ix = Instruction {
            program_id: ID,
            accounts: acc::RoundTransition { config: config_pda(), round: *round, rules: rules_pda(r.rules_version) }
                .to_account_metas(None),
            data,
        };
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &keeper, &[])
    }
    fn seal(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
        self.transition(round, ix::SealLobby {}.data())
    }
    fn cancel(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
        self.transition(round, ix::CancelTimeout {}.data())
    }
    /// Claim for `entry_wallet`'s entry but pay out to `recipient`.
    fn claim_to(&mut self, round: &Pubkey, entry_wallet: &Pubkey, recipient: &Pubkey) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::ClaimFor {
                round: *round,
                vault: vault_pda(round),
                entry: entry_pda(round, entry_wallet),
                wallet: *recipient,
            }
            .to_account_metas(None),
            data: ix::ClaimFor {}.data(),
        };
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &keeper, &[])
    }
    fn claim(&mut self, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
        self.claim_to(round, wallet, wallet)
    }
    fn close_vault(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::CloseVault {
                round: *round,
                vault: vault_pda(round),
                rent_payer: self.keeper.pubkey(),
            }
            .to_account_metas(None),
            data: ix::CloseVault {}.data(),
        };
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &keeper, &[])
    }

    /// Config initialized and rules v1 published.
    fn ready() -> Self {
        let mut env = Self::new();
        let admin = env.admin.insecure_clone();
        env.initialize_config(&admin).unwrap();
        env.publish(&admin, rules(1)).unwrap();
        env
    }
}

fn expect_err(res: Result<impl std::fmt::Debug, InstructionError>, want: OrbshotError) {
    match res {
        Err(InstructionError::Custom(c)) => assert_eq!(c, custom(want), "expected {want:?}, got code {c}"),
        other => panic!("expected {want:?}, got {other:?}"),
    }
}

fn expect_anchor_err(res: Result<impl std::fmt::Debug, InstructionError>, code: u32) {
    match res {
        Err(InstructionError::Custom(c)) => assert_eq!(c, code),
        other => panic!("expected anchor error {code}, got {other:?}"),
    }
}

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

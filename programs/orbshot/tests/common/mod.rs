//! Shared LiteSVM harness for the program tests.
#![allow(dead_code, unused_imports)]

pub use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
pub use litesvm::LiteSVM;
pub use orbshot::errors::OrbshotError;
pub use orbshot::rules::{AssetProfile, RulesConfig};
pub use orbshot::state::{Config, Entry, Round, RoundStatus};
pub use orbshot::{accounts as acc, instruction as ix, seeds, ID};
pub use solana_account::Account;
pub use solana_clock::Clock;
pub use solana_instruction::{error::InstructionError, Instruction};
pub use solana_keypair::Keypair;
pub use solana_message::Message;
pub use solana_signer::Signer;
pub use solana_transaction::Transaction;

pub type Pubkey = anchor_lang::prelude::Pubkey;

pub const D: u64 = 100_000_000;
pub const SYSTEM: Pubkey = anchor_lang::system_program::ID;
pub const T0: i64 = 1_800_000_000;

// ------------------------------------------------------------------ harness

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub keeper: Keypair,
}

pub fn so_path() -> String {
    format!("{}/../../target/deploy/orbshot.so", env!("CARGO_MANIFEST_DIR"))
}

pub fn rules(version: u32) -> RulesConfig {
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

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &ID).0
}
pub fn config_pda() -> Pubkey {
    pda(&[seeds::CONFIG])
}
pub fn rules_pda(v: u32) -> Pubkey {
    pda(&[seeds::RULES, &v.to_le_bytes()])
}
pub fn round_pda(id: u64) -> Pubkey {
    pda(&[seeds::ROUND, &id.to_le_bytes()])
}
pub fn vault_pda(round: &Pubkey) -> Pubkey {
    pda(&[seeds::VAULT, round.as_ref()])
}
pub fn entry_pda(round: &Pubkey, wallet: &Pubkey) -> Pubkey {
    pda(&[seeds::ENTRY, round.as_ref(), wallet.as_ref()])
}
pub fn program_data() -> Pubkey {
    Pubkey::find_program_address(&[ID.as_ref()], &anchor_lang::solana_program::bpf_loader_upgradeable::ID).0
}

pub fn custom(e: OrbshotError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

impl Env {
    pub fn new() -> Self {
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

    pub fn set_time(&mut self, unix: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = unix;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Result<(), InstructionError> {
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

    pub fn account<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let a = self.svm.get_account(key).expect("account exists");
        T::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    pub fn lamports(&self, key: &Pubkey) -> u64 {
        self.svm.get_account(key).map(|a| a.lamports).unwrap_or(0)
    }
    pub fn funded(&mut self, lamports: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), lamports).unwrap();
        k
    }

    // ---- instruction builders
    pub fn initialize_config(&mut self, signer: &Keypair) -> Result<(), InstructionError> {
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
    pub fn publish(&mut self, signer: &Keypair, r: RulesConfig) -> Result<(), InstructionError> {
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
    pub fn admin_ix(&mut self, signer: &Keypair, data: Vec<u8>) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::AdminOnly { config: config_pda(), admin: signer.pubkey() }.to_account_metas(None),
            data,
        };
        self.send(&[ix], signer, &[])
    }
    pub fn accept_admin(&mut self, signer: &Keypair) -> Result<(), InstructionError> {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::AcceptAdmin { config: config_pda(), pending_admin: signer.pubkey() }.to_account_metas(None),
            data: ix::AcceptAdmin {}.data(),
        };
        self.send(&[ix], signer, &[])
    }
    pub fn create_round(&mut self, id: u64) -> Result<Pubkey, InstructionError> {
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
    pub fn join_with(&mut self, round: &Pubkey, wallet: &Keypair, hash: [u8; 32], amount: u64) -> Result<(), InstructionError> {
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
    pub fn join(&mut self, round: &Pubkey, wallet: &Keypair) -> Result<(), InstructionError> {
        let hash = self.account::<Round>(round).rules_hash;
        self.join_with(round, wallet, hash, D)
    }
    pub fn transition(&mut self, round: &Pubkey, data: Vec<u8>) -> Result<(), InstructionError> {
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
    pub fn seal(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
        self.transition(round, ix::SealLobby {}.data())
    }
    pub fn cancel(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
        self.transition(round, ix::CancelTimeout {}.data())
    }
    /// Claim for `entry_wallet`'s entry but pay out to `recipient`.
    pub fn claim_to(&mut self, round: &Pubkey, entry_wallet: &Pubkey, recipient: &Pubkey) -> Result<(), InstructionError> {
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
    pub fn claim(&mut self, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
        self.claim_to(round, wallet, wallet)
    }
    pub fn close_vault(&mut self, round: &Pubkey) -> Result<(), InstructionError> {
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
    pub fn ready() -> Self {
        let mut env = Self::new();
        let admin = env.admin.insecure_clone();
        env.initialize_config(&admin).unwrap();
        env.publish(&admin, rules(1)).unwrap();
        env
    }
}

pub fn expect_err(res: Result<impl std::fmt::Debug, InstructionError>, want: OrbshotError) {
    match res {
        Err(InstructionError::Custom(c)) => assert_eq!(c, custom(want), "expected {want:?}, got code {c}"),
        other => panic!("expected {want:?}, got {other:?}"),
    }
}

pub fn expect_anchor_err(res: Result<impl std::fmt::Debug, InstructionError>, code: u32) {
    match res {
        Err(InstructionError::Custom(c)) => assert_eq!(c, code),
        other => panic!("expected anchor error {code}, got {other:?}"),
    }
}

pub mod flow;

//! LiteSVM harness for orbshot-core: the SBF build of this program, the
//! pinned official ORE build (0dcb5c7) with mainnet singletons, the real
//! MagicBlock delegation + VRF programs, the real Pyth Lazer verifier with a
//! test trusted signer, and a no-op stand-in for the Magic program.
//!
//! Emulated (cannot run outside a MagicBlock validator): the PER itself and
//! the commit+undelegate. `per_enter` gives the record back to this program
//! as the ER validator would; `seal_and_return_shot` then runs for real
//! against the stub; `per_return` is the undelegation's base-state effect.
#![allow(dead_code)]

use ed25519_dalek::{Signer as _, SigningKey};
use litesvm::LiteSVM;
use orbshot_core::state::*;
use orbshot_core::{tag, ID};
use orbshot_spec::grant::Grant;
use orbshot_spec::rules::{launch_profile_example, RulesV2};
use orbshot_spec::HostSha;
use pyth_lazer_solana_contract::protocol::{
    message::SolanaMessage,
    payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},
    time::TimestampUs,
    ChannelId, Price, PriceFeedId,
};
use pyth_lazer_solana_contract::{
    ed25519_program_args, Ed25519SignatureOffsets, Storage, TrustedSignerInfo,
};
use serde_json::Value;
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::{Transaction, TransactionError};

pub const ORE: Pubkey = solana_pubkey::pubkey!("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
pub const ENTROPY: Pubkey = solana_pubkey::pubkey!("3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X");
pub const ORE_MINT_PROGRAM: Pubkey =
    solana_pubkey::pubkey!("mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx");
pub const BOARD: Pubkey = solana_pubkey::pubkey!("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
pub const ORE_CONFIG: Pubkey =
    solana_pubkey::pubkey!("9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy");
pub const TREASURY: Pubkey = solana_pubkey::pubkey!("45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG");
pub const TREASURY_ATA: Pubkey =
    solana_pubkey::pubkey!("GwZS8yBuPPkPgY4uh7eEhHN5EEdpkf7EBZ1za6nuP3wF");
pub const MINT: Pubkey = solana_pubkey::pubkey!("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
pub const MINT_AUTHORITY: Pubkey =
    solana_pubkey::pubkey!("BiN8KJqtGanTmHzgTyJA3ALwLaqygt5KzRydH7gX5rf4");
pub const VAR: Pubkey = solana_pubkey::pubkey!("BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E");
pub const FEE_COLLECTOR: Pubkey =
    solana_pubkey::pubkey!("DyB4Kv6V613gp2LWQTq1dwDYHGKuUEoDHnCouGUtxFiX");
pub const TOKEN: Pubkey = solana_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM: Pubkey =
    solana_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM: Pubkey = solana_pubkey::pubkey!("11111111111111111111111111111111");
pub const LOADER: Pubkey = solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const PYTH: Pubkey = solana_pubkey::pubkey!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
pub const IX_SYSVAR: Pubkey = solana_sdk_ids::sysvar::instructions::ID;
pub const SLOT_HASHES: Pubkey = solana_sdk_ids::sysvar::slot_hashes::ID;
pub const ED25519: Pubkey = solana_sdk_ids::ed25519_program::ID;
pub const DLP: Pubkey = solana_pubkey::pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
pub const MAGIC: Pubkey = solana_pubkey::pubkey!("Magic11111111111111111111111111111111111111");
pub const MAGIC_CONTEXT: Pubkey =
    solana_pubkey::pubkey!("MagicContext1111111111111111111111111111111");
pub const ACL: Pubkey = solana_pubkey::pubkey!("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1");
pub const VRF: Pubkey = solana_pubkey::pubkey!("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
pub const VRF_QUEUE: Pubkey =
    solana_pubkey::pubkey!("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");

pub const SOL: u64 = 1_000_000_000;
pub const ENTRY: u64 = SOL / 10;
pub const T0: i64 = 1_800_000_000;
pub const SLOT0: u64 = 490_000_000;
pub const NO: u8 = 255;
pub const CLUSTER: [u8; 32] = [7; 32];
pub const ORE_ROUND_LEN: usize = 952;

pub fn pk(b: [u8; 32]) -> Pubkey {
    Pubkey::new_from_array(b)
}
pub fn root() -> String {
    format!("{}/../..", env!("CARGO_MANIFEST_DIR"))
}
pub fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
pub fn put_u64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
pub fn ore_round(id: u64) -> Pubkey {
    pda(&[b"round", &id.to_le_bytes()], &ORE)
}
pub fn miner_of(auth: &Pubkey) -> Pubkey {
    pda(&[b"miner", auth.as_ref()], &ORE)
}
pub fn automation_of(auth: &Pubkey) -> Pubkey {
    pda(&[b"automation", auth.as_ref()], &ORE)
}
pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    pda(
        &[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()],
        &ATA_PROGRAM,
    )
}
pub fn config_pda() -> Pubkey {
    pda(&[b"config"], &ID)
}
pub fn arena_pda() -> Pubkey {
    pda(&[b"arena", &[0]], &ID)
}
pub fn rules_pda(hash: &[u8; 32]) -> Pubkey {
    pda(&[b"rules", hash], &ID)
}
pub fn round_pda(id: u64) -> Pubkey {
    pda(&[b"round", &id.to_le_bytes()], &ID)
}
pub fn vault_pda(round: &Pubkey) -> Pubkey {
    pda(&[b"vault", round.as_ref()], &ID)
}
pub fn entry_pda(round: &Pubkey, w: &Pubkey) -> Pubkey {
    pda(&[b"entry", round.as_ref(), w.as_ref()], &ID)
}
pub fn shot_pda(round: &Pubkey, w: &Pubkey) -> Pubkey {
    pda(&[b"shot", round.as_ref(), w.as_ref()], &ID)
}
pub fn evidence_pda(round: &Pubkey, kind: u8) -> Pubkey {
    pda(&[b"evidence", round.as_ref(), &[kind]], &ID)
}
pub fn wallet_miner_pda(w: &Pubkey) -> Pubkey {
    pda(&[b"wallet-miner", w.as_ref()], &ID)
}
pub fn auth_pda(w: &Pubkey) -> Pubkey {
    pda(&[b"ore-auth", w.as_ref()], &ID)
}
pub fn allow_pda(w: &Pubkey) -> Pubkey {
    pda(&[b"allow", w.as_ref()], &ID)
}
pub fn program_data(p: &Pubkey) -> Pubkey {
    pda(&[p.as_ref()], &LOADER)
}
pub fn vrf_identity() -> Pubkey {
    pk(ephemeral_rollups_pinocchio::vrf::pda::scoped_vrf_identity_const(&ID).0)
}
pub fn program_identity() -> Pubkey {
    pda(&[b"identity"], &ID)
}
pub fn permission_pda(shot: &Pubkey) -> Pubkey {
    pda(&[b"permission:", shot.as_ref()], &ACL)
}

fn snapshot(addr: &Pubkey) -> Account {
    use base64::Engine;
    let p = format!(
        "{}/prototypes/fixtures/ore/mainnet-accounts/{addr}.json",
        root()
    );
    let v: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let a = v.get("account").unwrap_or(&v);
    Account {
        lamports: a["lamports"].as_u64().unwrap(),
        data: base64::engine::general_purpose::STANDARD
            .decode(a["data"][0].as_str().unwrap())
            .unwrap(),
        owner: a["owner"].as_str().unwrap().parse().unwrap(),
        executable: false,
        rent_epoch: 0,
    }
}

/// Read a program account as its layout (all layouts are align-1 POD).
pub fn read<T: Layout>(d: &[u8]) -> Box<T> {
    assert_eq!(d.len(), T::LEN, "layout length");
    assert_eq!(d[0], T::TAG, "layout tag");
    let mut b: Box<std::mem::MaybeUninit<T>> = Box::new(std::mem::MaybeUninit::uninit());
    unsafe {
        std::ptr::copy_nonoverlapping(d.as_ptr(), b.as_mut_ptr() as *mut u8, T::LEN);
        Box::from_raw(Box::into_raw(b) as *mut T)
    }
}

pub struct Out {
    pub err: Option<TransactionError>,
    pub cu: u64,
    pub logs: Vec<String>,
}
impl Out {
    pub fn ok(&self) -> bool {
        self.err.is_none()
    }
    #[track_caller]
    pub fn expect(&self, what: &str) -> &Self {
        if let Some(e) = &self.err {
            panic!("{what} failed: {e:?}\n{}", self.logs.join("\n"));
        }
        self
    }
    /// Custom program error code, if any.
    pub fn code(&self) -> Option<u32> {
        match &self.err {
            Some(TransactionError::InstructionError(
                _,
                solana_instruction::error::InstructionError::Custom(c),
            )) => Some(*c),
            _ => None,
        }
    }
    #[track_caller]
    pub fn expect_err(&self, code: orbshot_core::error::E, what: &str) {
        assert_eq!(
            self.code(),
            Some(code as u32),
            "{what}: expected {code:?}, got {:?}\n{}",
            self.err,
            self.logs.join("\n")
        );
    }
}

pub struct H {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub keeper: Keypair,
    pub admission: SigningKey,
    pub admission_kp: Keypair,
    pub oracle: SigningKey,
    pub pyth_treasury: Pubkey,
    pub rules: RulesV2,
    pub rules_hash: [u8; 32],
    pub ore_slot: u64,
    pub nonce: u64,
    /// `grant()` allowlists a wallet on first use (off for allowlist tests).
    pub auto_allow: bool,
    /// Instruction tag → (min CU, max CU, max serialized tx bytes), successes only.
    pub cu: std::collections::BTreeMap<u8, (u64, u64, usize)>,
    /// Every successful orbshot-core instruction, in order (SDK transcript parity).
    pub transcript: Vec<Instruction>,
    /// Pyth Ed25519 precompile instructions that preceded each successful submit_snapshot.
    pub precompiles: Vec<Instruction>,
}

impl H {
    pub fn new() -> Self {
        Self::with_rules(launch_profile_example())
    }

    /// Harness publishing `rules` (e.g. the isolated 20-seat capacity profile).
    pub fn with_rules(rules: RulesV2) -> Self {
        let mut svm = LiteSVM::new().with_log_bytes_limit(Some(400_000));
        let fx = |n: &str| format!("{}/fixtures/programs/{n}", root());
        let ore_fx = |n: &str| format!("{}/prototypes/fixtures/ore/{n}", root());
        svm.add_program_from_file(ID, format!("{}/target/deploy/orbshot_core_program.so", root()))
            .expect("program not built: cargo build-sbf --arch v3 --manifest-path programs/orbshot-core-program/Cargo.toml");
        // ORBSHOT_ORE_BINARY=mainnet loads the read-only dump of the deployed
        // program (sha256 d8e7977e…, slot 477546227); default: source build 0dcb5c7.
        let ore_bin = match std::env::var("ORBSHOT_ORE_BINARY").as_deref() {
            Ok("mainnet") => format!("mainnet-programs/{ORE}.so"),
            _ => "ore-0dcb5c7.so".to_string(),
        };
        svm.add_program_from_file(ORE, ore_fx(&ore_bin)).unwrap();
        svm.add_program_from_file(ENTROPY, ore_fx(&format!("mainnet-programs/{ENTROPY}.so")))
            .unwrap();
        svm.add_program_from_file(
            ORE_MINT_PROGRAM,
            ore_fx(&format!("mainnet-programs/{ORE_MINT_PROGRAM}.so")),
        )
        .unwrap();
        svm.add_program_from_file(PYTH, fx("pyth_lazer_verifier.so"))
            .unwrap();
        svm.add_program_from_file(VRF, fx("magicblock_vrf.so"))
            .unwrap();
        svm.add_program_from_file(DLP, fx("magicblock_delegation.so"))
            .unwrap();
        svm.add_program_from_file(MAGIC, format!("{}/tests/fixtures/magic-stub/target/deploy/magic_stub.so", env!("CARGO_MANIFEST_DIR")))
            .expect("magic-stub not built: cargo build-sbf --arch v3 --manifest-path programs/orbshot-core/tests/fixtures/magic-stub/Cargo.toml");

        use base64::Engine;
        let q: Value =
            serde_json::from_str(&std::fs::read_to_string(fx("vrf_queue.json")).unwrap()).unwrap();
        let data = base64::engine::general_purpose::STANDARD
            .decode(q["account"]["data"][0].as_str().unwrap())
            .unwrap();
        svm.set_account(
            VRF_QUEUE,
            Account {
                lamports: q["account"]["lamports"].as_u64().unwrap(),
                data,
                owner: VRF,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();

        let oracle = SigningKey::from_bytes(&[42u8; 32]);
        let pyth_treasury = Pubkey::new_unique();
        svm.airdrop(&pyth_treasury, SOL).unwrap();
        let mut signers = [TrustedSignerInfo::<Pubkey>::default(); 5];
        signers[0] = TrustedSignerInfo {
            pubkey: Pubkey::new_from_array(oracle.verifying_key().to_bytes()),
            expires_at: i64::MAX,
        };
        let storage = Storage {
            top_authority: Pubkey::new_unique(),
            treasury: pyth_treasury,
            single_update_fee_in_lamports: 1,
            num_trusted_signers: 1,
            trusted_signers: signers,
            num_trusted_ecdsa_signers: 0,
            trusted_ecdsa_signers: Default::default(),
            _extra_space: [0; 43],
        };
        let mut bytes = Vec::new();
        anchor_lang::AccountSerialize::try_serialize(&storage, &mut bytes).unwrap();
        svm.set_account(
            pyth_lazer_solana_contract::STORAGE_ID,
            Account {
                lamports: 10_000_000,
                data: bytes,
                owner: PYTH,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();

        for a in [
            ORE_CONFIG,
            TREASURY,
            TREASURY_ATA,
            MINT,
            MINT_AUTHORITY,
            VAR,
            BOARD,
        ] {
            svm.set_account(a, snapshot(&a)).unwrap();
        }
        svm.airdrop(&FEE_COLLECTOR, SOL).unwrap();

        let admin = Keypair::new();
        let keeper = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100 * SOL).unwrap();
        svm.airdrop(&keeper.pubkey(), 1_000 * SOL).unwrap();
        let admission = SigningKey::from_bytes(&[9u8; 32]);
        let admission_kp = Keypair::new_from_array([9u8; 32]);
        assert_eq!(
            admission_kp.pubkey().to_bytes(),
            admission.verifying_key().to_bytes()
        );
        svm.airdrop(&admission_kp.pubkey(), SOL).unwrap();

        // LiteSVM deploys with no upgrade authority: make `admin` the
        // authority (ProgramData: u32 tag, u64 slot, Option<Pubkey> at 12).
        let mut pd = svm.get_account(&program_data(&ID)).unwrap();
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
        svm.set_account(program_data(&ID), pd).unwrap();
        let ore_pd = svm.get_account(&program_data(&ORE)).unwrap();
        assert_eq!(ore_pd.owner, LOADER);
        let ore_slot = u64_at(&ore_pd.data, 4);

        let rules_hash = rules.hash::<HostSha>();
        let mut h = H {
            svm,
            admin,
            keeper,
            admission,
            admission_kp,
            oracle,
            pyth_treasury,
            rules,
            rules_hash,
            ore_slot,
            nonce: 0,
            auto_allow: true,
            cu: Default::default(),
            transcript: Vec::new(),
            precompiles: Vec::new(),
        };
        h.set_clock(SLOT0, T0);
        h
    }

    // ------------------------------------------------------------ chain
    pub fn set_clock(&mut self, slot: u64, unix: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.slot = slot;
        c.unix_timestamp = unix;
        self.svm.set_sysvar(&c);
    }
    pub fn clock(&self) -> Clock {
        self.svm.get_sysvar()
    }
    pub fn warp(&mut self, dslot: u64, dt: i64) {
        let c = self.clock();
        self.set_clock(c.slot + dslot, c.unix_timestamp + dt);
    }
    pub fn data(&self, k: &Pubkey) -> Vec<u8> {
        self.svm.get_account(k).map(|a| a.data).unwrap_or_default()
    }
    pub fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }
    pub fn owner(&self, k: &Pubkey) -> Option<Pubkey> {
        self.svm.get_account(k).map(|a| a.owner)
    }
    pub fn exists(&self, k: &Pubkey) -> bool {
        self.svm
            .get_account(k)
            .map(|a| a.lamports > 0)
            .unwrap_or(false)
    }
    /// Switch the cluster rent rate (SIMD-0194/0437 configurations).
    pub fn set_rent_per_byte(&mut self, lamports_per_byte: u64) {
        let mut r: solana_rent::Rent = self.svm.get_sysvar();
        r.lamports_per_byte = lamports_per_byte;
        self.svm.set_sysvar(&r);
        assert_eq!(self.rent(0), 128 * lamports_per_byte, "rent sysvar applied");
    }
    pub fn rent(&self, len: usize) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(len)
    }
    pub fn funded(&mut self, l: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), l).unwrap();
        k
    }
    pub fn round(&self, id: u64) -> Box<Round> {
        read(&self.data(&round_pda(id)))
    }
    pub fn entry(&self, id: u64, w: &Pubkey) -> Box<Entry> {
        read(&self.data(&entry_pda(&round_pda(id), w)))
    }
    pub fn arena(&self) -> Box<Arena> {
        read(&self.data(&arena_pda()))
    }
    pub fn tx(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Out {
        let mut signers: Vec<&Keypair> = vec![payer];
        signers.extend(extra.iter().filter(|k| k.pubkey() != payer.pubkey()));
        let tx = Transaction::new(
            &signers,
            Message::new(ixs, Some(&payer.pubkey())),
            self.svm.latest_blockhash(),
        );
        let o = self.send(tx);
        if o.ok() {
            self.transcript
                .extend(ixs.iter().filter(|i| i.program_id == ID).cloned());
            if ixs
                .iter()
                .any(|i| i.program_id == ID && i.data.first() == Some(&tag::SUBMIT_SNAPSHOT))
            {
                self.precompiles
                    .extend(ixs.iter().filter(|i| i.program_id == ED25519).cloned());
            }
        }
        o
    }
    fn send(&mut self, tx: Transaction) -> Out {
        let size = 1 + tx.signatures.len() * 64 + tx.message.serialize().len();
        let keys = tx.message.account_keys.clone();
        let t = tx
            .message
            .instructions
            .iter()
            .find(|i| keys[i.program_id_index as usize] == ID)
            .and_then(|i| i.data.first().copied());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        match res {
            Ok(m) => {
                if let Some(t) = t {
                    let e = self.cu.entry(t).or_insert((u64::MAX, 0, 0));
                    *e = (
                        e.0.min(m.compute_units_consumed),
                        e.1.max(m.compute_units_consumed),
                        e.2.max(size),
                    );
                }
                Out {
                    err: None,
                    cu: m.compute_units_consumed,
                    logs: m.logs,
                }
            }
            Err(f) => Out {
                err: Some(f.err),
                cu: f.meta.compute_units_consumed,
                logs: f.meta.logs,
            },
        }
    }
    pub fn k(&mut self, ix: Instruction) -> Out {
        let keeper = self.keeper.insecure_clone();
        self.tx(&[ix], &keeper, &[])
    }
    /// PDA-signer simulation (VRF oracle callbacks): signatures unchecked for one tx.
    pub fn unsigned(&mut self, ix: Instruction) -> Out {
        let msg = Message::new_with_blockhash(
            std::slice::from_ref(&ix),
            Some(&self.keeper.pubkey()),
            &self.svm.latest_blockhash(),
        );
        let mut tx = Transaction::new_unsigned(msg);
        tx.signatures =
            vec![Default::default(); tx.message.header.num_required_signatures as usize];
        let svm = std::mem::take(&mut self.svm);
        self.svm = svm.with_sigverify(false);
        let o = self.send(tx);
        let svm = std::mem::take(&mut self.svm);
        self.svm = svm.with_sigverify(true);
        if o.ok() && ix.program_id == ID {
            self.transcript.push(ix);
        }
        o
    }

    pub fn ix(&self, t: u8, args: &[u8], metas: Vec<AccountMeta>) -> Instruction {
        let mut data = vec![t];
        data.extend_from_slice(args);
        Instruction {
            program_id: ID,
            accounts: metas,
            data,
        }
    }

    // ------------------------------------------------------------ ORE
    /// ORE board at the start of official round K, waiting for its first deploy.
    pub fn ore_fresh_round(&mut self) -> u64 {
        let k = u64_at(&self.data(&BOARD), 8);
        let mut b = self.svm.get_account(&BOARD).unwrap();
        put_u64(&mut b.data, 16, 0);
        put_u64(&mut b.data, 24, u64::MAX);
        self.svm.set_account(BOARD, b).unwrap();
        let mut r = vec![0u8; ORE_ROUND_LEN];
        r[0] = 109;
        put_u64(&mut r, 8, k);
        put_u64(&mut r, 648, u64::MAX);
        r[664..696].copy_from_slice(self.keeper.pubkey().as_ref());
        let lam = self.rent(ORE_ROUND_LEN);
        self.svm
            .set_account(
                ore_round(k),
                Account {
                    lamports: lam,
                    data: r,
                    owner: ORE,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
        let mut var = self.svm.get_account(&VAR).unwrap();
        var.data[112..144].copy_from_slice(&[1u8; 32]);
        var.data[144..176].copy_from_slice(&[2u8; 32]);
        var.data[176..208].copy_from_slice(&[3u8; 32]);
        self.svm.set_account(VAR, var).unwrap();
        k
    }
    pub fn board(&self) -> (u64, u64, u64) {
        let b = self.data(&BOARD);
        (u64_at(&b, 8), u64_at(&b, 16), u64_at(&b, 24))
    }
    pub fn ore_deploy_direct(
        &self,
        authority: &Pubkey,
        round_id: u64,
        amount: u64,
        mask: u32,
    ) -> Instruction {
        let mut data = vec![6];
        data.extend_from_slice(&amount.to_le_bytes());
        data.extend_from_slice(&mask.to_le_bytes());
        Instruction {
            program_id: ORE,
            accounts: vec![
                AccountMeta::new(*authority, true),
                AccountMeta::new(*authority, false),
                AccountMeta::new(automation_of(authority), false),
                AccountMeta::new(BOARD, false),
                AccountMeta::new_readonly(ORE_CONFIG, false),
                AccountMeta::new(miner_of(authority), false),
                AccountMeta::new(ore_round(round_id), false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(ORE, false),
                AccountMeta::new(VAR, false),
                AccountMeta::new_readonly(ENTROPY, false),
            ],
            data,
        }
    }
    pub fn ore_reset(&self, round_id: u64, top_miner: Pubkey) -> Instruction {
        Instruction {
            program_id: ORE,
            accounts: vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(BOARD, false),
                AccountMeta::new_readonly(ORE_CONFIG, false),
                AccountMeta::new(FEE_COLLECTOR, false),
                AccountMeta::new(MINT, false),
                AccountMeta::new(ore_round(round_id), false),
                AccountMeta::new(ore_round(round_id + 1), false),
                AccountMeta::new_readonly(top_miner, false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new(TREASURY_ATA, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(TOKEN, false),
                AccountMeta::new_readonly(ORE, false),
                AccountMeta::new_readonly(SLOT_HASHES, false),
                AccountMeta::new(VAR, false),
                AccountMeta::new_readonly(ENTROPY, false),
                AccountMeta::new(MINT_AUTHORITY, false),
                AccountMeta::new_readonly(ORE_MINT_PROGRAM, false),
            ],
            data: vec![9],
        }
    }
    /// Reveal a test-controlled entropy value and run the real ORE Reset,
    /// trying each candidate as the top-miner account.
    pub fn ore_finish_round(&mut self, k: u64, winning_square: u64, candidates: &[Pubkey]) {
        let mut r1 = winning_square + 25 * 7_919;
        while r1.reverse_bits().is_multiple_of(500) {
            r1 += 25;
        }
        let mut value = [0u8; 32];
        value[..8].copy_from_slice(&r1.to_le_bytes());
        let mut var = self.svm.get_account(&VAR).unwrap();
        var.data[112..144].copy_from_slice(&[7u8; 32]);
        var.data[144..176].copy_from_slice(&[9u8; 32]);
        var.data[176..208].copy_from_slice(&value);
        self.svm.set_account(VAR, var).unwrap();
        let (_, _, end) = self.board();
        let t = self.clock().unix_timestamp;
        self.set_clock(end + 61, t + 60);
        let mut last = vec![];
        for c in candidates {
            let o = self.k(self.ore_reset(k, *c));
            if o.ok() {
                return;
            }
            last = o.logs;
        }
        panic!("ORE reset failed:\n{}", last.join("\n"));
    }

    /// Write the instruction transcript (SDK parity input) to target/orbshot-core/.
    pub fn write_transcript(&self, name: &str, ctx: serde_json::Value) {
        let hexs = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        let ixs: Vec<serde_json::Value> = self
            .transcript
            .iter()
            .map(|i| {
                serde_json::json!({
                    "tag": i.data[0],
                    "data": hexs(&i.data),
                    "accounts": i.accounts.iter().map(|a| serde_json::json!([a.pubkey.to_string(), a.is_signer, a.is_writable])).collect::<Vec<_>>(),
                })
            })
            .collect();
        let out = serde_json::json!({
            "keeper": self.keeper.pubkey().to_string(),
            "admin": self.admin.pubkey().to_string(),
            "admission": self.admission_kp.pubkey().to_string(),
            "pyth_treasury": self.pyth_treasury.to_string(),
            "rules_hash": hexs(&self.rules_hash),
            "context": ctx,
            "instructions": ixs,
            "pyth_ed25519": self.precompiles.iter().map(|i| hexs(&i.data)).collect::<Vec<_>>(),
        });
        let dir = format!("{}/target/orbshot-core", root());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            format!("{dir}/{name}.json"),
            serde_json::to_string_pretty(&out).unwrap(),
        )
        .unwrap();
    }

    /// Write the CU / size report (A17 evidence) to target/orbshot-core/.
    pub fn write_cu_report(&self, name: &str) {
        let names = orbshot_core_tag_names();
        let mut m = serde_json::Map::new();
        for (t, (lo, hi, sz)) in &self.cu {
            let n = names
                .iter()
                .find(|(x, _)| x == t)
                .map(|(_, n)| *n)
                .unwrap_or("?");
            m.insert(
                n.to_string(),
                serde_json::json!({"tag": t, "cu_min": lo, "cu_max": hi, "tx_bytes_max": sz}),
            );
        }
        let elf = std::fs::metadata(format!("{}/target/deploy/orbshot_core_program.so", root()))
            .map(|x| x.len())
            .unwrap_or(0);
        let out = serde_json::json!({"program": ID.to_string(), "elf_bytes": elf, "ore": "source build 0dcb5c7", "instructions": m});
        let dir = format!("{}/target/orbshot-core", root());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            format!("{dir}/{name}.json"),
            serde_json::to_string_pretty(&out).unwrap(),
        )
        .unwrap();
    }

    // ------------------------------------------------------------ admin
    pub fn init_config(&mut self) {
        let mut a = vec![];
        a.extend_from_slice(self.admin.pubkey().as_ref());
        a.extend_from_slice(self.admission_kp.pubkey().as_ref());
        a.extend_from_slice(&CLUSTER);
        a.extend_from_slice(program_data(&ORE).as_ref());
        a.extend_from_slice(&self.ore_slot.to_le_bytes());
        let ix = self.ix(
            tag::INITIALIZE_CONFIG,
            &a,
            vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new(config_pda(), false),
                AccountMeta::new(arena_pda(), false),
                AccountMeta::new_readonly(program_data(&ID), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        let admin = self.admin.insecure_clone();
        self.tx(&[ix], &admin, &[]).expect("initialize_config");
        let ix = self.ix(
            tag::PUBLISH_RULES,
            &self.rules.encode(),
            vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new(config_pda(), false),
                AccountMeta::new(rules_pda(&self.rules_hash), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        self.tx(&[ix], &admin, &[]).expect("publish_rules");
    }
    pub fn admin_ix(&mut self, t: u8, args: &[u8]) -> Out {
        let ix = self.ix(
            t,
            args,
            vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new(config_pda(), false),
            ],
        );
        let admin = self.admin.insecure_clone();
        self.tx(&[ix], &admin, &[])
    }

    // ------------------------------------------------------------ lobby
    pub fn create_round_ix(&self, id: u64) -> Instruction {
        let round = round_pda(id);
        self.ix(
            tag::CREATE_ROUND,
            &id.to_le_bytes(),
            vec![
                AccountMeta::new_readonly(self.admission_kp.pubkey(), true),
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(config_pda(), false),
                AccountMeta::new(arena_pda(), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
                AccountMeta::new(round, false),
                AccountMeta::new(vault_pda(&round), false),
                AccountMeta::new_readonly(BOARD, false),
                AccountMeta::new_readonly(program_data(&ORE), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        )
    }
    pub fn create_round(&mut self, id: u64) -> Out {
        let ix = self.create_round_ix(id);
        let (keeper, adm) = (
            self.keeper.insecure_clone(),
            self.admission_kp.insecure_clone(),
        );
        self.tx(&[ix], &keeper, &[&adm])
    }

    /// Ed25519 precompile instruction with all data inline (indexes u16::MAX).
    pub fn ed25519_ix(sk: &SigningKey, msg: &[u8]) -> Instruction {
        let sig = sk.sign(msg).to_bytes();
        let pkb = sk.verifying_key().to_bytes();
        let mut d = vec![1u8, 0];
        for v in [
            48u16,
            u16::MAX,
            16,
            u16::MAX,
            112,
            msg.len() as u16,
            u16::MAX,
        ] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(&pkb);
        d.extend_from_slice(&sig);
        d.extend_from_slice(msg);
        Instruction {
            program_id: ED25519,
            accounts: vec![],
            data: d,
        }
    }

    pub fn set_allowed_ix(&self, w: &Pubkey, allowed: u8) -> Instruction {
        let mut a = w.to_bytes().to_vec();
        a.push(allowed);
        self.ix(
            tag::SET_ALLOWED,
            &a,
            vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new_readonly(config_pda(), false),
                AccountMeta::new(allow_pda(w), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        )
    }
    pub fn set_allowed(&mut self, w: &Pubkey, allowed: u8) -> Out {
        let ix = self.set_allowed_ix(w, allowed);
        let admin = self.admin.insecure_clone();
        self.tx(&[ix], &admin, &[])
    }

    pub fn grant(
        &mut self,
        id: u64,
        w: &Pubkey,
        seat: u8,
        extras: u8,
        max_debit: u64,
        session: &Pubkey,
    ) -> Grant {
        if self.auto_allow && !self.exists(&allow_pda(w)) {
            self.set_allowed(w, 1).expect("allowlist wallet");
        }
        self.nonce += 1;
        let r = self.round(id);
        Grant {
            program_id: ID.to_bytes(),
            cluster: CLUSTER,
            arena: 0,
            round_id: id,
            official_round: r.official_round.get(),
            wallet: w.to_bytes(),
            seat,
            extras,
            nonce: self.nonce,
            expires_at: r.offer_deadline.get(),
            rules_hash: r.rules_hash,
            max_debit,
            session_signer: session.to_bytes(),
        }
    }
    pub fn join_ixs(&self, g: &Grant, signer: &SigningKey) -> Vec<Instruction> {
        let w = pk(g.wallet);
        let round = round_pda(g.round_id);
        let auth = auth_pda(&w);
        let mut a = vec![g.seat, g.extras];
        a.extend_from_slice(&g.nonce.to_le_bytes());
        a.extend_from_slice(&g.expires_at.to_le_bytes());
        a.extend_from_slice(&g.max_debit.to_le_bytes());
        a.extend_from_slice(&g.session_signer);
        a.extend_from_slice(&0u16.to_le_bytes());
        let ix = self.ix(
            tag::JOIN_ROUND,
            &a,
            vec![
                AccountMeta::new(w, true),
                AccountMeta::new_readonly(config_pda(), false),
                AccountMeta::new(round, false),
                AccountMeta::new(vault_pda(&round), false),
                AccountMeta::new(entry_pda(&round, &w), false),
                AccountMeta::new_readonly(rules_pda(&g.rules_hash), false),
                AccountMeta::new_readonly(IX_SYSVAR, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new(wallet_miner_pda(&w), false),
                AccountMeta::new(auth, false),
                AccountMeta::new_readonly(miner_of(&auth), false),
                AccountMeta::new_readonly(program_data(&ORE), false),
                AccountMeta::new_readonly(allow_pda(&w), false),
            ],
        );
        vec![Self::ed25519_ix(signer, &g.encode()), ix]
    }
    pub fn join(&mut self, id: u64, w: &Keypair, seat: u8, extras: u8, session: &Pubkey) -> Out {
        let g = self.grant(
            id,
            &w.pubkey(),
            seat,
            extras,
            2 * ENTRY + extras as u64 * 10_000_000 + 10_000_000,
            session,
        );
        let ixs = self.join_ixs(&g, &self.admission.clone());
        self.tx(&ixs, w, &[])
    }
    pub fn seal_lobby(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::SEAL_LOBBY,
            &[],
            vec![
                AccountMeta::new_readonly(config_pda(), false),
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
            ],
        );
        self.k(ix)
    }
    pub fn cancel_timeout(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::CANCEL_TIMEOUT,
            &[],
            vec![AccountMeta::new(round_pda(id), false)],
        );
        self.k(ix)
    }

    // ------------------------------------------------------------ pair + shots
    pub fn request_pair(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::REQUEST_PAIR,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
                AccountMeta::new(VRF_QUEUE, false),
                AccountMeta::new_readonly(program_identity(), false),
                AccountMeta::new_readonly(VRF, false),
                AccountMeta::new_readonly(SLOT_HASHES, false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        self.k(ix)
    }
    pub fn consume_pair(&mut self, id: u64, identity: Pubkey, randomness: [u8; 32]) -> Out {
        let ix = self.ix(
            tag::CONSUME_PAIR,
            &randomness,
            vec![
                AccountMeta::new_readonly(identity, true),
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
            ],
        );
        self.unsigned(ix)
    }
    pub fn init_shot(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let ix = self.ix(
            tag::INIT_SHOT,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round, false),
                AccountMeta::new_readonly(entry_pda(&round, w), false),
                AccountMeta::new(shot_pda(&round, w), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        self.k(ix)
    }
    pub fn schedule(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::SCHEDULE_ROUND,
            &[],
            vec![
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
            ],
        );
        self.k(ix)
    }
    pub fn delegation_record(shot: &Pubkey) -> Pubkey {
        pda(&[b"delegation", shot.as_ref()], &DLP)
    }
    pub fn delegate_shot(&mut self, id: u64, w: &Pubkey) -> Out {
        let ix = self.delegate_shot_ix(id, w);
        self.k(ix)
    }
    /// The production keeper's shape (SDK `actionInstructions`): delegate one
    /// record and verify it for READY in the same transaction, saving one
    /// confirmation inside the start lead.
    pub fn delegate_and_ready(&mut self, id: u64, seat: u8, w: &Pubkey) -> Out {
        let ixs = [
            self.delegate_shot_ix(id, w),
            self.mark_ready_ix(id, &[(seat, *w)]),
        ];
        let keeper = self.keeper.insecure_clone();
        self.tx(&ixs, &keeper, &[])
    }
    pub fn delegate_shot_ix(&self, id: u64, w: &Pubkey) -> Instruction {
        let round = round_pda(id);
        let shot = shot_pda(&round, w);
        self.ix(
            tag::DELEGATE_SHOT,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(shot, false),
                AccountMeta::new_readonly(ID, false),
                AccountMeta::new(pda(&[b"buffer", shot.as_ref()], &ID), false),
                AccountMeta::new(Self::delegation_record(&shot), false),
                AccountMeta::new(pda(&[b"delegation-metadata", shot.as_ref()], &DLP), false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(DLP, false),
                AccountMeta::new_readonly(round, false),
                AccountMeta::new_readonly(entry_pda(&round, w), false),
            ],
        )
    }
    pub fn mark_ready(&mut self, id: u64, wallets: &[(u8, Pubkey)]) -> Out {
        let ix = self.mark_ready_ix(id, wallets);
        self.k(ix)
    }
    pub fn mark_ready_ix(&self, id: u64, wallets: &[(u8, Pubkey)]) -> Instruction {
        let round = round_pda(id);
        let mut metas = vec![AccountMeta::new(round, false)];
        let mut a = vec![wallets.len() as u8];
        for (seat, w) in wallets {
            let shot = shot_pda(&round, w);
            metas.push(AccountMeta::new_readonly(shot, false));
            metas.push(AccountMeta::new_readonly(
                Self::delegation_record(&shot),
                false,
            ));
            a.push(*seat);
        }
        self.ix(tag::MARK_READY, &a, metas)
    }
    /// PER entry emulation: the ER validator holds the delegated record as
    /// owned by its program; the program-created private permission exists.
    pub fn per_enter(&mut self, id: u64, w: &Pubkey) {
        let shot = shot_pda(&round_pda(id), w);
        let mut a = self.svm.get_account(&shot).unwrap();
        a.owner = ID;
        // init_permission pays the Magic rent from the record itself. The
        // deployed devnet ACL allocates 101 B for one member (live evidence,
        // 2026-12-16): (101 + 60) * 32 lamports. The record must stay
        // rent-exempt afterwards or the PER rejects InsufficientFundsForRent.
        a.lamports -= (101 + 60) * 32;
        assert!(
            a.lamports >= self.rent(a.data.len()),
            "shot below rent exemption after paying its PER permission"
        );
        self.svm.set_account(shot, a).unwrap();
        let mut d = vec![0u8; 1 + 1 + 32 + 4 + 33 + 1];
        d[2..34].copy_from_slice(shot.as_ref());
        d[34] = 1;
        self.svm
            .set_account(
                permission_pda(&shot),
                Account {
                    lamports: 1_000_000,
                    data: d,
                    owner: ACL,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }
    pub fn replace_selection_ix(
        &self,
        id: u64,
        owner: &Pubkey,
        signer: &Pubkey,
        rev: u32,
        market: [u8; 2],
        extras: [u8; 3],
    ) -> Instruction {
        let shot = shot_pda(&round_pda(id), owner);
        let mut a = rev.to_le_bytes().to_vec();
        a.extend_from_slice(&market);
        a.extend_from_slice(&extras);
        self.ix(
            tag::REPLACE_SELECTION,
            &a,
            vec![
                AccountMeta::new_readonly(*signer, true),
                AccountMeta::new(shot, false),
                AccountMeta::new_readonly(permission_pda(&shot), false),
            ],
        )
    }
    pub fn seal_and_return(&mut self, id: u64, w: &Pubkey) -> Out {
        let shot = shot_pda(&round_pda(id), w);
        let ix = self.ix(
            tag::SEAL_AND_RETURN_SHOT,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(shot, false),
                AccountMeta::new(MAGIC_CONTEXT, false),
                AccountMeta::new_readonly(MAGIC, false),
            ],
        );
        self.k(ix)
    }

    // ------------------------------------------------------------ oracle
    pub fn price_message(&self, ts: i64, feeds: [(u32, i64); 2]) -> Vec<u8> {
        let us = ts as u64 * 1_000_000;
        let data = PayloadData {
            timestamp_us: TimestampUs::from_micros(us),
            channel_id: ChannelId::FIXED_RATE_200,
            feeds: feeds
                .iter()
                .map(|(id, price)| PayloadFeedData {
                    feed_id: PriceFeedId(*id),
                    properties: vec![
                        PayloadPropertyValue::Price(Price::from_mantissa(*price).ok()),
                        PayloadPropertyValue::Exponent(-8),
                        PayloadPropertyValue::Confidence(Price::from_mantissa(price / 1000).ok()),
                        PayloadPropertyValue::FeedUpdateTimestamp(Some(TimestampUs::from_micros(
                            us - 200_000,
                        ))),
                    ],
                })
                .collect(),
        };
        let mut payload = Vec::new();
        data.serialize::<byteorder::LE>(&mut payload).unwrap();
        let msg = SolanaMessage {
            signature: self.oracle.sign(&payload).to_bytes(),
            public_key: self.oracle.verifying_key().to_bytes(),
            payload,
        };
        let mut out = Vec::new();
        msg.serialize(&mut out).unwrap();
        out
    }
    pub fn snapshot_ixs(&self, id: u64, kind: u8, message: &[u8]) -> Vec<Instruction> {
        let round = round_pda(id);
        let mut a = vec![kind, 0, 0];
        a.extend_from_slice(&(message.len() as u16).to_le_bytes());
        a.extend_from_slice(message);
        let ix = self.ix(
            tag::SUBMIT_SNAPSHOT,
            &a,
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round, false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
                AccountMeta::new(evidence_pda(&round, kind), false),
                AccountMeta::new_readonly(PYTH, false),
                AccountMeta::new_readonly(pyth_lazer_solana_contract::STORAGE_ID, false),
                AccountMeta::new(self.pyth_treasury, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(IX_SYSVAR, false),
            ],
        );
        let offsets = Ed25519SignatureOffsets::new(message, 1, 6);
        vec![
            Instruction {
                program_id: ED25519,
                accounts: vec![],
                data: ed25519_program_args(&[offsets]),
            },
            ix,
        ]
    }
    pub fn submit_snapshot(&mut self, id: u64, kind: u8, ts: i64, feeds: [(u32, i64); 2]) -> Out {
        let msg = self.price_message(ts, feeds);
        let ixs = self.snapshot_ixs(id, kind, &msg);
        let keeper = self.keeper.insecure_clone();
        self.tx(&ixs, &keeper, &[])
    }
    pub fn feed_of(&self, asset: u16) -> u32 {
        self.rules.asset(asset).unwrap().lazer_feed_id
    }

    // ------------------------------------------------------------ settle
    pub fn register_reveal(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let ix = self.ix(
            tag::REGISTER_REVEAL,
            &[],
            vec![
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new_readonly(shot_pda(&round, w), false),
            ],
        );
        self.k(ix)
    }
    pub fn score(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let ix = self.ix(
            tag::SCORE_ENTRY,
            &[],
            vec![
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
            ],
        );
        self.k(ix)
    }
    pub fn finalize(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::FINALIZE_ROUND,
            &[],
            vec![AccountMeta::new(round_pda(id), false)],
        );
        self.k(ix)
    }
    pub fn claim_for(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let ix = self.ix(
            tag::CLAIM_FOR,
            &[],
            vec![
                AccountMeta::new(round, false),
                AccountMeta::new(vault_pda(&round), false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new(*w, false),
            ],
        );
        self.k(ix)
    }

    // ------------------------------------------------------------ mining
    pub fn request_mapping(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::REQUEST_MAPPING,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new(VRF_QUEUE, false),
                AccountMeta::new_readonly(program_identity(), false),
                AccountMeta::new_readonly(VRF, false),
                AccountMeta::new_readonly(SLOT_HASHES, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(config_pda(), false),
            ],
        );
        self.k(ix)
    }
    pub fn consume_mapping(&mut self, id: u64, identity: Pubkey, out: [u8; 32]) -> Out {
        let ix = self.ix(
            tag::CONSUME_MAPPING,
            &out,
            vec![
                AccountMeta::new_readonly(identity, true),
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(config_pda(), false),
            ],
        );
        self.unsigned(ix)
    }
    pub fn deploy_ix(&self, id: u64, w: &Pubkey, official: u64) -> Instruction {
        let round = round_pda(id);
        let auth = auth_pda(w);
        self.ix(
            tag::DEPLOY_ORE,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new_readonly(config_pda(), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new(*w, false),
                AccountMeta::new(wallet_miner_pda(w), false),
                AccountMeta::new(auth, false),
                AccountMeta::new(automation_of(&auth), false),
                AccountMeta::new(BOARD, false),
                AccountMeta::new_readonly(ORE_CONFIG, false),
                AccountMeta::new(miner_of(&auth), false),
                AccountMeta::new(ore_round(official), false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(ORE, false),
                AccountMeta::new(VAR, false),
                AccountMeta::new_readonly(ENTROPY, false),
                AccountMeta::new_readonly(program_data(&ORE), false),
            ],
        )
    }
    pub fn deploy(&mut self, id: u64, w: &Pubkey, official: u64) -> Out {
        let ix = self.deploy_ix(id, w, official);
        self.k(ix)
    }
    pub fn release_unused(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let ix = self.ix(
            tag::RELEASE_UNUSED,
            &[],
            vec![
                AccountMeta::new_readonly(config_pda(), false),
                AccountMeta::new_readonly(rules_pda(&self.rules_hash), false),
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new(*w, false),
                AccountMeta::new(wallet_miner_pda(w), false),
                AccountMeta::new(auth_pda(w), false),
                AccountMeta::new_readonly(BOARD, false),
                AccountMeta::new_readonly(program_data(&ORE), false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
        );
        self.k(ix)
    }
    pub fn checkpoint(&mut self, id: u64, w: &Pubkey, official: u64) -> Out {
        let round = round_pda(id);
        let auth = auth_pda(w);
        let ix = self.ix(
            tag::CHECKPOINT,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new(auth, false),
                AccountMeta::new_readonly(automation_of(&auth), false),
                AccountMeta::new_readonly(BOARD, false),
                AccountMeta::new(miner_of(&auth), false),
                AccountMeta::new(ore_round(official), false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(ORE, false),
            ],
        );
        self.k(ix)
    }
    pub fn settle_sol(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let auth = auth_pda(w);
        let ix = self.ix(
            tag::SETTLE_MINING_SOL,
            &[],
            vec![
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new(*w, false),
                AccountMeta::new(wallet_miner_pda(w), false),
                AccountMeta::new(auth, false),
                AccountMeta::new(BOARD, false),
                AccountMeta::new(miner_of(&auth), false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(ORE, false),
            ],
        );
        self.k(ix)
    }
    pub fn claim_ore(&mut self, id: u64, w: &Pubkey) -> Out {
        let round = round_pda(id);
        let auth = auth_pda(w);
        let ix = self.ix(
            tag::CLAIM_ORE,
            &[],
            vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(round, false),
                AccountMeta::new(entry_pda(&round, w), false),
                AccountMeta::new_readonly(*w, false),
                AccountMeta::new(wallet_miner_pda(w), false),
                AccountMeta::new(auth, false),
                AccountMeta::new(BOARD, false),
                AccountMeta::new(miner_of(&auth), false),
                AccountMeta::new(MINT, false),
                AccountMeta::new(ata(&auth, &MINT), false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new(TREASURY_ATA, false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(TOKEN, false),
                AccountMeta::new_readonly(ATA_PROGRAM, false),
                AccountMeta::new_readonly(ORE, false),
                AccountMeta::new(ata(w, &MINT), false),
            ],
        );
        self.k(ix)
    }
    pub fn record_outcome(&mut self, id: u64, official: u64) -> Out {
        let ix = self.ix(
            tag::RECORD_ORE_OUTCOME,
            &[],
            vec![
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new_readonly(BOARD, false),
                AccountMeta::new_readonly(ore_round(official), false),
            ],
        );
        self.k(ix)
    }
    pub fn publish_result(&mut self, id: u64) -> Out {
        let ix = self.ix(
            tag::PUBLISH_RESULT,
            &[],
            vec![
                AccountMeta::new(round_pda(id), false),
                AccountMeta::new(arena_pda(), false),
            ],
        );
        self.k(ix)
    }

    // ------------------------------------------------------------ close
    pub fn close_all(&mut self, id: u64, wallets: &[Pubkey]) {
        let round = round_pda(id);
        let kp = self.keeper.pubkey();
        for w in wallets {
            if self.exists(&shot_pda(&round, w)) {
                let ix = self.ix(
                    tag::CLOSE_SHOT,
                    &[],
                    vec![
                        AccountMeta::new(round, false),
                        AccountMeta::new(shot_pda(&round, w), false),
                        AccountMeta::new(kp, false),
                    ],
                );
                self.k(ix).expect("close_shot");
            }
            let ix = self.ix(
                tag::CLOSE_ENTRY,
                &[],
                vec![
                    AccountMeta::new(round, false),
                    AccountMeta::new(entry_pda(&round, w), false),
                    AccountMeta::new(*w, false),
                ],
            );
            self.k(ix).expect("close_entry");
        }
        for kind in [0u8, 1] {
            if self.exists(&evidence_pda(&round, kind)) {
                let ix = self.ix(
                    tag::CLOSE_EVIDENCE,
                    &[kind],
                    vec![
                        AccountMeta::new(round, false),
                        AccountMeta::new(evidence_pda(&round, kind), false),
                        AccountMeta::new(kp, false),
                    ],
                );
                self.k(ix).expect("close_evidence");
            }
        }
        let ix = self.ix(
            tag::CLOSE_VAULT,
            &[],
            vec![
                AccountMeta::new(round, false),
                AccountMeta::new(vault_pda(&round), false),
                AccountMeta::new(kp, false),
            ],
        );
        self.k(ix).expect("close_vault");
        let ix = self.ix(
            tag::CLOSE_ROUND,
            &[],
            vec![AccountMeta::new(round, false), AccountMeta::new(kp, false)],
        );
        self.k(ix).expect("close_round");
        assert!(!self.exists(&round), "round closed");
    }
}

pub fn orbshot_core_tag_names() -> Vec<(u8, &'static str)> {
    use orbshot_core::tag::*;
    vec![
        (INITIALIZE_CONFIG, "initialize_config"),
        (PUBLISH_RULES, "publish_rules"),
        (SET_PAUSE, "set_pause"),
        (PROPOSE_ADMIN, "propose_admin"),
        (ACCEPT_ADMIN, "accept_admin"),
        (SET_ADMISSION_SIGNER, "set_admission_signer"),
        (SET_ORE_PIN, "set_ore_pin"),
        (CREATE_ROUND, "create_round"),
        (JOIN_ROUND, "join_round"),
        (SEAL_LOBBY, "seal_lobby"),
        (CANCEL_TIMEOUT, "cancel_timeout"),
        (REQUEST_PAIR, "request_pair"),
        (CONSUME_PAIR, "consume_pair"),
        (SCHEDULE_ROUND, "schedule_round"),
        (INIT_SHOT, "init_shot"),
        (DELEGATE_SHOT, "delegate_shot"),
        (MARK_READY, "mark_ready"),
        (INIT_PERMISSION, "init_permission"),
        (REPLACE_SELECTION, "replace_selection"),
        (REVOKE_SESSION, "revoke_session"),
        (SEAL_AND_RETURN_SHOT, "seal_and_return_shot"),
        (SUBMIT_SNAPSHOT, "submit_snapshot"),
        (REGISTER_REVEAL, "register_reveal"),
        (SCORE_ENTRY, "score_entry"),
        (FINALIZE_ROUND, "finalize_round"),
        (REQUEST_MAPPING, "request_mapping"),
        (CONSUME_MAPPING, "consume_mapping"),
        (DEPLOY_ORE, "deploy_ore"),
        (RELEASE_UNUSED, "release_unused"),
        (CHECKPOINT, "checkpoint"),
        (SETTLE_MINING_SOL, "settle_mining_sol"),
        (CLAIM_ORE, "claim_ore"),
        (RECORD_ORE_OUTCOME, "record_ore_outcome"),
        (CLAIM_FOR, "claim_for"),
        (PUBLISH_RESULT, "publish_result"),
        (CLOSE_SHOT, "close_shot"),
        (CLOSE_ENTRY, "close_entry"),
        (CLOSE_EVIDENCE, "close_evidence"),
        (CLOSE_VAULT, "close_vault"),
        (CLOSE_ROUND, "close_round"),
    ]
}

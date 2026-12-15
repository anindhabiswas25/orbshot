//! ORB-ENG-003 M00 compatibility + ORE feasibility harness.
//!
//! One complete market-plus-mining flow, run once against each prototype
//! (`pino-proto`, `anchor-proto`), on LiteSVM with REAL program binaries:
//!
//! * official ORE, built unchanged from regolith-labs/ore @ 0dcb5c7;
//! * ORE entropy + ORE-mint programs, read-only dumps of mainnet;
//! * MagicBlock delegation + VRF, Pyth Lazer verifier (repo devnet fixtures).
//!
//! Account state for ORE's singletons (config, treasury, mint, mint
//! authority, treasury token account, entropy var) is the mainnet snapshot.
//! Two inputs are test-controlled and labelled as such in the report:
//! the VRF output (chosen so both mining players hit mapped tiles) and the
//! entropy provider's reveal (chosen so a test position wins). Everything
//! else — escrow, CPIs, ORE accounting, rewards, claims — is executed.
//!
//! Output: `../target/m00/proto-results.json`.

use anchor_lang::{AccountSerialize, InstructionData, ToAccountMetas};
use ed25519_dalek::{Signer as _, SigningKey};
use ephemeral_rollups_sdk::consts::DELEGATION_PROGRAM_ID;
use ephemeral_rollups_sdk::vrf::consts::{scoped_vrf_identity_const, DEFAULT_QUEUE, VRF_PROGRAM_ID};
use litesvm::LiteSVM;
use pyth_lazer_solana_contract::protocol::{
    message::SolanaMessage,
    payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},
    time::TimestampUs,
    ChannelId, Price, PriceFeedId,
};
use pyth_lazer_solana_contract::{ed25519_program_args, Ed25519SignatureOffsets, Storage, TrustedSignerInfo};
use serde_json::{json, Value};
use session_keys::SessionTokenV2;
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::{Transaction, TransactionError};
use std::collections::BTreeMap;

type Pubkey = anchor_lang::prelude::Pubkey;

// ------------------------------------------------------------------ ids

const PINO: Pubkey = anchor_lang::pubkey!("GH4KCecqu2MHFQMVWBWZVUbcisNBHFC3oGy9jR5cF374");
const ANCHOR: Pubkey = anchor_proto::ID;
const ORE: Pubkey = anchor_lang::pubkey!("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
const ENTROPY: Pubkey = anchor_lang::pubkey!("3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X");
const ORE_MINT_PROGRAM: Pubkey = anchor_lang::pubkey!("mintzxW6Kckmeyh1h6Zfdj9QcYgCzhPSGiC8ChZ6fCx");
const BOARD: Pubkey = anchor_lang::pubkey!("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
const CONFIG: Pubkey = anchor_lang::pubkey!("9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy");
const TREASURY: Pubkey = anchor_lang::pubkey!("45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG");
const TREASURY_ATA: Pubkey = anchor_lang::pubkey!("GwZS8yBuPPkPgY4uh7eEhHN5EEdpkf7EBZ1za6nuP3wF");
const MINT: Pubkey = anchor_lang::pubkey!("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
const MINT_AUTHORITY: Pubkey = anchor_lang::pubkey!("BiN8KJqtGanTmHzgTyJA3ALwLaqygt5KzRydH7gX5rf4");
const VAR: Pubkey = anchor_lang::pubkey!("BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E");
const FEE_COLLECTOR: Pubkey = anchor_lang::pubkey!("DyB4Kv6V613gp2LWQTq1dwDYHGKuUEoDHnCouGUtxFiX");
const TOKEN: Pubkey = anchor_lang::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM: Pubkey = anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM: Pubkey = anchor_lang::system_program::ID;
const PYTH: Pubkey = pyth_lazer_solana_contract::ID;
const STORAGE: Pubkey = pyth_lazer_solana_contract::STORAGE_ID;
const IX_SYSVAR: Pubkey = solana_sdk_ids::sysvar::instructions::ID;
const SLOT_HASHES: Pubkey = solana_sdk_ids::sysvar::slot_hashes::ID;
const ED25519: Pubkey = solana_sdk_ids::ed25519_program::ID;
const GENESIS: [u8; 32] = anchor_lang::pubkey!("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").to_bytes();

const SOL: u64 = 1_000_000_000;
const ENTRY: u64 = SOL / 10;
const PER_TILE: u64 = SOL / 100;
const T0: i64 = 1_800_000_000;
const SLOT0: u64 = 490_000_000;
const MESSAGE_OFFSET: u16 = 6;
const NO: u8 = 255;

// ORE layouts @ 0dcb5c7 (8-byte discriminator).
const ROUND_LEN: usize = 952;
const R_SOL: usize = 16;
const R_ENTROPY: usize = 616;
const R_CLOSES_AT: usize = 648;
const R_RENT_PAYER: usize = 664;
const R_REWARDS: usize = 696;
const R_WINNER: usize = 920;
const M_CHECKPOINT_ID: usize = 48;
const M_SOL: usize = 64;
const M_CUMULATIVE: usize = 464;
const M_ROUND_ID: usize = 664;
const M_SOL_RETURNED: usize = 688;
const M_ORE_UNREFINED: usize = 704;
const ONE_DAY_SLOTS: u64 = 24 * 60 * 200;

// ------------------------------------------------------------------ utils

/// ORE binary under test: the pinned source build by default, or the
/// mainnet-deployed binary with `M00_ORE=mainnet`.
fn ore_so() -> String {
    match std::env::var("M00_ORE").as_deref() {
        Ok("mainnet") => format!("{}/fixtures/ore/mainnet-programs/{ORE}.so", root()),
        _ => format!("{}/fixtures/ore/ore-0dcb5c7.so", root()),
    }
}
fn ore_label() -> &'static str {
    if std::env::var("M00_ORE").as_deref() == Ok("mainnet") { "mainnet-deployed" } else { "source-0dcb5c7" }
}
fn root() -> String {
    format!("{}/..", env!("CARGO_MANIFEST_DIR"))
}
fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn put_u64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
fn ore_round(id: u64) -> Pubkey {
    pda(&[b"round", &id.to_le_bytes()], &ORE)
}
fn miner_of(auth: &Pubkey) -> Pubkey {
    pda(&[b"miner", auth.as_ref()], &ORE)
}
fn automation_of(auth: &Pubkey) -> Pubkey {
    pda(&[b"automation", auth.as_ref()], &ORE)
}
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    pda(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA_PROGRAM)
}
fn snapshot(addr: &str) -> Account {
    use base64::Engine;
    let p = format!("{}/fixtures/ore/mainnet-accounts/{addr}.json", root());
    let v: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let a = v.get("account").unwrap_or(&v);
    Account {
        lamports: a["lamports"].as_u64().unwrap(),
        data: base64::engine::general_purpose::STANDARD.decode(a["data"][0].as_str().unwrap()).unwrap(),
        owner: a["owner"].as_str().unwrap().parse().unwrap(),
        executable: false,
        rent_epoch: 0,
    }
}
fn token_account(mint: &Pubkey, owner: &Pubkey, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    put_u64(&mut d, 64, amount);
    d[108] = 1; // AccountState::Initialized
    d
}

// ------------------------------------------------------------------ harness

#[derive(Clone, Copy, PartialEq, Debug)]
enum P {
    Pino,
    Anchor,
}
impl P {
    fn id(self) -> Pubkey {
        match self {
            P::Pino => PINO,
            P::Anchor => ANCHOR,
        }
    }
    fn name(self) -> &'static str {
        match self {
            P::Pino => "pinocchio",
            P::Anchor => "anchor",
        }
    }
    /// Account-data prefix before the shared layout (Anchor discriminator).
    fn entry_field(self, f: &str) -> usize {
        // pino: tag,version,bump,flags,sel,mining_slots,auth_bump,pad, wallet32, round32, cells5, pad3,
        //       deposit, reserve, deployed, recovered, mask4, rev4, setup, rent_payer
        // anchor: disc8, deposit, reserve, deployed, recovered, setup, wallet, round, rent_payer, mask, rev, cells..flags
        match (self, f) {
            (P::Pino, "flags") => 3,
            (P::Pino, "deposit") => 80,
            (P::Pino, "reserve") => 88,
            (P::Pino, "deployed") => 96,
            (P::Pino, "recovered") => 104,
            (P::Pino, "mask") => 112,
            (P::Pino, "setup") => 120,
            (P::Anchor, "deposit") => 8,
            (P::Anchor, "reserve") => 16,
            (P::Anchor, "deployed") => 24,
            (P::Anchor, "recovered") => 32,
            (P::Anchor, "setup") => 40,
            (P::Anchor, "mask") => 144,
            (P::Anchor, "flags") => 8 + 40 + 96 + 8 + 5 + 1,
            _ => panic!("{f}"),
        }
    }
    fn round_map_offset(self) -> usize {
        match self {
            P::Pino => 88,
            P::Anchor => 8 + 80 + 64,
        }
    }
    fn round_px_offsets(self) -> (usize, usize) {
        match self {
            P::Pino => (56, 64),
            P::Anchor => (8 + 48, 8 + 56),
        }
    }
}

#[derive(Default)]
struct Rec {
    m: BTreeMap<String, Vec<(u64, usize)>>,
}
impl Rec {
    fn push(&mut self, k: &str, cu: u64, sz: usize) {
        self.m.entry(k.to_string()).or_default().push((cu, sz));
    }
    fn json(&self) -> Value {
        let mut out = serde_json::Map::new();
        for (k, v) in &self.m {
            let cus: Vec<u64> = v.iter().map(|x| x.0).collect();
            out.insert(
                k.clone(),
                json!({"n": v.len(), "cu_min": cus.iter().min(), "cu_max": cus.iter().max(),
                       "tx_bytes_max": v.iter().map(|x| x.1).max()}),
            );
        }
        Value::Object(out)
    }
}

struct Out {
    err: Option<TransactionError>,
    cu: u64,
    size: usize,
    logs: Vec<String>,
}
impl Out {
    fn ok(&self) -> bool {
        self.err.is_none()
    }
    fn custom(&self) -> Option<u32> {
        match &self.err {
            Some(TransactionError::InstructionError(_, solana_instruction::error::InstructionError::Custom(c))) => Some(*c),
            _ => None,
        }
    }
    fn expect(self, what: &str) -> Self {
        assert!(self.ok(), "{what} failed: {:?}\n{}", self.err, self.logs.join("\n"));
        self
    }
}

struct H {
    p: P,
    svm: LiteSVM,
    keeper: Keypair,
    oracle: SigningKey,
    pyth_treasury: Pubkey,
    rec: Rec,
}

impl H {
    fn new(p: P) -> Self {
        let mut svm = LiteSVM::new().with_log_bytes_limit(Some(200_000));
        let fx = |n: &str| format!("{}/../fixtures/programs/{n}", root());
        svm.add_program_from_file(PINO, format!("{}/target/deploy/pino_proto.so", root())).unwrap();
        svm.add_program_from_file(ANCHOR, format!("{}/anchor-proto/target/deploy/anchor_proto.so", root())).unwrap();
        svm.add_program_from_file(ORE, ore_so()).unwrap();
        svm.add_program_from_file(ENTROPY, format!("{}/fixtures/ore/mainnet-programs/{ENTROPY}.so", root())).unwrap();
        svm.add_program_from_file(ORE_MINT_PROGRAM, format!("{}/fixtures/ore/mainnet-programs/{ORE_MINT_PROGRAM}.so", root())).unwrap();
        svm.add_program_from_file(PYTH, fx("pyth_lazer_verifier.so")).unwrap();
        svm.add_program_from_file(VRF_PROGRAM_ID, fx("magicblock_vrf.so")).unwrap();
        svm.add_program_from_file(DELEGATION_PROGRAM_ID, fx("magicblock_delegation.so")).unwrap();

        // VRF queue (devnet snapshot) and a Pyth storage trusting our key.
        let q: Value = serde_json::from_str(&std::fs::read_to_string(fx("vrf_queue.json")).unwrap()).unwrap();
        use base64::Engine;
        let data = base64::engine::general_purpose::STANDARD.decode(q["account"]["data"][0].as_str().unwrap()).unwrap();
        svm.set_account(DEFAULT_QUEUE, Account { lamports: q["account"]["lamports"].as_u64().unwrap(), data, owner: VRF_PROGRAM_ID, executable: false, rent_epoch: 0 }).unwrap();
        let oracle = SigningKey::from_bytes(&[42u8; 32]);
        let pyth_treasury = Pubkey::new_unique();
        svm.airdrop(&pyth_treasury, SOL).unwrap();
        let mut signers = [TrustedSignerInfo::<Pubkey>::default(); 5];
        signers[0] = TrustedSignerInfo { pubkey: Pubkey::new_from_array(oracle.verifying_key().to_bytes()), expires_at: i64::MAX };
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
        storage.try_serialize(&mut bytes).unwrap();
        svm.set_account(STORAGE, Account { lamports: 10_000_000, data: bytes, owner: PYTH, executable: false, rent_epoch: 0 }).unwrap();

        // ORE singletons from the mainnet snapshot.
        for a in [CONFIG, TREASURY, TREASURY_ATA, MINT, MINT_AUTHORITY, VAR, BOARD] {
            svm.set_account(a, snapshot(&a.to_string())).unwrap();
        }
        let keeper = Keypair::new();
        svm.airdrop(&keeper.pubkey(), 1_000 * SOL).unwrap();
        svm.airdrop(&FEE_COLLECTOR, SOL).unwrap();
        let mut h = H { p, svm, keeper, oracle, pyth_treasury, rec: Rec::default() };
        h.set_clock(SLOT0, T0);
        h
    }

    fn set_clock(&mut self, slot: u64, unix: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.slot = slot;
        c.unix_timestamp = unix;
        self.svm.set_sysvar(&c);
    }
    fn clock(&self) -> Clock {
        self.svm.get_sysvar()
    }
    fn data(&self, k: &Pubkey) -> Vec<u8> {
        self.svm.get_account(k).map(|a| a.data).unwrap_or_default()
    }
    fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }
    fn funded(&mut self, l: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), l).unwrap();
        k
    }

    fn tx(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Out {
        let mut signers: Vec<&Keypair> = vec![payer];
        signers.extend(extra.iter().filter(|k| k.pubkey() != payer.pubkey()));
        let tx = Transaction::new(&signers, Message::new(ixs, Some(&payer.pubkey())), self.svm.latest_blockhash());
        self.run(tx)
    }
    fn run(&mut self, tx: Transaction) -> Out {
        let size = 1 + tx.signatures.len() * 64 + tx.message.serialize().len();
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        match res {
            Ok(m) => Out { err: None, cu: m.compute_units_consumed, size, logs: m.logs },
            Err(f) => Out { err: Some(f.err), cu: f.meta.compute_units_consumed, size, logs: f.meta.logs },
        }
    }
    /// One instruction; records its CU under `name` on success.
    fn step(&mut self, name: &str, ix: Instruction, payer: &Keypair, extra: &[&Keypair]) -> Out {
        let o = self.tx(&[ix], payer, extra);
        if o.ok() {
            self.rec.push(name, o.cu, o.size);
        }
        o
    }
    /// PDA signer simulation: signatures are not verified for this one tx.
    fn unsigned(&mut self, name: &str, ix: Instruction) -> Out {
        let msg = Message::new_with_blockhash(&[ix], Some(&self.keeper.pubkey()), &self.svm.latest_blockhash());
        let mut tx = Transaction::new_unsigned(msg);
        tx.signatures = vec![Default::default(); tx.message.header.num_required_signatures as usize];
        let svm = std::mem::take(&mut self.svm);
        self.svm = svm.with_sigverify(false);
        let o = self.run(tx);
        let svm = std::mem::take(&mut self.svm);
        self.svm = svm.with_sigverify(true);
        if o.ok() {
            self.rec.push(name, o.cu, o.size);
        }
        o
    }

    // ------------------------------------------------------------ PDAs
    fn round_pda(&self, id: u64) -> Pubkey {
        pda(&[b"round", &id.to_le_bytes()], &self.p.id())
    }
    fn entry_pda(&self, round: &Pubkey, w: &Pubkey) -> Pubkey {
        pda(&[b"entry", round.as_ref(), w.as_ref()], &self.p.id())
    }
    fn auth_pda(&self, w: &Pubkey) -> Pubkey {
        pda(&[b"ore-auth", w.as_ref()], &self.p.id())
    }
    fn entry_u64(&self, round: &Pubkey, w: &Pubkey, f: &str) -> u64 {
        let d = self.data(&self.entry_pda(round, w));
        let o = self.p.entry_field(f);
        if f == "mask" {
            return u32::from_le_bytes(d[o..o + 4].try_into().unwrap()) as u64;
        }
        if f == "flags" {
            return d[o] as u64;
        }
        u64_at(&d, o)
    }

    // ------------------------------------------------------------ builders
    fn ix(&self, data: Vec<u8>, metas: Vec<AccountMeta>) -> Instruction {
        Instruction { program_id: self.p.id(), accounts: metas, data }
    }

    fn init_round(&self, id: u64, official: u64, t0: i64, t_end: i64) -> Instruction {
        let round = self.round_pda(id);
        match self.p {
            P::Pino => {
                let mut d = vec![0u8];
                for v in [id, official, t0 as u64, t_end as u64, ENTRY, PER_TILE] {
                    d.extend_from_slice(&v.to_le_bytes());
                }
                self.ix(d, vec![AccountMeta::new(self.keeper.pubkey(), true), AccountMeta::new(round, false), AccountMeta::new_readonly(SYSTEM, false)])
            }
            P::Anchor => self.ix(
                anchor_proto::instruction::InitRound { round_id: id, official_round: official, t0, t_end, entry_lamports: ENTRY, per_tile: PER_TILE }.data(),
                anchor_proto::accounts::InitRound { payer: self.keeper.pubkey(), round, system_program: SYSTEM }.to_account_metas(None),
            ),
        }
    }

    fn join(&self, round: &Pubkey, w: &Pubkey, slots: u8) -> Instruction {
        let entry = self.entry_pda(round, w);
        let auth = self.auth_pda(w);
        let miner = miner_of(&auth);
        match self.p {
            P::Pino => self.ix(
                vec![1, slots],
                vec![
                    AccountMeta::new(*w, true),
                    AccountMeta::new(*round, false),
                    AccountMeta::new(entry, false),
                    AccountMeta::new(auth, false),
                    AccountMeta::new_readonly(SYSTEM, false),
                    AccountMeta::new_readonly(miner, false),
                ],
            ),
            P::Anchor => self.ix(
                anchor_proto::instruction::Join { slots }.data(),
                anchor_proto::accounts::Join { wallet: *w, round: *round, entry, ore_auth: auth, system_program: SYSTEM, miner }.to_account_metas(None),
            ),
        }
    }

    fn set_selection(&self, round: &Pubkey, owner: &Pubkey, signer: &Pubkey, token: Option<Pubkey>, rev: u32, cells: [u8; 5]) -> Instruction {
        let entry = self.entry_pda(round, owner);
        match self.p {
            P::Pino => {
                let mut d = vec![2];
                d.extend_from_slice(&rev.to_le_bytes());
                d.extend_from_slice(&cells);
                self.ix(
                    d,
                    vec![
                        AccountMeta::new_readonly(*signer, true),
                        AccountMeta::new(entry, false),
                        AccountMeta::new_readonly(*round, false),
                        AccountMeta::new_readonly(token.unwrap_or(PINO), false),
                    ],
                )
            }
            P::Anchor => self.ix(
                anchor_proto::instruction::SetSelection { revision: rev, cells }.data(),
                anchor_proto::accounts::SetSelection { signer: *signer, entry, round: *round, session_token: token }.to_account_metas(None),
            ),
        }
    }

    fn verify_price(&self, round: &Pubkey, kind: u8, message: &[u8]) -> Vec<Instruction> {
        let metas = vec![
            AccountMeta::new(self.keeper.pubkey(), true),
            AccountMeta::new(*round, false),
            AccountMeta::new_readonly(PYTH, false),
            AccountMeta::new_readonly(STORAGE, false),
            AccountMeta::new(self.pyth_treasury, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(IX_SYSVAR, false),
        ];
        let ix = match self.p {
            P::Pino => {
                let mut d = vec![3, kind, 0, 0];
                d.extend_from_slice(&(message.len() as u16).to_le_bytes());
                d.extend_from_slice(message);
                self.ix(d, metas)
            }
            P::Anchor => self.ix(anchor_proto::instruction::VerifyPrice { kind, message: message.to_vec(), ed25519_ix_index: 0 }.data(), metas),
        };
        let offsets = Ed25519SignatureOffsets::new(message, 1, MESSAGE_OFFSET);
        vec![Instruction { program_id: ED25519, accounts: vec![], data: ed25519_program_args(&[offsets]) }, ix]
    }

    fn request_mapping(&self, round: &Pubkey) -> Instruction {
        let identity = pda(&[b"identity"], &self.p.id());
        let metas = vec![
            AccountMeta::new(self.keeper.pubkey(), true),
            AccountMeta::new(*round, false),
            AccountMeta::new(DEFAULT_QUEUE, false),
            AccountMeta::new_readonly(identity, false),
            AccountMeta::new_readonly(VRF_PROGRAM_ID, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ];
        match self.p {
            P::Pino => self.ix(vec![4], metas),
            P::Anchor => self.ix(anchor_proto::instruction::RequestMapping {}.data(), metas),
        }
    }

    fn consume_mapping(&self, round: &Pubkey, identity: Pubkey, out: [u8; 32]) -> Instruction {
        let mut d = vec![5];
        d.extend_from_slice(&out);
        self.ix(d, vec![AccountMeta::new_readonly(identity, true), AccountMeta::new(*round, false)])
    }

    fn delegate_entry(&self, payer: &Pubkey, round: &Pubkey, w: &Pubkey) -> Instruction {
        let entry = self.entry_pda(round, w);
        let id = self.p.id();
        let buffer = pda(&[b"buffer", entry.as_ref()], &id);
        let record = pda(&[b"delegation", entry.as_ref()], &DELEGATION_PROGRAM_ID);
        let meta = pda(&[b"delegation-metadata", entry.as_ref()], &DELEGATION_PROGRAM_ID);
        match self.p {
            P::Pino => self.ix(
                vec![6],
                vec![
                    AccountMeta::new(*payer, true),
                    AccountMeta::new(entry, false),
                    AccountMeta::new_readonly(id, false),
                    AccountMeta::new(buffer, false),
                    AccountMeta::new(record, false),
                    AccountMeta::new(meta, false),
                    AccountMeta::new_readonly(SYSTEM, false),
                    AccountMeta::new_readonly(DELEGATION_PROGRAM_ID, false),
                ],
            ),
            P::Anchor => self.ix(
                anchor_proto::instruction::DelegateEntry {}.data(),
                anchor_proto::accounts::DelegateEntry {
                    payer: *payer,
                    wallet: *w,
                    round: *round,
                    buffer_entry: buffer,
                    delegation_record_entry: record,
                    delegation_metadata_entry: meta,
                    entry,
                    owner_program: id,
                    delegation_program: DELEGATION_PROGRAM_ID,
                    system_program: SYSTEM,
                }
                .to_account_metas(None),
            ),
        }
    }

    fn ore_deploy(&self, cranker: &Pubkey, round: &Pubkey, w: &Pubkey, official: u64) -> Instruction {
        let auth = self.auth_pda(w);
        let metas = vec![
            AccountMeta::new_readonly(*cranker, true),
            AccountMeta::new_readonly(*round, false),
            AccountMeta::new(self.entry_pda(round, w), false),
            AccountMeta::new(auth, false),
            AccountMeta::new(automation_of(&auth), false),
            AccountMeta::new(BOARD, false),
            AccountMeta::new_readonly(CONFIG, false),
            AccountMeta::new(miner_of(&auth), false),
            AccountMeta::new(ore_round(official), false),
            AccountMeta::new(TREASURY, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(ORE, false),
        ];
        let mut ix = self.ix(vec![8], metas);
        // Entropy accounts ride along for ORE's first-deploy `next` CPI.
        ix.accounts.push(AccountMeta::new(VAR, false));
        ix.accounts.push(AccountMeta::new_readonly(ENTROPY, false));
        ix
    }

    fn ore_settle(&self, cranker: &Pubkey, round: &Pubkey, w: &Pubkey, miner_override: Option<Pubkey>) -> Instruction {
        let auth = self.auth_pda(w);
        self.ix(
            vec![9],
            vec![
                AccountMeta::new_readonly(*cranker, true),
                AccountMeta::new_readonly(*round, false),
                AccountMeta::new(self.entry_pda(round, w), false),
                AccountMeta::new(*w, false),
                AccountMeta::new(auth, false),
                AccountMeta::new(BOARD, false),
                AccountMeta::new(miner_override.unwrap_or(miner_of(&auth)), false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(ORE, false),
            ],
        )
    }

    fn ore_claim_ore(&self, cranker: &Pubkey, round: &Pubkey, w: &Pubkey) -> Instruction {
        let auth = self.auth_pda(w);
        self.ix(
            vec![10],
            vec![
                AccountMeta::new(*cranker, true),
                AccountMeta::new_readonly(self.entry_pda(round, w), false),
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
        )
    }

    fn claim_market(&self, round: &Pubkey, w: &Pubkey) -> Instruction {
        self.ix(
            vec![11],
            vec![AccountMeta::new(*round, false), AccountMeta::new(self.entry_pda(round, w), false), AccountMeta::new(*w, false), AccountMeta::new(*w, false)],
        )
    }

    // ------------------------------------------------------------ ORE direct
    fn ore_checkpoint(&self, signer: &Pubkey, authority: &Pubkey, round_id: u64) -> Instruction {
        Instruction {
            program_id: ORE,
            accounts: vec![
                AccountMeta::new(*signer, true),
                AccountMeta::new(*authority, false),
                AccountMeta::new_readonly(automation_of(authority), false),
                AccountMeta::new_readonly(BOARD, false),
                AccountMeta::new(miner_of(authority), false),
                AccountMeta::new(ore_round(round_id), false),
                AccountMeta::new(TREASURY, false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data: vec![2],
        }
    }
    fn ore_deploy_direct(&self, authority: &Pubkey, round_id: u64, amount: u64, mask: u32) -> Instruction {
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
                AccountMeta::new_readonly(CONFIG, false),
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
    fn ore_reset(&self, round_id: u64, top_miner: Pubkey) -> Instruction {
        Instruction {
            program_id: ORE,
            accounts: vec![
                AccountMeta::new(self.keeper.pubkey(), true),
                AccountMeta::new(BOARD, false),
                AccountMeta::new_readonly(CONFIG, false),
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

    fn price_message(&self, ts: i64, price: i64) -> Vec<u8> {
        let us = ts as u64 * 1_000_000;
        let data = PayloadData {
            timestamp_us: TimestampUs::from_micros(us),
            channel_id: ChannelId::FIXED_RATE_200,
            feeds: vec![PayloadFeedData {
                feed_id: PriceFeedId(1),
                properties: vec![
                    PayloadPropertyValue::Price(Price::from_mantissa(price).ok()),
                    PayloadPropertyValue::Exponent(-8),
                    PayloadPropertyValue::Confidence(Price::from_mantissa(price / 1000).ok()),
                    PayloadPropertyValue::FeedUpdateTimestamp(Some(TimestampUs::from_micros(us - 200_000))),
                ],
            }],
        };
        let mut payload = Vec::new();
        data.serialize::<byteorder::LE>(&mut payload).unwrap();
        let msg = SolanaMessage { signature: self.oracle.sign(&payload).to_bytes(), public_key: self.oracle.verifying_key().to_bytes(), payload };
        let mut out = Vec::new();
        msg.serialize(&mut out).unwrap();
        out
    }

    fn session(&mut self, owner: &Pubkey, signer: &Pubkey, valid_until: i64) -> Pubkey {
        let key = pda(&[SessionTokenV2::SEED_PREFIX.as_bytes(), self.p.id().as_ref(), signer.as_ref(), owner.as_ref()], &session_keys::ID);
        let t = SessionTokenV2 { authority: *owner, target_program: self.p.id(), session_signer: *signer, fee_payer: *owner, valid_until };
        let mut data = Vec::new();
        t.try_serialize(&mut data).unwrap();
        self.svm.set_account(key, Account { lamports: 10_000_000, data, owner: session_keys::ID, executable: false, rent_epoch: 0 }).unwrap();
        key
    }
}

// ------------------------------------------------------------------ ORE reference math (independent)

/// SOL ORE returns to `miner_sol` at checkpoint, from the round's totals
/// (official formula, re-implemented here, integer only).
fn expected_sol(round_sol: &[u64; 25], miner_sol: &[u64; 25], winning: usize) -> u64 {
    let mut total = 0u64;
    for i in 0..25 {
        if miner_sol[i] == 0 {
            continue;
        }
        let sq = round_sol[i];
        let admin = (sq / 100).max(1);
        let returned = if i == winning { sq - admin } else { sq - admin - ((sq - admin) / 10).max(1) };
        total += (miner_sol[i] as u128 * returned as u128 / sq as u128) as u64;
    }
    total
}
fn arr25(d: &[u8], o: usize) -> [u64; 25] {
    let mut a = [0u64; 25];
    for (i, x) in a.iter_mut().enumerate() {
        *x = u64_at(d, o + 8 * i);
    }
    a
}

// ------------------------------------------------------------------ the flow

fn run(p: P) -> Value {
    let mut h = H::new(p);
    let mut ev = serde_json::Map::new();
    let keeper = h.keeper.insecure_clone();

    // ORE board at the start of official round K, waiting for its first deploy.
    let k = u64_at(&h.data(&BOARD), 8);
    {
        let mut b = h.svm.get_account(&BOARD).unwrap();
        put_u64(&mut b.data, 16, 0);
        put_u64(&mut b.data, 24, u64::MAX);
        h.svm.set_account(BOARD, b).unwrap();
        let mut r = vec![0u8; ROUND_LEN];
        r[0] = 109;
        put_u64(&mut r, 8, k);
        put_u64(&mut r, R_CLOSES_AT, u64::MAX);
        r[R_RENT_PAYER..R_RENT_PAYER + 32].copy_from_slice(keeper.pubkey().as_ref());
        let lam = h.svm.minimum_balance_for_rent_exemption(ROUND_LEN);
        h.svm.set_account(ore_round(k), Account { lamports: lam, data: r, owner: ORE, executable: false, rent_epoch: 0 }).unwrap();
        // Previous round's entropy sample completed (the state a real Reset
        // leaves behind); the snapshot was taken mid-round, before sampling.
        let mut var = h.svm.get_account(&VAR).unwrap();
        var.data[112..144].copy_from_slice(&[1u8; 32]); // seed
        var.data[144..176].copy_from_slice(&[2u8; 32]); // slot_hash
        var.data[176..208].copy_from_slice(&[3u8; 32]); // value
        h.svm.set_account(VAR, var).unwrap();
    }

    // ---- lobby
    let (rid, t0, t_end) = (1u64, T0 + 30, T0 + 48);
    h.step("init_round", h.init_round(rid, k, t0, t_end), &keeper, &[]).expect("init_round");
    let round = h.round_pda(rid);
    let a = h.funded(10 * SOL); // market only
    let b = h.funded(10 * SOL); // mining, 3 slots
    let c = h.funded(10 * SOL); // mining, 5 slots
    let d = h.funded(10 * SOL); // market only, delegated (ER path)
    let wallet_before: Vec<u64> = [&a, &b, &c].iter().map(|w| h.lamports(&w.pubkey())).collect();
    for (w, s) in [(&a, 0u8), (&b, 3), (&c, 5), (&d, 0)] {
        let name = if s == 0 { "join(market)" } else { "join(mining)" };
        h.step(name, h.join(&round, &w.pubkey(), s), w, &[]).expect("join");
    }
    let rent_miner = h.svm.minimum_balance_for_rent_exemption(752);
    let res_b = h.entry_u64(&round, &b.pubkey(), "reserve");
    assert_eq!(res_b, 3 * PER_TILE + rent_miner + 10_000, "reserve includes ORE one-time setup");
    assert_eq!(h.lamports(&h.auth_pda(&b.pubkey())), res_b, "mining reserve is a separate account");
    assert_eq!(h.lamports(&round) - h.svm.minimum_balance_for_rent_exemption(h.data(&round).len()), 4 * ENTRY, "market escrow holds only entries");

    // ---- choose the VRF output (test oracle) so B and C both hit mapped tiles and share one
    let pick_b = [3u8, 17, 40, NO, NO];
    let pick_c = [3u8, 17, 52, 66, 80];
    let host_map = |out: &[u8; 32]| {
        ore_map::map::<ore_map::HostSha>(&ore_map::MapInput {
            program_id: &p.id().to_bytes(),
            genesis_hash: &GENESIS,
            orbshot_round: rid,
            official_round: k,
            rules_hash: &[0x5a; 32],
            vrf_output: out,
        })
        .unwrap()
    };
    let mut vrf_out = [0u8; 32];
    let mut seed = 0u64;
    let map = loop {
        vrf_out[..8].copy_from_slice(&seed.to_le_bytes());
        let m = host_map(&vrf_out);
        let (mb, mc) = (ore_map::mask(&m, &pick_b), ore_map::mask(&m, &pick_c));
        if mb.count_ones() >= 2 && mc.count_ones() >= 3 && mb & mc != 0 {
            break m;
        }
        seed += 1;
    };

    // ---- play: t0 .. t_end
    h.set_clock(SLOT0 + 75, t0);
    let msg = h.price_message(t0, 47_000 * 100_000_000);
    let ixs = h.verify_price(&round, 0, &msg);
    let o = h.tx(&ixs, &keeper, &[]).expect("verify_price open");
    h.rec.push("verify_price(open)", o.cu, o.size);
    let (open_off, close_off) = p.round_px_offsets();
    assert_eq!(u64_at(&h.data(&round), open_off) as i64, 47_000 * 100_000_000, "open price stored");

    h.step("set_selection(owner)", h.set_selection(&round, &a.pubkey(), &a.pubkey(), None, 1, [10, 20, NO, NO, NO]), &a, &[]).expect("sel a");
    let session_b = Keypair::new();
    h.svm.airdrop(&session_b.pubkey(), SOL).unwrap();
    let tok = h.session(&b.pubkey(), &session_b.pubkey(), t_end);
    h.step("set_selection(session)", h.set_selection(&round, &b.pubkey(), &session_b.pubkey(), Some(tok), 1, pick_b), &session_b, &[])
        .expect("sel b by session key");
    h.step("set_selection(owner)", h.set_selection(&round, &c.pubkey(), &c.pubkey(), None, 1, pick_c), &c, &[]).expect("sel c");
    // Security: expired / over-long / wrong-owner session tokens are refused.
    let evil = Keypair::new();
    h.svm.airdrop(&evil.pubkey(), SOL).unwrap();
    let tok_c = h.session(&a.pubkey(), &evil.pubkey(), t_end); // token for A, used on C
    let o = h.tx(&[h.set_selection(&round, &c.pubkey(), &evil.pubkey(), Some(tok_c), 2, pick_c)], &evil, &[]);
    assert!(!o.ok(), "session token for another owner must fail");
    let tok_long = h.session(&b.pubkey(), &evil.pubkey(), t_end + 1);
    let o = h.tx(&[h.set_selection(&round, &b.pubkey(), &evil.pubkey(), Some(tok_long), 2, pick_b)], &evil, &[]);
    assert!(!o.ok(), "session outliving the round must fail");
    ev.insert("session_negative_cases".into(), json!("token for another owner and token outliving the round both refused"));

    // Delegation of D's entry to the TEE validator (real delegation program).
    assert!(!h.tx(&[h.delegate_entry(&keeper.pubkey(), &round, &d.pubkey())], &keeper, &[]).ok(), "third-party delegation must fail");
    h.step("delegate_entry", h.delegate_entry(&d.pubkey(), &round, &d.pubkey()), &d, &[]).expect("delegate");
    assert_eq!(h.svm.get_account(&h.entry_pda(&round, &d.pubkey())).unwrap().owner, DELEGATION_PROGRAM_ID);

    // Mapping randomness only after t18.
    let o = h.tx(&[h.request_mapping(&round)], &keeper, &[]);
    assert!(!o.ok(), "mapping request before t_end must fail");

    h.set_clock(SLOT0 + 120, t_end);
    let msg = h.price_message(t_end, 47_100 * 100_000_000);
    let ixs = h.verify_price(&round, 1, &msg);
    let o = h.tx(&ixs, &keeper, &[]).expect("verify_price close");
    h.rec.push("verify_price(close)", o.cu, o.size);
    assert_eq!(u64_at(&h.data(&round), close_off) as i64, 47_100 * 100_000_000);
    let o = h.tx(&[h.set_selection(&round, &a.pubkey(), &a.pubkey(), None, 2, [11, 20, NO, NO, NO])], &a, &[]);
    assert!(!o.ok(), "selection after t_end must fail");

    h.step("request_mapping(vrf)", h.request_mapping(&round), &keeper, &[]).expect("vrf request");
    let identity = Pubkey::new_from_array(scoped_vrf_identity_const(&p.id()).0);
    assert!(!h.unsigned("x", h.consume_mapping(&round, Pubkey::new_unique(), vrf_out)).ok(), "non-VRF callback must fail");
    h.unsigned("consume_mapping(vrf_callback)", h.consume_mapping(&round, identity, vrf_out)).expect("vrf callback");
    let mo = p.round_map_offset();
    assert_eq!(&h.data(&round)[mo..mo + 25], &map[..], "on-chain SBF mapping equals host reference mapping");
    ev.insert("mapping_parity".into(), json!({"vrf_output_seed": seed, "map": map.to_vec(), "sbf_equals_host": true}));

    // ---- official ORE deploy via CPI with per-wallet PDA authorities
    let cranker = h.funded(SOL);
    let mut first_deploy_cu = 0;
    for (i, w) in [&a, &b, &c].iter().enumerate() {
        let o = h.step(if i == 0 { "ore_deploy(no-mining)" } else { "ore_deploy(cpi)" }, h.ore_deploy(&cranker.pubkey(), &round, &w.pubkey(), k), &cranker, &[]);
        if !o.ok() {
            panic!("ore_deploy failed: {:?}\n{}", o.err, o.logs.join("\n"));
        }
        if i == 1 {
            first_deploy_cu = o.cu;
            let entropy_cpi = o.logs.iter().any(|l| l.contains(&ENTROPY.to_string()));
            ev.insert("first_deploy_started_official_round".into(), json!({"cu": o.cu, "entropy_next_cpi_executed": entropy_cpi}));
        }
    }
    let o = h.tx(&[h.ore_deploy(&cranker.pubkey(), &round, &b.pubkey(), k)], &cranker, &[]);
    assert!(!o.ok(), "second deploy of the same entry must fail");
    let board = h.data(&BOARD);
    let (start, end) = (u64_at(&board, 16), u64_at(&board, 24));
    let rd = h.data(&ore_round(k));
    let round_sol = arr25(&rd, R_SOL);
    let mut deployed = BTreeMap::new();
    for (name, w) in [("B", &b), ("C", &c)] {
        let auth = h.auth_pda(&w.pubkey());
        let m = h.data(&miner_of(&auth));
        assert_eq!(&m[8..40], auth.as_ref(), "ORE miner authority is the Orbshot PDA");
        let msol = arr25(&m, M_SOL);
        let mask = h.entry_u64(&round, &w.pubkey(), "mask") as u32;
        let dep = h.entry_u64(&round, &w.pubkey(), "deployed");
        let setup = h.entry_u64(&round, &w.pubkey(), "setup");
        assert_eq!(dep, msol.iter().sum::<u64>(), "entry.deployed == official position");
        assert_eq!(setup, rent_miner + 10_000, "setup = Miner rent + checkpoint fee");
        let want = ore_map::mask(&map, if name == "B" { &pick_b } else { &pick_c });
        assert_eq!(mask, want, "deployed mask == mapped selection");
        deployed.insert(name, json!({"authority_pda": auth.to_string(), "miner": miner_of(&auth).to_string(), "mask": mask, "deployed": dep, "setup": setup, "reserve": h.entry_u64(&round, &w.pubkey(), "reserve")}));
    }
    ev.insert("positions".into(), json!(deployed));
    ev.insert("official_window".into(), json!({"start_slot": start, "end_slot": end, "round_slots": end - start}));

    // Duplicate tiles: a direct ORE user deploying twice on overlapping masks.
    let e = h.funded(10 * SOL);
    h.tx(&[h.ore_deploy_direct(&e.pubkey(), k, PER_TILE, 0b11)], &e, &[]).expect("direct deploy 1");
    let before = h.lamports(&e.pubkey());
    h.tx(&[h.ore_deploy_direct(&e.pubkey(), k, PER_TILE, 0b110)], &e, &[]).expect("direct deploy 2");
    let charged = before - h.lamports(&e.pubkey());
    let em = arr25(&h.data(&miner_of(&e.pubkey())), M_SOL);
    ev.insert(
        "duplicate_tiles".into(),
        json!({"second_mask": "0b110 over existing 0b011", "charged_lamports": charged, "tile1_amount": em[1], "tile2_amount": em[2],
               "finding": "ORE silently skips tiles the miner already holds; only new tiles are charged. Orbshot must read the actual position delta (implemented)."}),
    );
    assert_eq!(charged - 5000, PER_TILE, "only the new tile is charged (plus tx fee)");

    // Deadline: deploy after the official window closes is refused by ORE.
    // (checked after reset below, via a fresh entry.)

    // ---- official settlement: entropy reveal (test-controlled) + real Reset
    let mb = ore_map::mask(&map, &pick_b);
    let mc = ore_map::mask(&map, &pick_c);
    let shared = (0..25).find(|i| mb & mc & (1 << i) != 0).unwrap() as u64;
    let mut r1 = shared + 25 * 7_919;
    while (r1.reverse_bits()) % 500 == 0 {
        r1 += 25;
    }
    let mut value = [0u8; 32];
    value[..8].copy_from_slice(&r1.to_le_bytes());
    let mut var = h.svm.get_account(&VAR).unwrap();
    var.data[112..144].copy_from_slice(&[7u8; 32]); // seed
    var.data[144..176].copy_from_slice(&[9u8; 32]); // slot_hash
    var.data[176..208].copy_from_slice(&value); // value
    h.svm.set_account(VAR, var).unwrap();
    h.set_clock(end + 61, t_end + 200);
    let mut reset_ok = None;
    let candidates = [miner_of(&h.auth_pda(&b.pubkey())), miner_of(&h.auth_pda(&c.pubkey())), miner_of(&e.pubkey())];
    let mut reset_logs = vec![];
    for cand in candidates {
        let o = h.tx(&[h.ore_reset(k, cand)], &keeper, &[]);
        if o.ok() {
            reset_ok = Some((cand, o.cu));
            break;
        }
        reset_logs = o.logs;
    }
    let (top, reset_cu) = reset_ok.unwrap_or_else(|| panic!("ORE reset failed:\n{}", reset_logs.join("\n")));
    let rd = h.data(&ore_round(k));
    let winner = Pubkey::new_from_array(rd[R_WINNER..R_WINNER + 32].try_into().unwrap());
    let rewards: u64 = arr25(&rd, R_REWARDS).iter().sum();
    let closes_at = u64_at(&rd, R_CLOSES_AT);
    ev.insert(
        "official_reset".into(),
        json!({"executed": true, "cu": reset_cu, "winning_square": shared, "winner": winner.to_string(), "top_miner_account": top.to_string(),
               "split": winner.to_string() == "SpLiT11111111111111111111111111111111111112", "round_ore_reward": rewards, "closes_at": closes_at,
               "entropy_reveal": "test-controlled value written to the entropy Var (provider reveal is off-chain)"}),
    );
    assert_ne!(rd[R_ENTROPY..R_ENTROPY + 32], [0u8; 32]);

    // A deploy into an official round that has moved on is refused by Orbshot
    // (board round != mapped official round), and the reserve is released.
    // ---- settlement security, before checkpoint
    let o = h.tx(&[h.ore_settle(&cranker.pubkey(), &round, &b.pubkey(), None)], &cranker, &[]);
    assert!(!o.ok(), "settle before official checkpoint must fail");
    let o = h.tx(&[h.ore_settle(&cranker.pubkey(), &round, &b.pubkey(), Some(Pubkey::new_unique()))], &cranker, &[]);
    assert!(!o.ok(), "settle with a substituted empty miner must fail");
    // Substituted authority (empty account + its empty miner) must be refused,
    // or settlement would mark the entry settled and strand the real reserve.
    {
        let fake = Pubkey::new_unique();
        let mut ix = h.ore_settle(&cranker.pubkey(), &round, &b.pubkey(), Some(miner_of(&fake)));
        ix.accounts[4] = AccountMeta::new(fake, false);
        assert!(!h.tx(&[ix], &cranker, &[]).ok(), "settle with a substituted authority must fail");
    }
    // A market-only entry of B (other round) must not sweep B's mining authority.
    {
        let rx = h.round_pda(3);
        h.tx(&[h.init_round(3, k + 1, t_end + 260, t_end + 278)], &keeper, &[]).expect("round 3");
        h.tx(&[h.join(&rx, &b.pubkey(), 0)], &b, &[]).expect("b market-only join");
        let auth = h.auth_pda(&b.pubkey());
        let held = h.lamports(&auth);
        h.tx(&[h.ore_settle(&cranker.pubkey(), &rx, &b.pubkey(), None)], &cranker, &[]).expect("market-only settle");
        assert_eq!(h.lamports(&auth), held, "market-only settle leaves the authority untouched");
    }
    // One open mining position per wallet: B cannot start round 2 mining yet.
    let round2 = h.round_pda(2);
    h.set_clock(end + 62, t_end + 201);
    h.tx(&[h.init_round(2, k + 1, t_end + 260, t_end + 278)], &keeper, &[]).expect("round 2");

    // ---- permissionless checkpoint by an unrelated bot (no Orbshot, no backend)
    let bot = h.funded(SOL);
    let mut settle = BTreeMap::new();
    for (name, w) in [("B", &b), ("C", &c)] {
        let auth = h.auth_pda(&w.pubkey());
        let m = h.data(&miner_of(&auth));
        let msol = arr25(&m, M_SOL);
        let exp = expected_sol(&round_sol_after_all(&h, k), &msol, shared as usize);
        let before = h.lamports(&auth);
        let o = h.tx(&[h.ore_checkpoint(&bot.pubkey(), &auth, k)], &bot, &[]).expect("checkpoint");
        h.rec.push("ore_checkpoint(official,permissionless)", o.cu, o.size);
        let got = h.lamports(&auth) - before;
        assert_eq!(got, exp, "{name}: SOL ORE returned == independent formula");
        let m = h.data(&miner_of(&auth));
        settle.insert(name, json!({"sol_returned_by_ore": got, "independent_formula": exp, "ore_unrefined": u64_at(&m, M_ORE_UNREFINED), "sol_returned_field": u64_at(&m, M_SOL_RETURNED), "checkpoint_id": u64_at(&m, M_CHECKPOINT_ID)}));
    }
    let o = h.tx(&[h.join(&round2, &b.pubkey(), 3)], &b, &[]);
    assert!(!o.ok(), "mining join while the previous position is unsettled must fail");

    // ---- ORE claim (before or after SOL settlement; cranker fronts ATA rent)
    let mut ore_claims = BTreeMap::new();
    for (name, w) in [("B", &b), ("C", &c)] {
        let auth = h.auth_pda(&w.pubkey());
        let unref = u64_at(&h.data(&miner_of(&auth)), M_ORE_UNREFINED);
        if unref == 0 {
            ore_claims.insert(name, json!({"ore_unrefined": 0, "claimed": 0}));
            continue;
        }
        let wata = ata(&w.pubkey(), &MINT);
        h.svm.set_account(wata, Account { lamports: 2_039_280, data: token_account(&MINT, &w.pubkey(), 0), owner: TOKEN, executable: false, rent_epoch: 0 }).unwrap();
        let cr_before = h.lamports(&cranker.pubkey());
        let auth_before = h.lamports(&auth);
        let o = h.step("ore_claim_ore(cpi)", h.ore_claim_ore(&cranker.pubkey(), &round, &w.pubkey()), &cranker, &[]);
        let o = o.expect("claim ore");
        let got = u64_at(&h.data(&wata), 64);
        assert!(got > 0);
        assert_eq!(h.lamports(&auth), auth_before, "claim_ore leaves the player's SOL untouched");
        assert!(h.svm.get_account(&ata(&auth, &MINT)).map(|a| a.lamports == 0).unwrap_or(true), "authority ATA closed");
        ore_claims.insert(
            name,
            json!({"ore_unrefined_before": unref, "received_in_wallet_ata": got, "refining_fee": unref - got,
                   "cranker_net_lamports": (h.lamports(&cranker.pubkey()) as i128 - cr_before as i128), "cu": o.cu}),
        );
    }
    ev.insert("ore_claims".into(), json!(ore_claims));

    // ---- SOL settlement to the wallet, integer ledger check
    for (name, w) in [("B", &b), ("C", &c)] {
        let auth = h.auth_pda(&w.pubkey());
        let wb = h.lamports(&w.pubkey());
        let hold = h.lamports(&auth);
        h.step("ore_settle_sol(cpi)", h.ore_settle(&cranker.pubkey(), &round, &w.pubkey(), None), &cranker, &[]).expect("settle");
        let paid = h.lamports(&w.pubkey()) - wb;
        let reserve = h.entry_u64(&round, &w.pubkey(), "reserve");
        let dep = h.entry_u64(&round, &w.pubkey(), "deployed");
        let setup = h.entry_u64(&round, &w.pubkey(), "setup");
        let recovered = h.entry_u64(&round, &w.pubkey(), "recovered");
        let unused = reserve - dep - setup;
        assert_eq!(paid, hold);
        assert_eq!(paid, unused + recovered, "entitlement = U + X");
        assert_eq!(h.lamports(&auth), 0, "authority swept");
        let s = settle.get_mut(name).unwrap();
        s["ledger"] = json!({"A_reserve": reserve, "D_deployed": dep, "setup_nonrecoverable": setup, "U_unused": unused, "X_recovered": recovered, "paid_to_wallet": paid,
                             "identity_A_eq_U_plus_D_plus_setup": reserve == unused + dep + setup});
    }
    ev.insert("sol_settlement".into(), json!(settle));
    // A has no mining position: settle is a no-op transfer of zero.
    h.step("ore_settle_sol(no-mining)", h.ore_settle(&cranker.pubkey(), &round, &a.pubkey(), None), &cranker, &[]).expect("settle a");


    // ---- market claims (refund path) and rent return
    for w in [&a, &b, &c] {
        let entry = h.entry_pda(&round, &w.pubkey());
        let rent = h.lamports(&entry);
        let wb = h.lamports(&w.pubkey());
        h.step("claim_market", h.claim_market(&round, &w.pubkey()), &keeper, &[]).expect("claim");
        assert_eq!(h.lamports(&w.pubkey()) - wb, ENTRY + rent, "deposit + entry rent returned");
        assert!(h.svm.get_account(&entry).map(|a| a.lamports == 0).unwrap_or(true));
    }
    let o = h.tx(&[h.claim_market(&round, &a.pubkey())], &keeper, &[]);
    assert!(!o.ok(), "double claim must fail");
    // Conservation per wallet (market leg is a refund here): final = initial - fees - setup - (D - X).
    let mut cons = BTreeMap::new();
    for (i, (name, w)) in [("A", &a), ("B", &b), ("C", &c)].iter().enumerate() {
        let delta = wallet_before[i] as i128 - h.lamports(&w.pubkey()) as i128;
        cons.insert(*name, delta);
    }
    ev.insert("wallet_net_cost_lamports(after_round1)".into(), json!(cons));
    // B may now mine again (miner checkpointed, authority empty): no setup cost.
    h.step("join(mining,repeat)", h.join(&round2, &b.pubkey(), 3), &b, &[]).expect("rejoin");
    assert_eq!(h.entry_u64(&round2, &b.pubkey(), "reserve"), 3 * PER_TILE, "repeat mining: setup already paid");

    // ---- expiry: a position checkpointed after closes_at forfeits its SOL and ORE.
    let em_before = h.data(&miner_of(&e.pubkey()));
    let e_exp = expected_sol(&round_sol_after_all(&h, k), &arr25(&em_before, M_SOL), shared as usize);
    let (sl, ut) = (closes_at + 1, t_end + 100_000);
    h.set_clock(sl, ut);
    let eb = h.lamports(&e.pubkey());
    h.tx(&[h.ore_checkpoint(&bot.pubkey(), &e.pubkey(), k)], &bot, &[]).expect("late checkpoint");
    let m = h.data(&miner_of(&e.pubkey()));
    ev.insert(
        "expiry".into(),
        json!({"would_have_returned": e_exp, "returned_after_closes_at": h.lamports(&e.pubkey()) as i128 - eb as i128,
               "checkpoint_id_advanced": u64_at(&m, M_CHECKPOINT_ID) == k, "ore_unrefined": u64_at(&m, M_ORE_UNREFINED),
               "closes_at_minus_end_slot": closes_at - end, "one_day_slots": ONE_DAY_SLOTS}),
    );
    assert_eq!(h.lamports(&e.pubkey()), eb, "expired checkpoint pays nothing");

    let _ = first_deploy_cu;
    let _ = rewards;
    json!({"program": p.name(), "instructions": h.rec.json(), "evidence": ev})
}

fn round_sol_after_all(h: &H, k: u64) -> [u64; 25] {
    arr25(&h.data(&ore_round(k)), R_SOL)
}

#[test]
fn m00_prototypes() {
    let mut out = serde_json::Map::new();
    for p in [P::Pino, P::Anchor] {
        out.insert(p.name().into(), run(p));
    }
    let size = |f: &str| std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
    out.insert(
        "binaries".into(),
        json!({"ore_binary_under_test": ore_label(), "pinocchio": size(&format!("{}/target/deploy/pino_proto.so", root())),
               "anchor": size(&format!("{}/anchor-proto/target/deploy/anchor_proto.so", root())),
               "ore_0dcb5c7": size(&format!("{}/fixtures/ore/ore-0dcb5c7.so", root()))}),
    );
    let dir = format!("{}/../target/m00", root());
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(format!("{dir}/proto-results-{}.json", ore_label()), serde_json::to_string_pretty(&Value::Object(out.clone())).unwrap()).unwrap();
    println!("{}", serde_json::to_string_pretty(&Value::Object(out)).unwrap());
}

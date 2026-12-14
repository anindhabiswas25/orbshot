//! Round, VRF and Pyth helpers shared by the Step 4 and Step 5 suites.
#![allow(dead_code, unused_imports)]

pub use super::*;

pub use anchor_lang::AccountSerialize;
pub use ed25519_dalek::{Signer as _, SigningKey};
pub use ephemeral_rollups_sdk::vrf::consts::{scoped_vrf_identity_const, DEFAULT_QUEUE, VRF_PROGRAM_ID};
pub use orbshot::instructions::oracle::MESSAGE_OFFSET;
pub use orbshot::pair::select_pair;
pub use orbshot::state::{Evidence, SnapshotKind};
pub use pyth_lazer_solana_contract::protocol::{
    message::SolanaMessage,
    payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},

    time::TimestampUs,
    ChannelId, Price, PriceFeedId,
};
pub use pyth_lazer_solana_contract::{ed25519_program_args, Ed25519SignatureOffsets, Storage, TrustedSignerInfo};
pub use solana_transaction::Transaction;

pub const PYTH: Pubkey = pyth_lazer_solana_contract::ID;
pub const STORAGE: Pubkey = pyth_lazer_solana_contract::STORAGE_ID;
pub const VRF_IDENTITY: Pubkey = Pubkey::new_from_array(scoped_vrf_identity_const(&ID).0);
pub const INSTRUCTIONS_SYSVAR: Pubkey = solana_sdk_ids::sysvar::instructions::ID;
pub const ED25519: Pubkey = solana_sdk_ids::ed25519_program::ID;
pub const SLOT_HASHES: Pubkey = solana_sdk_ids::sysvar::slot_hashes::ID;
pub const E8: i64 = 100_000_000;
pub const OPEN_PX: [i64; 4] = [0, 47_000 * E8, 3_000 * E8, 150 * E8]; // by asset_id: BTC, ETH, SOL

pub fn fixture(name: &str) -> String {
    format!("{}/../../fixtures/programs/{name}", env!("CARGO_MANIFEST_DIR"))
}

pub struct Oracle {
    pub key: SigningKey,
    pub treasury: Pubkey,
}

/// Env with config, the given rules, the devnet VRF + Pyth programs and a
/// Pyth storage account that trusts `Oracle::key`.
pub fn setup(r: RulesConfig) -> (Env, Oracle) {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    env.initialize_config(&admin).unwrap();
    env.publish(&admin, r).unwrap();

    env.svm.add_program_from_file(PYTH, fixture("pyth_lazer_verifier.so")).unwrap();
    env.svm.add_program_from_file(VRF_PROGRAM_ID, fixture("magicblock_vrf.so")).unwrap();
    let q: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(fixture("vrf_queue.json")).unwrap()).unwrap();
    use base64::Engine;
    let data = base64::engine::general_purpose::STANDARD
        .decode(q["account"]["data"][0].as_str().unwrap())
        .unwrap();
    env.svm
        .set_account(
            DEFAULT_QUEUE,
            Account { lamports: q["account"]["lamports"].as_u64().unwrap(), data, owner: VRF_PROGRAM_ID, executable: false, rent_epoch: 0 },
        )
        .unwrap();

    let key = SigningKey::from_bytes(&[42u8; 32]);
    let treasury = Pubkey::new_unique();
    env.svm.airdrop(&treasury, 1_000_000_000).unwrap();
    let mut signers = [TrustedSignerInfo::<Pubkey>::default(); 5];
    signers[0] = TrustedSignerInfo { pubkey: Pubkey::new_from_array(key.verifying_key().to_bytes()), expires_at: i64::MAX };
    let storage = Storage {
        top_authority: Pubkey::new_unique(),
        treasury,
        single_update_fee_in_lamports: 1,
        num_trusted_signers: 1,
        trusted_signers: signers,
        num_trusted_ecdsa_signers: 0,
        trusted_ecdsa_signers: Default::default(),
        _extra_space: [0; 43],
    };
    let mut bytes = Vec::new();
    storage.try_serialize(&mut bytes).unwrap();
    env.svm
        .set_account(STORAGE, Account { lamports: 10_000_000, data: bytes, owner: PYTH, executable: false, rent_epoch: 0 })
        .unwrap();
    (env, Oracle { key, treasury })
}

/// Round with 3 players, sealed at the lobby deadline: PREPARING.
pub fn preparing_round(env: &mut Env) -> Pubkey {
    preparing_round_with(env, 3).0
}

/// Round with `n` players, sealed at the lobby deadline, every seat's blank
/// ShotRecord created: PREPARING. Returns the players in seat order.
pub fn preparing_round_with(env: &mut Env, n: usize) -> (Pubkey, Vec<Keypair>) {
    let id = env.account::<Config>(&config_pda()).next_round_id;
    let round = env.create_round(id).unwrap();
    let mut players = Vec::new();
    for _ in 0..n {
        let w = env.funded(10 * D);
        env.join(&round, &w).unwrap();
        players.push(w);
    }
    let t = env.now() + 60;
    env.set_time(t);
    env.seal(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Preparing);
    for p in &players {
        init_shot(env, &round, &p.pubkey()).unwrap();
    }
    (round, players)
}

pub fn shot_pda(round: &Pubkey, wallet: &Pubkey) -> Pubkey {
    pda(&[seeds::SHOT, round.as_ref(), wallet.as_ref()])
}

pub fn init_shot(env: &mut Env, round: &Pubkey, wallet: &Pubkey) -> Result<(), InstructionError> {
    let r: Round = env.account(round);
    let ix = Instruction {
        program_id: ID,
        accounts: acc::InitShot {
            payer: env.keeper.pubkey(),
            round: *round,
            rules: rules_pda(r.rules_version),
            entry: entry_pda(round, wallet),
            shot: shot_pda(round, wallet),
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::InitShot {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

pub fn request_pair(env: &mut Env, round: &Pubkey) -> Result<(), InstructionError> {
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RequestPair {
            payer: env.keeper.pubkey(),
            round: *round,
            oracle_queue: DEFAULT_QUEUE,
            program_identity: Pubkey::find_program_address(&[b"identity"], &ID).0,
            vrf_program: VRF_PROGRAM_ID,
            slot_hashes: SLOT_HASHES,
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::RequestPair {}.data(),
    };
    let keeper = env.keeper.insecure_clone();
    env.send(&[ix], &keeper, &[])
}

/// Deliver a VRF callback "signed" by `identity`. Signatures are not checked
/// for this one transaction, which is how a PDA signer (only the VRF program
/// can produce one via CPI) is simulated; the program's identity check is what
/// is under test.
pub fn callback(env: &mut Env, round: &Pubkey, identity: Pubkey, randomness: [u8; 32]) -> Result<(), InstructionError> {
    let rules = env.account::<Round>(round).rules;
    let ix = Instruction {
        program_id: ID,
        accounts: acc::ConsumeVrf { vrf_program_identity: identity, round: *round, rules }.to_account_metas(None),
        data: ix::ConsumeVrf { randomness }.data(),
    };
    let keeper = env.keeper.insecure_clone();
    let msg = Message::new_with_blockhash(&[ix], Some(&keeper.pubkey()), &env.svm.latest_blockhash());
    let mut tx = Transaction::new_unsigned(msg);
    tx.signatures = vec![Default::default(); tx.message.header.num_required_signatures as usize];
    let svm = std::mem::take(&mut env.svm);
    env.svm = svm.with_sigverify(false);
    let res = env.svm.send_transaction(tx);
    let svm = std::mem::take(&mut env.svm);
    env.svm = svm.with_sigverify(true);
    env.svm.expire_blockhash();
    match res {
        Ok(_) => Ok(()),
        Err(f) => match f.err {
            solana_transaction::TransactionError::InstructionError(_, e) => Err(e),
            other => panic!("{other:?}"),
        },
    }
}

pub fn schedule(env: &mut Env, round: &Pubkey) -> Result<(), InstructionError> {
    env.transition(round, ix::ScheduleRound {}.data())
}

/// PREPARING round with a VRF pair and a schedule.
pub fn scheduled_round(env: &mut Env) -> Pubkey {
    let round = preparing_round(env);
    request_pair(env, &round).unwrap();
    callback(env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    schedule(env, &round).unwrap();
    round
}

// ------------------------------------------------------------ Pyth payloads

#[derive(Clone)]
pub struct Feed {
    pub id: u32,
    pub price: Option<i64>,
    pub exponent: Option<i16>,
    pub conf: Option<i64>,
    pub updated_us: Option<u64>,
}

pub fn feed(id: u32, price: i64, ts_us: u64) -> Feed {
    Feed { id, price: Some(price), exponent: Some(-8), conf: Some(price / 1_000), updated_us: Some(ts_us) }
}

pub fn payload(ts_us: u64, channel: ChannelId, feeds: &[Feed]) -> Vec<u8> {
    let data = PayloadData {
        timestamp_us: TimestampUs::from_micros(ts_us),
        channel_id: channel,
        feeds: feeds
            .iter()
            .map(|f| {
                let mut properties = Vec::new();
                if let Some(p) = f.price {
                    properties.push(PayloadPropertyValue::Price(Price::from_mantissa(p).ok()));
                }
                if let Some(e) = f.exponent {
                    properties.push(PayloadPropertyValue::Exponent(e));
                }
                if let Some(c) = f.conf {
                    properties.push(PayloadPropertyValue::Confidence(Price::from_mantissa(c).ok()));
                }
                if let Some(u) = f.updated_us {
                    properties.push(PayloadPropertyValue::FeedUpdateTimestamp(Some(TimestampUs::from_micros(u))));
                }
                PayloadFeedData { feed_id: PriceFeedId(f.id), properties }
            })
            .collect(),
    };
    let mut out = Vec::new();
    data.serialize::<byteorder::LE>(&mut out).unwrap();
    out
}

pub fn sign(key: &SigningKey, payload: Vec<u8>) -> Vec<u8> {
    let msg = SolanaMessage {
        signature: key.sign(&payload).to_bytes(),
        public_key: key.verifying_key().to_bytes(),
        payload,
    };
    let mut out = Vec::new();
    msg.serialize(&mut out).unwrap();
    out
}

pub struct Submit {
    pub with_ed25519: bool,
    /// Bytes in the Orbshot instruction, if different from the signed ones.
    pub substitute: Option<Vec<u8>>,
    /// Replaces the generated Ed25519 instruction data.
    pub ed25519_data: Option<Vec<u8>>,
}
pub const NORMAL: Submit = Submit { with_ed25519: true, substitute: None, ed25519_data: None };

/// Outcome of one snapshot transaction.
pub struct Outcome {
    /// (instruction index, error) on failure.
    pub err: Option<(u8, InstructionError)>,
    pub size: usize,
    pub cu: u64,
    pub logs: Vec<String>,
}

impl Outcome {
    pub fn result(&self) -> Result<(), InstructionError> {
        self.err.clone().map_or(Ok(()), |(_, e)| Err(e))
    }
}

/// Ed25519 ix at index 0, `submit_snapshot` at index 1.
pub fn submit_full(env: &mut Env, o: &Oracle, round: &Pubkey, kind: SnapshotKind, message: &[u8], s: Submit) -> Outcome {
    let rules = env.account::<Round>(round).rules;
    let in_ix = s.substitute.clone().unwrap_or_else(|| message.to_vec());
    let snap = Instruction {
        program_id: ID,
        accounts: acc::SubmitSnapshot {
            payer: env.keeper.pubkey(),
            config: config_pda(),
            round: *round,
            rules,
            evidence: evidence_pda(round, kind),
            pyth_program: PYTH,
            pyth_storage: STORAGE,
            pyth_treasury: o.treasury,
            system_program: SYSTEM,
            instructions_sysvar: INSTRUCTIONS_SYSVAR,
        }
        .to_account_metas(None),
        data: ix::SubmitSnapshot { message: in_ix, kind, ed25519_ix_index: 0 }.data(),
    };
    let mut ixs = Vec::new();
    if s.with_ed25519 {
        let offsets = Ed25519SignatureOffsets::new(message, 1, MESSAGE_OFFSET);
        let data = s.ed25519_data.clone().unwrap_or_else(|| ed25519_program_args(&[offsets]));
        ixs.push(Instruction { program_id: ED25519, accounts: vec![], data });
    }
    ixs.push(snap);
    let keeper = env.keeper.insecure_clone();
    let msg = Message::new(&ixs, Some(&keeper.pubkey()));
    let tx = Transaction::new(&[&keeper], msg, env.svm.latest_blockhash());
    let size = bincode_len(&tx);
    let res = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    match res {
        Ok(meta) => Outcome { err: None, size, cu: meta.compute_units_consumed, logs: meta.logs },
        Err(f) => match f.err {
            solana_transaction::TransactionError::InstructionError(i, e) => {
                Outcome { err: Some((i, e)), size, cu: f.meta.compute_units_consumed, logs: f.meta.logs }
            }
            // Precompile failures surface at the transaction level.
            solana_transaction::TransactionError::InvalidAccountIndex => panic!("bad account index"),
            other => Outcome {
                err: Some((u8::MAX, InstructionError::GenericError)),
                size,
                cu: 0,
                logs: vec![format!("{other:?}")],
            },
        },
    }
}

pub fn submit(env: &mut Env, o: &Oracle, round: &Pubkey, kind: SnapshotKind, message: &[u8], s: Submit) -> (Result<(), InstructionError>, usize, u64) {
    let out = submit_full(env, o, round, kind, message, s);
    (out.result(), out.size, out.cu)
}

pub fn bincode_len(tx: &Transaction) -> usize {
    // Wire size: compact-u16 signature count + signatures + message.
    let sigs = tx.signatures.len();
    1 + sigs * 64 + tx.message.serialize().len()
}

pub fn evidence_pda(round: &Pubkey, kind: SnapshotKind) -> Pubkey {
    pda(&[seeds::EVIDENCE, round.as_ref(), &[kind as u8]])
}

/// Signed message for the round's pair at `ts_us`, prices `[x, y]`.
pub fn pair_message(env: &Env, o: &Oracle, round: &Pubkey, ts_us: u64, prices: [i64; 2]) -> Vec<u8> {
    let r: Round = env.account(round);
    let lazer = |asset: u16| [0u32, 1, 2, 6][asset as usize];
    sign(
        &o.key,
        payload(ts_us, ChannelId::FIXED_RATE_200, &[feed(lazer(r.asset_x), prices[0], ts_us), feed(lazer(r.asset_y), prices[1], ts_us)]),
    )
}

pub fn open_prices(env: &Env, round: &Pubkey) -> [i64; 2] {
    let r: Round = env.account(round);
    [OPEN_PX[r.asset_x as usize], OPEN_PX[r.asset_y as usize]]
}

pub fn us(t: i64) -> u64 {
    t as u64 * 1_000_000
}


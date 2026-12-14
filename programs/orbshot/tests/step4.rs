//! Step 4 on LiteSVM: VRF request/callback, scheduling and Pyth settlement
//! evidence. Needs `anchor build` first.
//!
//! External programs are the real devnet binaries (fixtures/programs, see its
//! README). The Pyth storage account is synthetic: it trusts one test key, so
//! these tests can sign any payload, including adversarial ones. Real Pyth
//! signatures are exercised on devnet (scripts/src/devnet-step4.ts).

mod common;
use common::*;

use anchor_lang::AccountSerialize;
use ed25519_dalek::{Signer as _, SigningKey};
use ephemeral_rollups_sdk::vrf::consts::{scoped_vrf_identity_const, DEFAULT_QUEUE, VRF_PROGRAM_ID};
use orbshot::instructions::oracle::MESSAGE_OFFSET;
use orbshot::pair::select_pair;
use orbshot::state::{Evidence, SnapshotKind};
use pyth_lazer_solana_contract::protocol::{
    message::SolanaMessage,
    payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},

    time::TimestampUs,
    ChannelId, Price, PriceFeedId,
};
use pyth_lazer_solana_contract::{ed25519_program_args, Ed25519SignatureOffsets, Storage, TrustedSignerInfo};
use solana_transaction::Transaction;

const PYTH: Pubkey = pyth_lazer_solana_contract::ID;
const STORAGE: Pubkey = pyth_lazer_solana_contract::STORAGE_ID;
const VRF_IDENTITY: Pubkey = Pubkey::new_from_array(scoped_vrf_identity_const(&ID).0);
const INSTRUCTIONS_SYSVAR: Pubkey = solana_sdk_ids::sysvar::instructions::ID;
const ED25519: Pubkey = solana_sdk_ids::ed25519_program::ID;
const SLOT_HASHES: Pubkey = solana_sdk_ids::sysvar::slot_hashes::ID;
const E8: i64 = 100_000_000;
const OPEN_PX: [i64; 4] = [0, 47_000 * E8, 3_000 * E8, 150 * E8]; // by asset_id: BTC, ETH, SOL

fn fixture(name: &str) -> String {
    format!("{}/../../fixtures/programs/{name}", env!("CARGO_MANIFEST_DIR"))
}

struct Oracle {
    key: SigningKey,
    treasury: Pubkey,
}

/// Env with config, the given rules, the devnet VRF + Pyth programs and a
/// Pyth storage account that trusts `Oracle::key`.
fn setup(r: RulesConfig) -> (Env, Oracle) {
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
fn preparing_round(env: &mut Env) -> Pubkey {
    let round = env.create_round(0).unwrap();
    for _ in 0..3 {
        let w = env.funded(10 * D);
        env.join(&round, &w).unwrap();
    }
    let t = env.now() + 60;
    env.set_time(t);
    env.seal(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Preparing);
    round
}

fn request_pair(env: &mut Env, round: &Pubkey) -> Result<(), InstructionError> {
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
fn callback(env: &mut Env, round: &Pubkey, identity: Pubkey, randomness: [u8; 32]) -> Result<(), InstructionError> {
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

fn schedule(env: &mut Env, round: &Pubkey) -> Result<(), InstructionError> {
    env.transition(round, ix::ScheduleRound {}.data())
}

/// PREPARING round with a VRF pair and a schedule.
fn scheduled_round(env: &mut Env) -> Pubkey {
    let round = preparing_round(env);
    request_pair(env, &round).unwrap();
    callback(env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    schedule(env, &round).unwrap();
    round
}

// ------------------------------------------------------------ Pyth payloads

#[derive(Clone)]
struct Feed {
    id: u32,
    price: Option<i64>,
    exponent: Option<i16>,
    conf: Option<i64>,
    updated_us: Option<u64>,
}

fn feed(id: u32, price: i64, ts_us: u64) -> Feed {
    Feed { id, price: Some(price), exponent: Some(-8), conf: Some(price / 1_000), updated_us: Some(ts_us) }
}

fn payload(ts_us: u64, channel: ChannelId, feeds: &[Feed]) -> Vec<u8> {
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

fn sign(key: &SigningKey, payload: Vec<u8>) -> Vec<u8> {
    let msg = SolanaMessage {
        signature: key.sign(&payload).to_bytes(),
        public_key: key.verifying_key().to_bytes(),
        payload,
    };
    let mut out = Vec::new();
    msg.serialize(&mut out).unwrap();
    out
}

struct Submit {
    with_ed25519: bool,
    /// Bytes in the Orbshot instruction, if different from the signed ones.
    substitute: Option<Vec<u8>>,
    /// Replaces the generated Ed25519 instruction data.
    ed25519_data: Option<Vec<u8>>,
}
const NORMAL: Submit = Submit { with_ed25519: true, substitute: None, ed25519_data: None };

/// Outcome of one snapshot transaction.
struct Outcome {
    /// (instruction index, error) on failure.
    err: Option<(u8, InstructionError)>,
    size: usize,
    cu: u64,
    logs: Vec<String>,
}

impl Outcome {
    fn result(&self) -> Result<(), InstructionError> {
        self.err.clone().map_or(Ok(()), |(_, e)| Err(e))
    }
}

/// Ed25519 ix at index 0, `submit_snapshot` at index 1.
fn submit_full(env: &mut Env, o: &Oracle, round: &Pubkey, kind: SnapshotKind, message: &[u8], s: Submit) -> Outcome {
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

fn submit(env: &mut Env, o: &Oracle, round: &Pubkey, kind: SnapshotKind, message: &[u8], s: Submit) -> (Result<(), InstructionError>, usize, u64) {
    let out = submit_full(env, o, round, kind, message, s);
    (out.result(), out.size, out.cu)
}

fn bincode_len(tx: &Transaction) -> usize {
    // Wire size: compact-u16 signature count + signatures + message.
    let sigs = tx.signatures.len();
    1 + sigs * 64 + tx.message.serialize().len()
}

fn evidence_pda(round: &Pubkey, kind: SnapshotKind) -> Pubkey {
    pda(&[seeds::EVIDENCE, round.as_ref(), &[kind as u8]])
}

/// Signed message for the round's pair at `ts_us`, prices `[x, y]`.
fn pair_message(env: &Env, o: &Oracle, round: &Pubkey, ts_us: u64, prices: [i64; 2]) -> Vec<u8> {
    let r: Round = env.account(round);
    let lazer = |asset: u16| [0u32, 1, 2, 6][asset as usize];
    sign(
        &o.key,
        payload(ts_us, ChannelId::FIXED_RATE_200, &[feed(lazer(r.asset_x), prices[0], ts_us), feed(lazer(r.asset_y), prices[1], ts_us)]),
    )
}

fn open_prices(env: &Env, round: &Pubkey) -> [i64; 2] {
    let r: Round = env.account(round);
    [OPEN_PX[r.asset_x as usize], OPEN_PX[r.asset_y as usize]]
}

fn us(t: i64) -> u64 {
    t as u64 * 1_000_000
}

// ------------------------------------------------------------------- VRF

#[test]
fn vrf_request_is_once_per_preparing_round() {
    let (mut env, _) = setup(rules(1));
    let round = env.create_round(0).unwrap();
    expect_err(request_pair(&mut env, &round), OrbshotError::WrongPhase); // still OPEN

    let mut env2 = setup(rules(1)).0;
    let round = preparing_round(&mut env2);
    let queue_before = env2.svm.get_account(&DEFAULT_QUEUE).unwrap().data;
    request_pair(&mut env2, &round).unwrap();
    let r: Round = env2.account(&round);
    assert!(r.vrf_requested && !r.pair_selected);
    assert_eq!(r.vrf_requested_at, env2.now());
    assert_ne!(env2.svm.get_account(&DEFAULT_QUEUE).unwrap().data, queue_before, "request queued with the VRF program");
    expect_err(request_pair(&mut env2, &round), OrbshotError::VrfAlreadyRequested);
    drop(env);

    // After the preparation deadline nothing can be requested.
    let (mut env3, _) = setup(rules(1));
    let round = preparing_round(&mut env3);
    let deadline = env3.account::<Round>(&round).prep_deadline;
    env3.set_time(deadline);
    expect_err(request_pair(&mut env3, &round), OrbshotError::PrepExpired);
}

#[test]
fn vrf_callback_checks_identity_and_is_one_shot() {
    let (mut env, _) = setup(rules(1));
    let round = preparing_round(&mut env);

    // Before any request: a callback (even a genuine one) changes nothing.
    callback(&mut env, &round, VRF_IDENTITY, [1u8; 32]).unwrap();
    assert!(!env.account::<Round>(&round).pair_selected);

    request_pair(&mut env, &round).unwrap();
    // Spoofed identity: any other signer fails the address constraint.
    let fake = Pubkey::new_unique();
    expect_anchor_err(callback(&mut env, &round, fake, [1u8; 32]), anchor_lang::error::ErrorCode::ConstraintAddress as u32);
    // The deprecated global identity is not accepted either.
    let global = ephemeral_rollups_sdk::vrf::consts::VRF_PROGRAM_IDENTITY;
    expect_anchor_err(callback(&mut env, &round, global, [1u8; 32]), anchor_lang::error::ErrorCode::ConstraintAddress as u32);

    let randomness = [9u8; 32];
    callback(&mut env, &round, VRF_IDENTITY, randomness).unwrap();
    let r: Round = env.account(&round);
    let want = select_pair(&round.to_bytes(), &randomness, &[1, 2, 3]).unwrap();
    assert!(r.pair_selected);
    assert_eq!((r.asset_x, r.asset_y), want);
    assert!(r.asset_x < r.asset_y);
    assert_eq!(r.randomness, randomness);

    // A duplicate or late callback is a no-op, never a reroll.
    callback(&mut env, &round, VRF_IDENTITY, [10u8; 32]).unwrap();
    let r2: Round = env.account(&round);
    assert_eq!((r2.asset_x, r2.asset_y, r2.randomness), (r.asset_x, r.asset_y, r.randomness));
}

#[test]
fn late_vrf_callback_never_reopens_a_cancelled_round() {
    let (mut env, _) = setup(rules(1));
    let round = preparing_round(&mut env);
    request_pair(&mut env, &round).unwrap();
    let deadline = env.account::<Round>(&round).prep_deadline;
    env.set_time(deadline);
    env.cancel(&round).unwrap();
    callback(&mut env, &round, VRF_IDENTITY, [5u8; 32]).unwrap();
    let r: Round = env.account(&round);
    assert_eq!(r.status, RoundStatus::Cancelled);
    assert!(!r.pair_selected);
}

// -------------------------------------------------------------- schedule

#[test]
fn schedule_needs_pair_and_fixes_times_once() {
    let (mut env, _) = setup(rules(1));
    let round = preparing_round(&mut env);
    expect_err(schedule(&mut env, &round), OrbshotError::WrongPhase); // no pair yet
    request_pair(&mut env, &round).unwrap();
    callback(&mut env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    let now = env.now();
    schedule(&mut env, &round).unwrap();
    let r: Round = env.account(&round);
    assert_eq!(r.status, RoundStatus::Scheduled);
    assert_eq!((r.t0, r.t_lock, r.t_end, r.settle_deadline), (now + 15, now + 27, now + 33, now + 153));
    assert!(r.t0 < r.prep_deadline);
    expect_err(schedule(&mut env, &round), OrbshotError::WrongPhase); // times never move

    // Not ready at t0: anyone may cancel (Step 5 adds mark_ready).
    env.set_time(r.t0);
    env.cancel(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).cancel_reason, custom(OrbshotError::NotReady));
}

#[test]
fn schedule_too_close_to_prep_deadline_is_rejected() {
    let (mut env, _) = setup(rules(1));
    let round = preparing_round(&mut env);
    request_pair(&mut env, &round).unwrap();
    callback(&mut env, &round, VRF_IDENTITY, [3u8; 32]).unwrap();
    let deadline = env.account::<Round>(&round).prep_deadline;
    env.set_time(deadline - 15); // t0 would equal the deadline
    expect_err(schedule(&mut env, &round), OrbshotError::PrepExpired);
}

// ------------------------------------------------------------- snapshots

#[test]
fn open_and_close_snapshots_settle_the_orb() {
    let (mut env, o) = setup(rules(1));
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    let open = open_prices(&env, &round);
    let msg = pair_message(&env, &o, &round, us(r.t0), open);

    // Before t0 on the base clock: too early, even with a valid proof.
    env.set_time(r.t0 - 1);
    expect_err(submit(&mut env, &o, &round, SnapshotKind::Open, &msg, NORMAL).0, OrbshotError::SnapshotTooEarly);

    env.set_time(r.t0);
    let (res, size, cu) = submit(&mut env, &o, &round, SnapshotKind::Open, &msg, NORMAL);
    res.unwrap();
    println!("submit_snapshot(open): {size} bytes, {cu} CU, message {} bytes", msg.len());
    assert!(size <= 1232, "fits a legacy transaction");
    let ev: Evidence = env.account(&evidence_pda(&round, SnapshotKind::Open));
    assert_eq!(ev.round, round);
    assert_eq!(ev.timestamp_us, us(r.t0));
    assert_eq!(ev.prices, open);
    assert_eq!(ev.exponents, [-8, -8]);
    assert_eq!(ev.channel_id, ChannelId::FIXED_RATE_200.0);
    assert_eq!(ev.signer.to_bytes(), o.key.verifying_key().to_bytes());
    assert_eq!(ev.verifier, PYTH);
    let r1: Round = env.account(&round);
    assert_eq!((r1.open_prices, r1.open_timestamp_us, r1.status), (open, us(r.t0), RoundStatus::Scheduled));

    // Close: X up 0.18%, Y down 0.05%.
    let close = [open[0] + open[0] * 18 / 10_000, open[1] - open[1] * 5 / 10_000];
    let cmsg = pair_message(&env, &o, &round, us(r.t_end), close);
    env.set_time(r.t_end - 1);
    expect_err(submit(&mut env, &o, &round, SnapshotKind::Close, &cmsg, NORMAL).0, OrbshotError::SnapshotTooEarly);
    env.set_time(r.t_end + 30); // proofs may arrive late; they still describe t_end
    submit(&mut env, &o, &round, SnapshotKind::Close, &cmsg, NORMAL).0.unwrap();
    let r2: Round = env.account(&round);
    assert_eq!(r2.status, RoundStatus::Settling);
    assert_eq!(r2.close_prices, close);
    let rules = rules(1);
    let step = |a: u16| rules.assets.iter().find(|p| p.asset_id == a).unwrap().cell_step_ppb;
    assert_eq!(r2.x, orbshot::math::coordinate(open[0], close[0], step(r2.asset_x)).unwrap());
    assert_eq!(r2.y, orbshot::math::coordinate(open[1], close[1], step(r2.asset_y)).unwrap());
    assert!(r2.x > 0 && r2.y < 0);
}

#[test]
fn snapshots_are_write_once() {
    let (mut env, o) = setup(rules(1));
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    env.set_time(r.t0);
    let open = open_prices(&env, &round);
    let msg = pair_message(&env, &o, &round, us(r.t0), open);
    submit(&mut env, &o, &round, SnapshotKind::Open, &msg, NORMAL).0.unwrap();
    let before: Evidence = env.account(&evidence_pda(&round, SnapshotKind::Open));

    // Identical replay: success, no change.
    submit(&mut env, &o, &round, SnapshotKind::Open, &msg, NORMAL).0.unwrap();
    // Conflicting but validly signed values for the same boundary: incident
    // event, first proof kept.
    let other = pair_message(&env, &o, &round, us(r.t0), [open[0] + 1, open[1]]);
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &other, NORMAL);
    out.result().unwrap();
    assert!(out.logs.iter().any(|l| l.contains("conflicting signed snapshot")), "{:?}", out.logs);
    let after: Evidence = env.account(&evidence_pda(&round, SnapshotKind::Open));
    assert_eq!(after.payload_hash, before.payload_hash);
    assert_eq!(after.prices, open);
    assert_eq!(env.account::<Round>(&round).open_prices, open);
}

#[test]
fn forged_and_malformed_proofs_are_rejected() {
    let (mut env, o) = setup(rules(1));
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    env.set_time(r.t0);
    let ts = us(r.t0);
    let open = open_prices(&env, &round);
    let lazer = |a: u16| [0u32, 1, 2, 6][a as usize];
    let (fx, fy) = (lazer(r.asset_x), lazer(r.asset_y));
    let other_feed = [1u32, 2, 6].into_iter().find(|f| *f != fx && *f != fy).unwrap();
    let good = || [feed(fx, open[0], ts), feed(fy, open[1], ts)];
    let signed = |feeds: &[Feed]| sign(&o.key, payload(ts, ChannelId::FIXED_RATE_200, feeds));
    macro_rules! run {
        ($msg:expr, $s:expr) => {{
            let m: Vec<u8> = $msg;
            submit(&mut env, &o, &round, SnapshotKind::Open, &m, $s).0
        }};
    }

    // --- authenticity
    let impostor = SigningKey::from_bytes(&[7u8; 32]);
    let res = run!(sign(&impostor, payload(ts, ChannelId::FIXED_RATE_200, &good())), NORMAL);
    assert_eq!(res, Err(InstructionError::MissingRequiredSignature), "untrusted signer");
    // Tampered byte: the Ed25519 precompile rejects the transaction.
    let mut tampered = signed(&good());
    let last = tampered.len() - 1;
    tampered[last] ^= 1;
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &tampered, NORMAL);
    assert!(matches!(out.err, Some((0, _)) | Some((u8::MAX, _))), "tampered payload must fail in the Ed25519 precompile: {:?} {:?}", out.err, out.logs);
    // Different bytes in Orbshot's ix: the Ed25519 offsets point into it, so
    // the precompile checks the signature over the substituted bytes.
    let mut swapped = signed(&good());
    let real = swapped.clone();
    swapped[last] ^= 1;
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &real, Submit { substitute: Some(swapped), ..NORMAL });
    assert!(matches!(out.err, Some((0, _))), "substituted message: {:?}", out.err);
    // Valid signature carried inside the Ed25519 ix itself, forged bytes in
    // Orbshot's ix: the verifier requires the signature, key and message to
    // live in the calling instruction.
    let genuine = signed(&good());
    let mut forged = genuine.clone();
    forged[last] ^= 1;
    let base: u16 = 2 + 14;
    let payload_len = u16::from_le_bytes([genuine[100], genuine[101]]);
    let embedded = Ed25519SignatureOffsets {
        signature_offset: base + 4,
        signature_instruction_index: u16::MAX,
        public_key_offset: base + 68,
        public_key_instruction_index: u16::MAX,
        message_data_offset: base + 102,
        message_data_size: payload_len,
        message_instruction_index: u16::MAX,
    };
    let mut data = ed25519_program_args(&[embedded]);
    data.extend_from_slice(&genuine);
    // Pad to whole 14-byte offset records so the verifier gets past the data
    // length check; it then refuses the message offset / instruction index.
    while !(data.len() - 2).is_multiple_of(14) {
        data.push(0);
    }
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &forged, Submit { ed25519_data: Some(data), ..NORMAL });
    assert_eq!(out.err, Some((1, InstructionError::InvalidInstructionData)), "embedded signature: {:?}", out.logs);
    assert!(out.logs.iter().any(|l| l.contains("signature verification error")), "{:?}", out.logs);
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &signed(&good()), Submit { with_ed25519: false, ..NORMAL });
    assert!(matches!(out.err, Some((0, _))), "no Ed25519 ix: {:?}", out.err);
    assert!(out.logs.iter().any(|l| l.contains("signature verification error")), "{:?}", out.logs);

    // --- signed semantics
    let wrong_ts = sign(&o.key, payload(ts + 200_000, ChannelId::FIXED_RATE_200, &good()));
    expect_err(run!(wrong_ts, NORMAL), OrbshotError::WrongTimestamp);
    let real_time = sign(&o.key, payload(ts, ChannelId::REAL_TIME, &good()));
    expect_err(run!(real_time, NORMAL), OrbshotError::InvalidOracleProof);
    expect_err(run!(signed(&[feed(fx, open[0], ts), feed(other_feed, open[1], ts)]), NORMAL), OrbshotError::WrongFeed);
    expect_err(run!(signed(&[feed(fx, open[0], ts)]), NORMAL), OrbshotError::WrongFeed);
    expect_err(
        run!(signed(&[feed(fx, open[0], ts), feed(fy, open[1], ts), feed(other_feed, 1, ts)]), NORMAL),
        OrbshotError::WrongFeed,
    );
    expect_err(run!(signed(&[feed(fx, open[0], ts), feed(fx, open[0], ts)]), NORMAL), OrbshotError::WrongFeed);

    // --- per-feed quality
    let with = |f: Feed| signed(&[f, feed(fy, open[1], ts)]);
    let base = feed(fx, open[0], ts);
    expect_err(run!(with(Feed { updated_us: Some(ts - 1_000_001), ..base.clone() }), NORMAL), OrbshotError::StalePrice);
    expect_err(run!(with(Feed { updated_us: Some(ts + 1), ..base.clone() }), NORMAL), OrbshotError::StalePrice);
    expect_err(run!(with(Feed { updated_us: None, ..base.clone() }), NORMAL), OrbshotError::StalePrice);
    expect_err(run!(with(Feed { conf: Some(open[0] / 100 + 1), ..base.clone() }), NORMAL), OrbshotError::BadConfidence);
    expect_err(run!(with(Feed { conf: None, ..base.clone() }), NORMAL), OrbshotError::BadConfidence);
    expect_err(run!(with(Feed { exponent: Some(-6), ..base.clone() }), NORMAL), OrbshotError::InvalidPrice);
    expect_err(run!(with(Feed { exponent: None, ..base.clone() }), NORMAL), OrbshotError::InvalidPrice);
    expect_err(run!(with(Feed { price: Some(-5), conf: Some(1), ..base.clone() }), NORMAL), OrbshotError::InvalidPrice);
    expect_err(run!(with(Feed { price: None, ..base.clone() }), NORMAL), OrbshotError::InvalidPrice);
    expect_err(
        run!(with(Feed { price: Some(1_000_000_000_000_001), conf: Some(1), ..base.clone() }), NORMAL),
        OrbshotError::InvalidPrice,
    );
    // Freshness boundary is inclusive: exactly 1 s old is accepted.
    run!(with(Feed { updated_us: Some(ts - 1_000_000), ..base }), NORMAL).unwrap();
}

#[test]
fn snapshots_respect_phase_and_deadline() {
    let (mut env, o) = setup(rules(1));
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    let msg = pair_message(&env, &o, &round, us(r.t_end), open_prices(&env, &round));
    env.set_time(r.settle_deadline);
    expect_err(submit(&mut env, &o, &round, SnapshotKind::Close, &msg, NORMAL).0, OrbshotError::SettlementExpired);
    env.cancel(&round).unwrap(); // not ready at t0
    env.set_time(r.t_end);
    expect_err(submit(&mut env, &o, &round, SnapshotKind::Close, &msg, NORMAL).0, OrbshotError::WrongPhase);
}

#[test]
fn close_snapshot_does_not_shield_a_round_that_was_never_ready() {
    let (mut env, o) = setup(rules(1));
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    env.set_time(r.t_end);
    let msg = pair_message(&env, &o, &round, us(r.t_end), open_prices(&env, &round));
    submit(&mut env, &o, &round, SnapshotKind::Close, &msg, NORMAL).0.unwrap();
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Settling);
    env.cancel(&round).unwrap();
    assert_eq!(env.account::<Round>(&round).cancel_reason, custom(OrbshotError::NotReady));
}

#[test]
fn out_of_bounds_return_cancels_with_refunds() {
    let mut r1 = rules(1);
    r1.max_abs_return_ppb = 10_000_000; // 1%
    let (mut env, o) = setup(r1);
    let round = scheduled_round(&mut env);
    let r: Round = env.account(&round);
    let open = open_prices(&env, &round);
    env.set_time(r.t_end);
    let m = pair_message(&env, &o, &round, us(r.t0), open);
    submit(&mut env, &o, &round, SnapshotKind::Open, &m, NORMAL).0.unwrap();
    let close = [open[0] + open[0] / 50, open[1]]; // +2% on X
    let m = pair_message(&env, &o, &round, us(r.t_end), close);
    submit(&mut env, &o, &round, SnapshotKind::Close, &m, NORMAL).0.unwrap();
    let after: Round = env.account(&round);
    assert_eq!(after.status, RoundStatus::Cancelled);
    assert_eq!(after.cancel_reason, custom(OrbshotError::InvalidPrice));
    assert_eq!(after.refund_liability, 3 * D);
    let config: Config = env.account(&config_pda());
    assert_eq!(config.active_round, Pubkey::default());
}

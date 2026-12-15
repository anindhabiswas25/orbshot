//! ORB-ENG-003 M00: measured baseline of the CURRENT program.
//!
//! Runs one complete 20-seat round (the rules' max lobby) on LiteSVM against
//! `target/deploy/orbshot.so` and the real devnet delegation / VRF / Pyth
//! binaries, and records compute units, transaction wire size and account
//! rent for every critical instruction. Test-only: the program is unchanged.
//!
//! PER-only instructions (`init_permission`, `seal_and_return_shot`) need the
//! MagicBlock magic program and cannot execute on a base-layer SVM; they are
//! reported as not measured here.
//!
//! Output: `target/m00/baseline-cu.json` (consumed by artifacts/performance-baseline.json).

mod common;
use common::flow::*;

use anchor_lang::prelude::AccountMeta;
use ephemeral_rollups_sdk::consts::DELEGATION_PROGRAM_ID;
use ephemeral_rollups_sdk::access_control::structs::PERMISSION_SEED;
use ephemeral_rollups_sdk::consts::PERMISSION_PROGRAM_ID;
use orbshot::instructions::shots::TEE_VALIDATOR;
use orbshot::state::{ShotRecord, SnapshotKind};
use serde_json::{json, Value};
use session_keys::SessionTokenV2;
use std::collections::BTreeMap;

#[derive(Default)]
struct Rec {
    samples: BTreeMap<String, Vec<(u64, usize)>>,
}

impl Rec {
    fn push(&mut self, name: &str, cu: u64, size: usize) {
        self.samples.entry(name.to_string()).or_default().push((cu, size));
    }
    fn json(&self) -> Value {
        let mut m = serde_json::Map::new();
        for (k, v) in &self.samples {
            let cus: Vec<u64> = v.iter().map(|x| x.0).collect();
            let sizes: Vec<usize> = v.iter().map(|x| x.1).collect();
            m.insert(
                k.clone(),
                json!({
                    "n": v.len(),
                    "cu_min": cus.iter().min(),
                    "cu_max": cus.iter().max(),
                    "tx_bytes_max": sizes.iter().max(),
                }),
            );
        }
        Value::Object(m)
    }
}

/// Send, record CU and wire size, panic with logs on failure.
fn run(env: &mut Env, rec: &mut Rec, name: &str, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) {
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend(extra.iter().filter(|k| k.pubkey() != payer.pubkey()));
    let msg = Message::new(ixs, Some(&payer.pubkey()));
    let tx = Transaction::new(&signers, msg, env.svm.latest_blockhash());
    let size = bincode_len(&tx);
    let res = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    match res {
        Ok(meta) => rec.push(name, meta.compute_units_consumed, size),
        Err(f) => panic!("{name} failed: {:?}\n{}", f.err, f.meta.logs.join("\n")),
    }
}

fn dlp_pda(tag: &[u8], shot: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tag, shot.as_ref()], &DELEGATION_PROGRAM_ID).0
}

fn permission_pda(shot: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[PERMISSION_SEED, shot.as_ref()], &PERMISSION_PROGRAM_ID).0
}

fn write_shot(env: &mut Env, key: &Pubkey, owner: Pubkey, f: impl FnOnce(&mut ShotRecord)) {
    let mut a = env.svm.get_account(key).unwrap();
    let mut rec = ShotRecord::try_deserialize(&mut a.data.as_slice()).unwrap();
    f(&mut rec);
    let mut data = Vec::new();
    rec.try_serialize(&mut data).unwrap();
    data.resize(a.data.len(), 0);
    a.data = data;
    a.owner = owner;
    env.svm.set_account(*key, a).unwrap();
}

fn rent_of(env: &Env, key: &Pubkey) -> (usize, u64) {
    let a = env.svm.get_account(key).unwrap();
    (a.data.len(), a.lamports)
}

#[test]
fn m00_measure_full_round() {
    const SEATS: usize = 20;
    let (mut env, o) = setup(rules(1));
    env.svm
        .add_program_from_file(DELEGATION_PROGRAM_ID, fixture("magicblock_delegation.so"))
        .unwrap();
    let mut rec = Rec::default();
    let keeper = env.keeper.insecure_clone();

    // ---- create + join + seal
    let id = env.account::<Config>(&config_pda()).next_round_id;
    let config: Config = env.account(&config_pda());
    let round = round_pda(id);
    let ix = Instruction {
        program_id: ID,
        accounts: acc::CreateRound {
            config: config_pda(),
            rules: rules_pda(config.active_rules_version),
            round,
            vault: vault_pda(&round),
            payer: keeper.pubkey(),
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::CreateRound { expected_round_id: id }.data(),
    };
    run(&mut env, &mut rec, "create_round", &[ix], &keeper, &[]);

    let hash = env.account::<Round>(&round).rules_hash;
    let mut players = Vec::new();
    for _ in 0..SEATS {
        let w = env.funded(10 * D);
        let ix = Instruction {
            program_id: ID,
            accounts: acc::JoinRound {
                config: config_pda(),
                round,
                vault: vault_pda(&round),
                entry: entry_pda(&round, &w.pubkey()),
                wallet: w.pubkey(),
                payer: w.pubkey(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::JoinRound { expected_rules_hash: hash, entry_lamports: D }.data(),
        };
        run(&mut env, &mut rec, "join_round", &[ix], &w, &[]);
        players.push(w);
    }
    if env.account::<Round>(&round).status == RoundStatus::Open {
        let t = env.now() + 60;
        env.set_time(t);
        let r: Round = env.account(&round);
        let ix = Instruction {
            program_id: ID,
            accounts: acc::RoundTransition { config: config_pda(), round, rules: rules_pda(r.rules_version) }.to_account_metas(None),
            data: ix::SealLobby {}.data(),
        };
        run(&mut env, &mut rec, "seal_lobby", &[ix], &keeper, &[]);
    }
    assert_eq!(env.account::<Round>(&round).status, RoundStatus::Preparing);

    for p in &players {
        let r: Round = env.account(&round);
        let ix = Instruction {
            program_id: ID,
            accounts: acc::InitShot {
                payer: keeper.pubkey(),
                round,
                rules: rules_pda(r.rules_version),
                entry: entry_pda(&round, &p.pubkey()),
                shot: shot_pda(&round, &p.pubkey()),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::InitShot {}.data(),
        };
        run(&mut env, &mut rec, "init_shot", &[ix], &keeper, &[]);
    }

    // ---- VRF request (real VRF program CPI)
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RequestPair {
            payer: keeper.pubkey(),
            round,
            oracle_queue: DEFAULT_QUEUE,
            program_identity: Pubkey::find_program_address(&[b"identity"], &ID).0,
            vrf_program: VRF_PROGRAM_ID,
            slot_hashes: SLOT_HASHES,
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::RequestPair {}.data(),
    };
    run(&mut env, &mut rec, "request_pair", &[ix], &keeper, &[]);

    // VRF callback (identity signer simulated, see flow::callback).
    {
        let rules_key = env.account::<Round>(&round).rules;
        let ix = Instruction {
            program_id: ID,
            accounts: acc::ConsumeVrf { vrf_program_identity: VRF_IDENTITY, round, rules: rules_key }.to_account_metas(None),
            data: ix::ConsumeVrf { randomness: [3u8; 32] }.data(),
        };
        let msg = Message::new_with_blockhash(&[ix], Some(&keeper.pubkey()), &env.svm.latest_blockhash());
        let mut tx = Transaction::new_unsigned(msg);
        tx.signatures = vec![Default::default(); tx.message.header.num_required_signatures as usize];
        let size = bincode_len(&tx);
        let svm = std::mem::take(&mut env.svm);
        env.svm = svm.with_sigverify(false);
        let meta = env.svm.send_transaction(tx).expect("consume_vrf");
        let svm = std::mem::take(&mut env.svm);
        env.svm = svm.with_sigverify(true);
        env.svm.expire_blockhash();
        rec.push("consume_vrf", meta.compute_units_consumed, size);
    }

    let r: Round = env.account(&round);
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RoundTransition { config: config_pda(), round, rules: rules_pda(r.rules_version) }.to_account_metas(None),
        data: ix::ScheduleRound {}.data(),
    };
    run(&mut env, &mut rec, "schedule_round", &[ix], &keeper, &[]);

    // ---- delegate every record (real delegation program CPI) + mark_ready
    for p in &players {
        let shot = shot_pda(&round, &p.pubkey());
        let ix = Instruction {
            program_id: ID,
            accounts: acc::DelegateShot {
                payer: keeper.pubkey(),
                round,
                wallet: p.pubkey(),
                buffer_shot: Pubkey::find_program_address(&[b"buffer", shot.as_ref()], &ID).0,
                delegation_record_shot: dlp_pda(b"delegation", &shot),
                delegation_metadata_shot: dlp_pda(b"delegation-metadata", &shot),
                shot,
                validator: TEE_VALIDATOR,
                owner_program: ID,
                delegation_program: DELEGATION_PROGRAM_ID,
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::DelegateShot {}.data(),
        };
        run(&mut env, &mut rec, "delegate_shot", &[ix], &keeper, &[]);
    }
    // mark_ready in chunks that fit one transaction.
    let r: Round = env.account(&round);
    for chunk in (0..SEATS as u8).collect::<Vec<_>>().chunks(10) {
        let mut metas = acc::MarkReady { round }.to_account_metas(None);
        for &s in chunk {
            let shot = shot_pda(&round, &r.roster[s as usize]);
            metas.push(AccountMeta::new_readonly(shot, false));
            metas.push(AccountMeta::new_readonly(dlp_pda(b"delegation", &shot), false));
        }
        let ix = Instruction { program_id: ID, accounts: metas, data: ix::MarkReady { seats: chunk.to_vec() }.data() };
        run(&mut env, &mut rec, &format!("mark_ready_x{}", chunk.len()), &[ix], &keeper, &[]);
    }
    assert!(env.account::<Round>(&round).ready);

    // ---- PER lane, as the rollup sees it (owner = Orbshot, private permission)
    let r: Round = env.account(&round);
    env.set_time(r.t0 + 2);
    for (i, p) in players.iter().enumerate() {
        let shot = shot_pda(&round, &p.pubkey());
        write_shot(&mut env, &shot, ID, |_| {});
        let mut data = vec![0u8, 255];
        data.extend_from_slice(shot.as_ref());
        data.push(1);
        env.svm
            .set_account(
                permission_pda(&shot),
                Account { lamports: 1_000_000, data, owner: PERMISSION_PROGRAM_ID, executable: false, rent_epoch: 0 },
            )
            .unwrap();
        // Half the seats play by wallet, half through a session key.
        let cells = vec![(i % 81) as u8, ((i + 40) % 81) as u8];
        if i % 2 == 0 {
            let ix = Instruction {
                program_id: ID,
                accounts: acc::ReplaceShots { signer: p.pubkey(), shot, permission: permission_pda(&shot), session_token: None }
                    .to_account_metas(None),
                data: ix::ReplaceShots { revision: 1, cells }.data(),
            };
            run(&mut env, &mut rec, "replace_shots_wallet", &[ix], p, &[]);
        } else {
            let s = env.funded(D);
            let token = Pubkey::find_program_address(
                &[SessionTokenV2::SEED_PREFIX.as_bytes(), ID.as_ref(), s.pubkey().as_ref(), p.pubkey().as_ref()],
                &session_keys::ID,
            )
            .0;
            let t = SessionTokenV2 {
                authority: p.pubkey(),
                target_program: ID,
                session_signer: s.pubkey(),
                fee_payer: p.pubkey(),
                valid_until: r.t_end,
            };
            let mut d = Vec::new();
            t.try_serialize(&mut d).unwrap();
            env.svm
                .set_account(token, Account { lamports: 10_000_000, data: d, owner: session_keys::ID, executable: false, rent_epoch: 0 })
                .unwrap();
            let ix = Instruction {
                program_id: ID,
                accounts: acc::ReplaceShots { signer: s.pubkey(), shot, permission: permission_pda(&shot), session_token: Some(token) }
                    .to_account_metas(None),
                data: ix::ReplaceShots { revision: 1, cells }.data(),
            };
            run(&mut env, &mut rec, "replace_shots_session", &[ix], &s, &[]);
        }
    }

    // ---- t_end: records come back sealed; oracle evidence; reveal/score/finalize
    env.set_time(r.t_end);
    let t = env.now();
    for p in &players {
        write_shot(&mut env, &shot_pda(&round, &p.pubkey()), ID, |s| {
            s.sealed = true;
            s.sealed_at = t;
        });
    }
    let open = open_prices(&env, &round);
    let close = [open[0] + open[0] / 1000, open[1] - open[1] / 2000];
    let m = pair_message(&env, &o, &round, us(r.t0), open);
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Open, &m, NORMAL);
    out.result().unwrap();
    rec.push("submit_snapshot_open(ed25519+verify_cpi)", out.cu, out.size);
    let m = pair_message(&env, &o, &round, us(r.t_end), close);
    let out = submit_full(&mut env, &o, &round, SnapshotKind::Close, &m, NORMAL);
    out.result().unwrap();
    rec.push("submit_snapshot_close(ed25519+verify_cpi)", out.cu, out.size);

    for p in &players {
        let ix = Instruction {
            program_id: ID,
            accounts: acc::RegisterReveal {
                round,
                entry: entry_pda(&round, &p.pubkey()),
                shot: shot_pda(&round, &p.pubkey()),
            }
            .to_account_metas(None),
            data: ix::RegisterReveal {}.data(),
        };
        run(&mut env, &mut rec, "register_reveal", &[ix], &keeper, &[]);
    }
    // Reveals after both snapshots score inline; score_entry only for leftovers.
    for p in &players {
        let e: Entry = env.account(&entry_pda(&round, &p.pubkey()));
        if e.revealed && !e.scored {
            let ix = Instruction {
                program_id: ID,
                accounts: acc::ScoreEntry { round, entry: entry_pda(&round, &p.pubkey()) }.to_account_metas(None),
                data: ix::ScoreEntry {}.data(),
            };
            run(&mut env, &mut rec, "score_entry", &[ix], &keeper, &[]);
        }
    }
    let ix = Instruction {
        program_id: ID,
        accounts: acc::RoundTransition { config: config_pda(), round, rules: rules_pda(r.rules_version) }.to_account_metas(None),
        data: ix::FinalizeRound {}.data(),
    };
    run(&mut env, &mut rec, "finalize_round", &[ix], &keeper, &[]);
    let f: Round = env.account(&round);
    assert_eq!(f.status, RoundStatus::Finalized);

    // ---- rent snapshot before any close
    let mut rent = serde_json::Map::new();
    let (b, l) = rent_of(&env, &round);
    rent.insert("round".into(), json!({"bytes": b, "lamports": l, "closable": false}));
    let (b, _) = rent_of(&env, &vault_pda(&round));
    rent.insert("vault".into(), json!({"bytes": b, "lamports_rent_min": env.svm.minimum_balance_for_rent_exemption(b), "closable": true}));
    let (b, l) = rent_of(&env, &entry_pda(&round, &players[0].pubkey()));
    rent.insert("entry".into(), json!({"bytes": b, "lamports": l, "closable": false, "payer": "player"}));
    let (b, l) = rent_of(&env, &shot_pda(&round, &players[0].pubkey()));
    rent.insert("shot".into(), json!({"bytes": b, "lamports": l, "closable": true, "payer": "keeper"}));
    let (b, l) = rent_of(&env, &evidence_pda(&round, SnapshotKind::Open));
    rent.insert("evidence".into(), json!({"bytes": b, "lamports": l, "closable": false, "count_per_round": 2}));

    // ---- claims + closes
    for p in &players {
        let e: Entry = env.account(&entry_pda(&round, &p.pubkey()));
        if orbshot::instructions::claim::entitlement(&f, &e).unwrap_or(0) == 0 {
            continue;
        }
        let ix = Instruction {
            program_id: ID,
            accounts: acc::ClaimFor { round, vault: vault_pda(&round), entry: entry_pda(&round, &p.pubkey()), wallet: p.pubkey() }
                .to_account_metas(None),
            data: ix::ClaimFor {}.data(),
        };
        run(&mut env, &mut rec, "claim_for", &[ix], &keeper, &[]);
    }
    for p in &players {
        let shot = shot_pda(&round, &p.pubkey());
        let ix = Instruction {
            program_id: ID,
            accounts: acc::CloseShot { round, shot, rent_payer: keeper.pubkey() }.to_account_metas(None),
            data: ix::CloseShot {}.data(),
        };
        run(&mut env, &mut rec, "close_shot", &[ix], &keeper, &[]);
    }
    let ix = Instruction {
        program_id: ID,
        accounts: acc::CloseVault { round, vault: vault_pda(&round), rent_payer: keeper.pubkey() }.to_account_metas(None),
        data: ix::CloseVault {}.data(),
    };
    run(&mut env, &mut rec, "close_vault", &[ix], &keeper, &[]);

    // Rent left behind after every close the program allows.
    let leak_round = env.lamports(&round)
        + 2 * env.lamports(&evidence_pda(&round, SnapshotKind::Open))
        + players.iter().map(|p| env.lamports(&entry_pda(&round, &p.pubkey()))).sum::<u64>();

    let out = json!({
        "program_sha256_note": "target/deploy/orbshot.so at measurement time",
        "seats": SEATS,
        "instructions": rec.json(),
        "not_measurable_on_litesvm": ["init_permission (PER permission program)", "seal_and_return_shot (magic program commit+undelegate)"],
        "rent_accounts": rent,
        "rent_left_after_all_closes_lamports": leak_round,
        "rent_left_breakdown": {
            "round": env.lamports(&round),
            "evidence_x2": 2 * env.lamports(&evidence_pda(&round, SnapshotKind::Open)),
            "entries_total": players.iter().map(|p| env.lamports(&entry_pda(&round, &p.pubkey()))).sum::<u64>(),
        },
    });
    let dir = format!("{}/../../target/m00", env!("CARGO_MANIFEST_DIR"));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(format!("{dir}/baseline-cu.json"), serde_json::to_string_pretty(&out).unwrap()).unwrap();
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}

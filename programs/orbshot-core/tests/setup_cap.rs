//! Cluster-aware first-time mining setup (ORB-ENG-004 §4.1/§4.2): the
//! program reads rent from the cluster, reserves only the required amount,
//! enforces the governance-signed ceiling (≤ 8,000,000 lamports) and the
//! admission-signed max_debit, and returns every unused lamport. Run under
//! both observed rent rates: 6,960 lamports/byte (pre-SIMD-0437) and 2,575
//! (current mainnet/devnet, `getMinimumBalanceForRentExemption(0)` = 329,600).
mod common;
use common::*;
use orbshot_core::error::E;
use orbshot_core::state::*;
use orbshot_spec::package::MAX_APPROVED_SETUP_LAMPORTS;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const MINER_LEN: usize = 752;
const CHECKPOINT_FEE: u64 = 10_000;

fn world(lamports_per_byte: u64) -> (H, u64) {
    let mut h = H::new();
    h.set_rent_per_byte(lamports_per_byte);
    h.init_config();
    let k = h.ore_fresh_round();
    let e = h.funded(10 * SOL);
    h.tx(
        &[h.ore_deploy_direct(&e.pubkey(), k, SOL / 100, 1 << 24)],
        &e,
        &[],
    )
    .expect("start ORE countdown");
    h.create_round(1).expect("create_round");
    (h, k)
}

/// Debit the wallet signs for: entry + package + required setup + its new accounts.
fn exact_max_debit(h: &H, extras: u8, setup: u64) -> u64 {
    let mining = if extras > 0 {
        extras as u64 * 10_000_000 + setup + h.rent(WalletMiner::LEN)
    } else {
        0
    };
    ENTRY + h.rent(Entry::LEN) + mining
}

fn join_with(h: &mut H, w: &Keypair, seat: u8, extras: u8, max_debit: u64) -> Out {
    let g = h.grant(1, &w.pubkey(), seat, extras, max_debit, &Pubkey::default());
    let ixs = h.join_ixs(&g, &h.admission.clone());
    h.tx(&ixs, w, &[])
}

fn priced_and_refunded(lamports_per_byte: u64) {
    let (mut h, _) = world(lamports_per_byte);
    let setup = h.rent(MINER_LEN) + CHECKPOINT_FEE + h.rent(0);
    assert_eq!(
        setup,
        (128 + MINER_LEN as u64) * lamports_per_byte + CHECKPOINT_FEE + 128 * lamports_per_byte
    );
    assert!(
        setup <= MAX_APPROVED_SETUP_LAMPORTS,
        "both observed configurations fit the approved ceiling"
    );

    let a = h.funded(10 * SOL);
    let b = h.funded(10 * SOL);
    let (a0, b0) = (h.lamports(&a.pubkey()), h.lamports(&b.pubkey()));
    // The exact quote at this cluster's rent is enough: nothing beyond the required setup is taken.
    let md = exact_max_debit(&h, 2, setup);
    join_with(&mut h, &b, 1, 2, md).expect("join with exactly the required debit");
    let md0 = exact_max_debit(&h, 0, 0);
    join_with(&mut h, &a, 0, 0, md0).expect("market-only join: no setup");
    let e = h.entry(1, &b.pubkey());
    assert_eq!(
        e.setup_cap.get(),
        setup,
        "reserve = actual cluster setup, not the rules ceiling"
    );
    assert_eq!(h.lamports(&auth_pda(&b.pubkey())), 20_000_000 + setup);
    assert_eq!(
        b0 - h.lamports(&b.pubkey()),
        md + 2 * 5_000,
        "debited exactly the signed maximum"
    );
    assert_eq!(h.entry(1, &a.pubkey()).setup_cap.get(), 0);

    // Cancelled before deployment: every reserved lamport (principal + setup + floor) returns.
    h.warp(40, 16);
    h.seal_lobby(1)
        .expect("seal (two players meet the beta minimum)");
    h.warp(200, 61);
    h.cancel_timeout(1)
        .expect("preparation timeout → cancel before any deployment");
    for w in [a.pubkey(), b.pubkey()] {
        h.claim_for(1, &w).expect("refund");
    }
    h.release_unused(1, &b.pubkey()).expect("release");
    assert_eq!(
        h.lamports(&auth_pda(&b.pubkey())),
        0,
        "authority emptied: unused setup returned"
    );
    h.publish_result(1).expect("result");
    h.close_all(1, &[a.pubkey(), b.pubkey()]);
    assert_eq!(a0 - h.lamports(&a.pubkey()), 2 * 5_000);
    assert_eq!(
        b0 - h.lamports(&b.pubkey()),
        2 * 5_000 + h.rent(WalletMiner::LEN),
        "only fees and the persistent WalletMiner record"
    );
}

#[test]
fn setup_priced_from_rent_6960() {
    priced_and_refunded(6_960);
}

#[test]
fn setup_priced_from_rent_2575() {
    priced_and_refunded(2_575);
}

#[test]
fn setup_above_approved_ceiling_is_rejected_and_market_entry_still_works() {
    // 8,000 lamports/byte → 7,040,000 + 10,000 + 1,024,000 = 8,074,000 > 8,000,000.
    let (mut h, _) = world(8_000);
    let setup = h.rent(MINER_LEN) + CHECKPOINT_FEE + h.rent(0);
    assert!(setup > MAX_APPROVED_SETUP_LAMPORTS);
    let w = h.funded(10 * SOL);
    let w0 = h.lamports(&w.pubkey());
    join_with(&mut h, &w, 0, 1, 10 * ENTRY)
        .expect_err(E::SetupCapExceeded, "activation above the approved ceiling");
    assert_eq!(
        w0 - h.lamports(&w.pubkey()),
        2 * 5_000,
        "rejected activation moves no funds (fees only)"
    );
    join_with(&mut h, &w, 0, 0, 10 * ENTRY).expect("market-only join is unaffected");
}

#[test]
fn a_rent_increase_after_quoting_never_raises_the_signed_debit() {
    // Quoted at 2,575/byte, the cluster moves to 6,960/byte before signing lands.
    let (mut h, _) = world(2_575);
    let quoted = exact_max_debit(&h, 1, h.rent(MINER_LEN) + CHECKPOINT_FEE + h.rent(0));
    h.set_rent_per_byte(6_960);
    let w = h.funded(10 * SOL);
    join_with(&mut h, &w, 0, 1, quoted)
        .expect_err(E::MaxDebitExceeded, "higher actual cost needs a new quote");
}

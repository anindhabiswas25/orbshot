//! The program's VRF request encoding equals the MagicBlock library's
//! serializer byte for byte (the library is kept for constants and as the
//! reference; its panicking `expect` path is not linked into the program).
use ephemeral_rollups_pinocchio::vrf::{
    consts::REQUEST_SCOPED_RANDOMNESS_DISCRIMINATOR, types::RequestRandomness,
};
use orbshot_core::cpi::vrf::{encode_request, REQUEST_MAX};
use orbshot_core::ID;
use pinocchio::instruction::InstructionAccount;
use pinocchio::Address;

#[test]
fn vrf_request_wire_format() {
    let a = Address::new_from_array([7; 32]);
    let b = Address::new_from_array([9; 32]);
    for metas in [
        vec![
            InstructionAccount::writable(&a),
            InstructionAccount::readonly(&b),
        ],
        vec![InstructionAccount::writable_signer(&a)],
        vec![],
    ] {
        for tag in [0u8, 17, 255] {
            let seed = [tag ^ 0x5a; 32];
            let mut ours = [0u8; REQUEST_MAX];
            let n = encode_request(&mut ours, &seed, tag, &metas).expect("encode");
            let disc = [tag];
            let req = RequestRandomness {
                high_priority: false,
                caller_seed: seed,
                callback_program_id: &ID,
                callback_discriminator: &disc,
                callback_accounts_metas: &metas,
                callback_args: &[],
            };
            let mut theirs = vec![0u8; req.serialized_size()];
            let m = req
                .serialize_into(&mut theirs, REQUEST_SCOPED_RANDOMNESS_DISCRIMINATOR)
                .unwrap();
            assert_eq!(&ours[..n], &theirs[..m]);
        }
    }
    let mut small = [0u8; 16];
    assert!(
        encode_request(&mut small, &[0; 32], 1, &[]).is_err(),
        "short buffer is an error, not a panic"
    );
}

//! Entrypoint of the deployable `orbshot_core_program.so`. Program ID, logic
//! and tests live in `orbshot-core`; this crate exists only so the program is
//! linked as a cdylib with link-time optimization (a crate that is both
//! `cdylib` and `lib` cannot be LTO'd, which cost ~10 KB of ELF).
#![no_std]

pinocchio::program_entrypoint!(orbshot_core::process);
pinocchio::default_allocator!();
pinocchio::nostd_panic_handler!();

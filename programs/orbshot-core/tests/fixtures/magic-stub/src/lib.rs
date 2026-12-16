#![no_std]
use pinocchio::{AccountView, Address, ProgramResult};
pinocchio::program_entrypoint!(process);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();
fn process(_: &Address, _: &mut [AccountView], _: &[u8]) -> ProgramResult {
    Ok(())
}

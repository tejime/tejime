use solana_program::{account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, log::sol_log_data, pubkey::Pubkey};

entrypoint!(process);

fn process(_program_id: &Pubkey, _accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    sol_log_data(&[data]);
    Ok(())
}

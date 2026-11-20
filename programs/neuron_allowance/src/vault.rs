use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface,
    TransferChecked,
};

use crate::{constants::ALLOWANCE_SEED, state::Allowance};

/// Move `amount` out of the allowance vault, signed by the allowance PDA.
pub fn transfer_out<'info>(
    allowance: &Account<'info, Allowance>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    destination: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    token_program: &Interface<'info, TokenInterface>,
    amount: u64,
) -> Result<()> {
    let bump = [allowance.bump];
    let seeds: &[&[u8]] = &[
        ALLOWANCE_SEED,
        allowance.owner.as_ref(),
        allowance.agent_id.as_ref(),
        &bump,
    ];
    transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: destination.to_account_info(),
                authority: allowance.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        mint.decimals,
    )
}

/// Close the (empty) vault and send its rent to `rent_destination`.
pub fn close_vault<'info>(
    allowance: &Account<'info, Allowance>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    rent_destination: &AccountInfo<'info>,
    token_program: &Interface<'info, TokenInterface>,
) -> Result<()> {
    let bump = [allowance.bump];
    let seeds: &[&[u8]] = &[
        ALLOWANCE_SEED,
        allowance.owner.as_ref(),
        allowance.agent_id.as_ref(),
        &bump,
    ];
    close_account(CpiContext::new_with_signer(
        token_program.to_account_info(),
        CloseAccount {
            account: vault.to_account_info(),
            destination: rent_destination.clone(),
            authority: allowance.to_account_info(),
        },
        &[seeds],
    ))
}

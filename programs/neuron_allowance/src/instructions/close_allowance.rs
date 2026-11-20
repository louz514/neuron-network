//! "Fire the assistant": return the balance, close the vault and the allowance.
//! Payees and pending requests must be cleared first so that re-creating an
//! allowance with the same id can never inherit an old allowlist or request.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{error::NeuronError, events::AllowanceClosed, state::Allowance, vault};

#[event_cpi]
#[derive(Accounts)]
pub struct CloseAllowance<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        has_one = owner,
        has_one = mint,
        has_one = vault,
        close = owner,
        constraint = allowance.pending_requests == 0 @ NeuronError::PendingRequests,
        constraint = allowance.payee_count == 0 @ NeuronError::PayeesRemaining
    )]
    pub allowance: Account<'info, Allowance>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    /// Receives whatever is left in the vault.
    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program,
        constraint = destination.key() != vault.key() @ NeuronError::DestinationIsVault
    )]
    pub destination: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<CloseAllowance>) -> Result<()> {
    let returned_amount = ctx.accounts.vault.amount;
    if returned_amount > 0 {
        vault::transfer_out(
            &ctx.accounts.allowance,
            &ctx.accounts.vault,
            &ctx.accounts.destination,
            &ctx.accounts.mint,
            &ctx.accounts.token_program,
            returned_amount,
        )?;
    }
    vault::close_vault(
        &ctx.accounts.allowance,
        &ctx.accounts.vault,
        &ctx.accounts.owner.to_account_info(),
        &ctx.accounts.token_program,
    )?;

    emit_cpi!(AllowanceClosed {
        allowance: ctx.accounts.allowance.key(),
        returned_amount,
    });
    Ok(())
}

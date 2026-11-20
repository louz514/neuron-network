//! Owner cashes out some or all of the vault.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{error::NeuronError, events::Withdrawn, state::Allowance, vault};

#[event_cpi]
#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,

    #[account(has_one = owner, has_one = mint, has_one = vault)]
    pub allowance: Account<'info, Allowance>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program,
        constraint = destination.key() != vault.key() @ NeuronError::DestinationIsVault
    )]
    pub destination: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, NeuronError::ZeroAmount);

    vault::transfer_out(
        &ctx.accounts.allowance,
        &ctx.accounts.vault,
        &ctx.accounts.destination,
        &ctx.accounts.mint,
        &ctx.accounts.token_program,
        amount,
    )?;

    emit_cpi!(Withdrawn {
        allowance: ctx.accounts.allowance.key(),
        destination: ctx.accounts.destination.key(),
        amount,
    });
    Ok(())
}

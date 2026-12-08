//! The assistant pays on its own, strictly inside the owner's rules.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{
    error::NeuronError,
    events::Spent,
    lookalike,
    state::{Allowance, PayeeEntry},
    vault,
};

#[event_cpi]
#[derive(Accounts)]
pub struct Spend<'info> {
    /// The assistant's session key. Only signs; a relayer can pay the fee.
    pub agent: Signer<'info>,

    #[account(mut, has_one = agent, has_one = mint, has_one = vault)]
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

    /// Required when the allowance restricts payees: the allowlist entry for
    /// the destination's owner.
    pub payee_entry: Option<Account<'info, PayeeEntry>>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<Spend>, amount: u64, memo: [u8; 32]) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let allowance_key = ctx.accounts.allowance.key();
    let payee_wallet = ctx.accounts.destination.owner;

    let (spent_in_period, period_start) = {
        let allowance = &mut ctx.accounts.allowance;
        require!(!allowance.paused, NeuronError::Paused);
        require!(amount > 0, NeuronError::ZeroAmount);
        require!(
            amount <= allowance.approval_threshold,
            NeuronError::NeedsApproval
        );
        lookalike::refuse_lookalike(&allowance.payee_marks, &payee_wallet)?;

        allowance.roll_period(now);
        let new_spent = allowance
            .spent_in_period
            .checked_add(amount)
            .ok_or(NeuronError::Overflow)?;
        require!(
            new_spent <= allowance.period_limit,
            NeuronError::OverPeriodLimit
        );

        if allowance.restrict_payees {
            let entry = ctx
                .accounts
                .payee_entry
                .as_ref()
                .ok_or(NeuronError::PayeeNotAllowed)?;
            require_keys_eq!(entry.allowance, allowance_key, NeuronError::PayeeNotAllowed);
            require_keys_eq!(entry.payee, payee_wallet, NeuronError::PayeeNotAllowed);
        }

        allowance.spent_in_period = new_spent;
        (allowance.spent_in_period, allowance.period_start)
    };

    vault::transfer_out(
        &ctx.accounts.allowance,
        &ctx.accounts.vault,
        &ctx.accounts.destination,
        &ctx.accounts.mint,
        &ctx.accounts.token_program,
        amount,
    )?;

    emit_cpi!(Spent {
        allowance: allowance_key,
        destination: ctx.accounts.destination.key(),
        amount,
        memo,
        request_id: None,
        spent_in_period,
        period_start,
    });
    Ok(())
}

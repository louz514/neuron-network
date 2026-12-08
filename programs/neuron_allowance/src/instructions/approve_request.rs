//! Owner taps "Yes". The payment goes out and the request closes.
//! Approved payments don't use up the assistant's autonomous allowance.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::{
    error::NeuronError,
    events::Spent,
    state::{Allowance, RequestStatus, SpendRequest},
    vault,
};

#[event_cpi]
#[derive(Accounts)]
pub struct ApproveRequest<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner, has_one = mint, has_one = vault)]
    pub allowance: Account<'info, Allowance>,

    #[account(
        mut,
        has_one = allowance,
        has_one = destination,
        close = rent_refund,
        constraint = request.status == RequestStatus::Waiting @ NeuronError::StillJudging,
        constraint = request.agent == allowance.agent @ NeuronError::StaleRequest
    )]
    pub request: Account<'info, SpendRequest>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    /// Must still belong to the wallet the owner was shown when the request was made.
    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program,
        constraint = destination.owner == request.destination_owner @ NeuronError::DestinationOwnerChanged
    )]
    pub destination: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: receives the request's rent; must be whoever paid it.
    #[account(mut, address = request.payer)]
    pub rent_refund: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<ApproveRequest>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let amount = ctx.accounts.request.amount;
    let request_id = ctx.accounts.request.id;
    let memo = ctx.accounts.request.memo;

    let (spent_in_period, period_start) = {
        let allowance = &mut ctx.accounts.allowance;
        allowance.roll_period(now);
        allowance.pending_requests = allowance.pending_requests.saturating_sub(1);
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
        allowance: ctx.accounts.allowance.key(),
        destination: ctx.accounts.destination.key(),
        amount,
        memo,
        request_id: Some(request_id),
        spent_in_period,
        period_start,
    });
    Ok(())
}

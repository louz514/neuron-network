//! Owner taps "No", or the assistant withdraws its own request.

use anchor_lang::prelude::*;

use crate::{
    error::NeuronError,
    events::RequestCancelled,
    state::{Allowance, RequestStatus, SpendRequest},
};

#[event_cpi]
#[derive(Accounts)]
pub struct CancelRequest<'info> {
    pub signer: Signer<'info>,

    #[account(
        mut,
        constraint = signer.key() == allowance.owner || signer.key() == allowance.agent
            @ NeuronError::Unauthorized
    )]
    pub allowance: Account<'info, Allowance>,

    #[account(
        mut,
        has_one = allowance,
        close = rent_refund,
        constraint = request.status == RequestStatus::Waiting @ NeuronError::StillJudging
    )]
    pub request: Account<'info, SpendRequest>,

    /// CHECK: receives the request's rent; must be whoever paid it.
    #[account(mut, address = request.payer)]
    pub rent_refund: UncheckedAccount<'info>,
}

pub fn handler(ctx: Context<CancelRequest>) -> Result<()> {
    let allowance = &mut ctx.accounts.allowance;
    allowance.pending_requests = allowance.pending_requests.saturating_sub(1);

    emit_cpi!(RequestCancelled {
        allowance: allowance.key(),
        request_id: ctx.accounts.request.id,
        cancelled_by: ctx.accounts.signer.key(),
    });
    Ok(())
}

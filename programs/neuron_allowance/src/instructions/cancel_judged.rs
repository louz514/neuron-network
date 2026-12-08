//! The owner or the assistant withdraws a request that is still with the judge (nobody
//! ran its steps, say). The session is closed with it and both rents go back.

use anchor_lang::prelude::*;

use crate::{
    error::NeuronError,
    events::RequestCancelled,
    judge::{self, LLM_PROGRAM},
    state::{Allowance, RequestStatus, SpendRequest},
};

#[event_cpi]
#[derive(Accounts)]
pub struct CancelJudged<'info> {
    pub signer: Signer<'info>,

    #[account(
        mut,
        constraint = signer.key() == allowance.owner || signer.key() == allowance.agent
            @ NeuronError::Unauthorized
    )]
    pub allowance: Box<Account<'info, Allowance>>,

    #[account(
        mut,
        has_one = allowance,
        has_one = session @ NeuronError::WrongSession,
        close = rent_refund,
        constraint = request.status == RequestStatus::Judging @ NeuronError::NotJudging
    )]
    pub request: Box<Account<'info, SpendRequest>>,

    /// The session this allowance started for the request. Only its authority, this
    /// allowance, can close it.
    /// CHECK: the model program checks the authority when it closes the session.
    #[account(mut, owner = LLM_PROGRAM @ NeuronError::WrongSession)]
    pub session: UncheckedAccount<'info>,

    /// CHECK: receives both rents; must be whoever paid for the request.
    #[account(mut, address = request.payer)]
    pub rent_refund: UncheckedAccount<'info>,

    /// CHECK: the model program.
    #[account(address = LLM_PROGRAM)]
    pub llm_program: UncheckedAccount<'info>,
}

pub fn handler(ctx: Context<CancelJudged>) -> Result<()> {
    judge::close(
        &ctx.accounts.allowance,
        &ctx.accounts.session,
        &ctx.accounts.rent_refund,
    )?;

    let allowance = &mut ctx.accounts.allowance;
    allowance.pending_requests = allowance.pending_requests.saturating_sub(1);

    emit_cpi!(RequestCancelled {
        allowance: allowance.key(),
        request_id: ctx.accounts.request.id,
        cancelled_by: ctx.accounts.signer.key(),
    });
    Ok(())
}

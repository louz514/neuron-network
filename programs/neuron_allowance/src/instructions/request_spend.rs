//! "Ask me first": the assistant asks for a payment outside its rules.
//! Rules aren't checked here; the owner reviews payee, amount and memo. An allowance with
//! a judge takes requests through `ask_judge` instead, so the owner sees what it said.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;

use crate::{
    constants::{MAX_PENDING_REQUESTS, REQUEST_SEED},
    error::NeuronError,
    events::SpendRequested,
    lookalike,
    state::{Allowance, Held, JudgeVerdict, RequestStatus, SpendRequest},
};

#[event_cpi]
#[derive(Accounts)]
pub struct RequestSpend<'info> {
    pub agent: Signer<'info>,

    /// Pays rent for the request account (the assistant or a relayer).
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(mut, has_one = agent)]
    pub allowance: Account<'info, Allowance>,

    #[account(
        constraint = destination.mint == allowance.mint @ NeuronError::MintMismatch,
        constraint = destination.key() != allowance.vault @ NeuronError::DestinationIsVault
    )]
    pub destination: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init,
        payer = payer,
        space = 8 + SpendRequest::INIT_SPACE,
        seeds = [REQUEST_SEED, allowance.key().as_ref(), allowance.request_count.to_le_bytes().as_ref()],
        bump
    )]
    pub request: Account<'info, SpendRequest>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RequestSpend>, amount: u64, memo: [u8; 32]) -> Result<()> {
    require!(!ctx.accounts.allowance.paused, NeuronError::Paused);
    require!(amount > 0, NeuronError::ZeroAmount);
    require!(
        ctx.accounts.allowance.pending_requests < MAX_PENDING_REQUESTS,
        NeuronError::TooManyPendingRequests
    );
    require!(
        !ctx.accounts.allowance.has_judge(),
        NeuronError::JudgeRequired
    );
    let now = Clock::get()?.unix_timestamp;
    let allowance_key = ctx.accounts.allowance.key();
    let destination_owner = ctx.accounts.destination.owner;
    lookalike::refuse_lookalike(&ctx.accounts.allowance.payee_marks, &destination_owner)?;
    let agent = ctx.accounts.agent.key();

    let allowance = &mut ctx.accounts.allowance;
    let id = allowance.request_count;
    allowance.request_count = id.checked_add(1).ok_or(NeuronError::Overflow)?;
    allowance.pending_requests = allowance
        .pending_requests
        .checked_add(1)
        .ok_or(NeuronError::Overflow)?;

    let request = &mut ctx.accounts.request;
    request.allowance = allowance_key;
    request.id = id;
    request.destination = ctx.accounts.destination.key();
    request.destination_owner = destination_owner;
    request.agent = agent;
    request.amount = amount;
    request.memo = memo;
    request.payer = ctx.accounts.payer.key();
    request.created_at = now;
    request.bump = ctx.bumps.request;
    request.status = RequestStatus::Waiting;
    request.verdict = JudgeVerdict::None;
    request.held = Held::None;
    request.session = Pubkey::default();
    request.judge = Pubkey::default();
    request.threshold = allowance.approval_threshold;
    request.payee_known = false;
    request.category = 0;
    request.prompt_len = 0;
    request.prompt_fingerprint = [0; 32];

    emit_cpi!(SpendRequested {
        allowance: allowance_key,
        request_id: id,
        destination: request.destination,
        destination_owner,
        amount,
        memo,
    });
    Ok(())
}

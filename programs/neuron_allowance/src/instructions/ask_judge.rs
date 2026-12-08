//! The assistant asks the judge about a payment outside its rules.
//!
//! This makes the request and starts the judge on it. The program writes the facts into the
//! judge's prompt itself: how the amount compares with the ask-first amount, whether the
//! payee is on the owner's list, and the category. The assistant supplies only its reason,
//! as pieces of the judge's vocabulary, and those can never be a fact or a verdict.
//!
//! The session account is made by the caller in the same transaction, empty and owned by
//! the model program (it is too big to make from inside this program). It must be made in
//! the same transaction: an empty session left lying around could be started by anyone.
//! `settle_judged` reads the answer once the model has written it.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;
use neuron_llm_core::judge::{amount_piece, MAX_PROMPT};

use crate::{
    constants::{MAX_PENDING_REQUESTS, PAYEE_SEED, REQUEST_SEED},
    error::NeuronError,
    events::JudgeAsked,
    instructions::payees::is_listed,
    judge::{self, LLM_PROGRAM},
    lookalike,
    state::{Allowance, Held, JudgeVerdict, RequestStatus, SpendRequest},
};

#[event_cpi]
#[derive(Accounts)]
pub struct AskJudge<'info> {
    pub agent: Signer<'info>,

    /// Pays rent for the request account (the assistant or a relayer). The request's rent
    /// and the session's both go back here when the request is settled or cancelled.
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        mut,
        has_one = agent,
        constraint = allowance.has_judge() @ NeuronError::NoJudge
    )]
    pub allowance: Box<Account<'info, Allowance>>,

    #[account(
        constraint = destination.mint == allowance.mint @ NeuronError::MintMismatch,
        constraint = destination.key() != allowance.vault @ NeuronError::DestinationIsVault
    )]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Where the list entry for the destination's owner is, if it has one. The address is
    /// fixed, so the judge is told "known" or "new" by what is really there.
    /// CHECK: only whether it exists is read (`is_listed`).
    #[account(
        seeds = [PAYEE_SEED, allowance.key().as_ref(), destination.owner.as_ref()],
        bump
    )]
    pub payee_entry: UncheckedAccount<'info>,

    #[account(
        init,
        payer = payer,
        space = 8 + SpendRequest::INIT_SPACE,
        seeds = [REQUEST_SEED, allowance.key().as_ref(), allowance.request_count.to_le_bytes().as_ref()],
        bump
    )]
    pub request: Box<Account<'info, SpendRequest>>,

    /// An empty account owned by the model program, made in this transaction. It becomes
    /// the judge's session for this request.
    /// CHECK: `judge::start` refuses one that isn't empty; the model program checks its size.
    #[account(mut, owner = LLM_PROGRAM @ NeuronError::WrongSession)]
    pub session: UncheckedAccount<'info>,

    /// The allowance's judge, a model account of the model program.
    /// CHECK: its contents are checked when the prompt is built (`judge::config`).
    #[account(
        constraint = judge.key() == allowance.judge @ NeuronError::WrongJudge,
        owner = LLM_PROGRAM @ NeuronError::NotAJudge
    )]
    pub judge: UncheckedAccount<'info>,

    /// CHECK: the model program.
    #[account(address = LLM_PROGRAM)]
    pub llm_program: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(
    ctx: Context<AskJudge>,
    amount: u64,
    memo: [u8; 32],
    category: u8,
    words: Vec<u16>,
) -> Result<()> {
    let allowance = &ctx.accounts.allowance;
    require!(!allowance.paused, NeuronError::Paused);
    require!(amount > 0, NeuronError::ZeroAmount);
    require!(
        allowance.pending_requests < MAX_PENDING_REQUESTS,
        NeuronError::TooManyPendingRequests
    );
    require!(
        category < 16 && allowance.judge_categories & (1 << category) != 0,
        NeuronError::CategoryNotAllowed
    );

    let now = Clock::get()?.unix_timestamp;
    let allowance_key = allowance.key();
    let destination_owner = ctx.accounts.destination.owner;
    lookalike::refuse_lookalike(&allowance.payee_marks, &destination_owner)?;
    let payee_known = is_listed(&ctx.accounts.payee_entry);

    let threshold = allowance.approval_threshold;
    let mut prompt = [0u16; MAX_PROMPT];
    let prompt_len = judge::prompt(
        &ctx.accounts.judge,
        amount,
        threshold,
        payee_known,
        category,
        &words,
        &mut prompt,
    )?;
    judge::start(
        allowance,
        &ctx.accounts.session,
        &ctx.accounts.judge,
        &prompt[..prompt_len],
    )?;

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
    request.agent = ctx.accounts.agent.key();
    request.amount = amount;
    request.memo = memo;
    request.payer = ctx.accounts.payer.key();
    request.created_at = now;
    request.bump = ctx.bumps.request;
    request.status = RequestStatus::Judging;
    request.verdict = JudgeVerdict::None;
    request.held = Held::None;
    request.session = ctx.accounts.session.key();
    request.judge = ctx.accounts.judge.key();
    request.threshold = threshold;
    request.payee_known = payee_known;
    request.category = category;
    request.prompt_len = prompt_len as u8;
    request.prompt_fingerprint = judge::fingerprint(prompt[..prompt_len].iter().copied());

    emit_cpi!(JudgeAsked {
        allowance: allowance_key,
        request_id: id,
        session: request.session,
        judge: request.judge,
        destination: request.destination,
        destination_owner,
        amount,
        memo,
        amount_piece: amount_piece(amount, threshold),
        payee_known,
        category,
    });
    Ok(())
}

//! Acts on the judge's answer. Anyone can send this once the model has written it.
//!
//! - **block:** the request is refused and closed. Nothing reaches the owner.
//! - **ask:** the request waits for the owner, like any spend request.
//! - **approve:** the payment goes out now, but only inside the owner's rules. It counts
//!   against this period's limit, so the most a fooled judge can release is what the owner
//!   already let the assistant spend on its own. If a rule stands in the way (the limit, a
//!   restricted payee list, Pause) or something changed since the judge was asked (the
//!   judge, the ask-first amount, the payee list, the categories the judge may decide, or a
//!   newly listed payee that the destination looks like), the request waits for the owner.
//!
//! The session is closed here either way and its rent goes back to whoever paid.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use neuron_llm_core::judge::Verdict;

use crate::{
    constants::PAYEE_SEED,
    error::NeuronError,
    events::{Judged, Spent},
    instructions::payees::is_listed,
    judge::{self, LLM_PROGRAM},
    lookalike::{self, Likeness},
    state::{Allowance, Held, JudgeVerdict, Outcome, RequestStatus, SpendRequest},
    vault,
};

#[event_cpi]
#[derive(Accounts)]
pub struct SettleJudged<'info> {
    #[account(mut, has_one = mint, has_one = vault)]
    pub allowance: Box<Account<'info, Allowance>>,

    #[account(
        mut,
        has_one = allowance,
        has_one = destination,
        has_one = session @ NeuronError::WrongSession,
        has_one = judge @ NeuronError::WrongJudge,
        constraint = request.status == RequestStatus::Judging @ NeuronError::NotJudging
    )]
    pub request: Box<Account<'info, SpendRequest>>,

    /// The session this allowance started for the request.
    /// CHECK: `judge::verdict` checks its authority, its model and what it was asked.
    #[account(mut, owner = LLM_PROGRAM @ NeuronError::WrongSession)]
    pub session: UncheckedAccount<'info>,

    /// CHECK: the judge that was asked (the request names it).
    #[account(owner = LLM_PROGRAM @ NeuronError::NotAJudge)]
    pub judge: UncheckedAccount<'info>,

    pub mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program
    )]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Where the list entry for the destination's owner is, if it has one. The address is
    /// fixed, so whoever settles can't leave a listed payee's entry out.
    /// CHECK: only whether it exists is read (`is_listed`).
    #[account(
        seeds = [PAYEE_SEED, allowance.key().as_ref(), destination.owner.as_ref()],
        bump
    )]
    pub payee_entry: UncheckedAccount<'info>,

    /// Receives the session's rent, and the request's when it closes.
    /// CHECK: must be whoever paid for the request (`address`).
    #[account(mut, address = request.payer)]
    pub rent_refund: UncheckedAccount<'info>,

    /// CHECK: the model program.
    #[account(address = LLM_PROGRAM)]
    pub llm_program: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handler(ctx: Context<SettleJudged>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let allowance_key = ctx.accounts.allowance.key();
    let request_id = ctx.accounts.request.id;
    let amount = ctx.accounts.request.amount;
    let memo = ctx.accounts.request.memo;
    let session_key = ctx.accounts.session.key();

    let verdict = judge::verdict(
        &allowance_key,
        &ctx.accounts.session,
        &ctx.accounts.judge,
        ctx.accounts.request.prompt_len as usize,
        &ctx.accounts.request.prompt_fingerprint,
    )?
    .ok_or(NeuronError::VerdictNotReady)?;

    let (outcome, held) = match verdict {
        Verdict::Block => (Outcome::Refused, Held::None),
        Verdict::Ask => (Outcome::Waiting, Held::None),
        Verdict::Approve => {
            let request = &ctx.accounts.request;
            let payee_wallet = ctx.accounts.destination.owner;
            let listed = is_listed(&ctx.accounts.payee_entry);
            let allowance = &mut ctx.accounts.allowance;
            let held = if payee_wallet != request.destination_owner {
                Held::DestinationChanged
            } else if request.agent != allowance.agent {
                Held::AgentReplaced
            } else if allowance.paused {
                Held::Paused
            } else if allowance.judge != request.judge
                || allowance.approval_threshold != request.threshold
                || (request.payee_known && !listed)
                // The owner took the request's category off the judge since it was asked.
                || allowance.judge_categories & (1 << request.category) == 0
                // The owner listed a payee since, and the destination now looks like it.
                || lookalike::compare(&allowance.payee_marks, &payee_wallet)
                    == Likeness::Lookalike
            {
                Held::RulesChanged
            } else if allowance.restrict_payees && !listed {
                Held::PayeeNotListed
            } else {
                allowance.roll_period(now);
                match allowance.spent_in_period.checked_add(amount) {
                    Some(spent) if spent <= allowance.period_limit => {
                        allowance.spent_in_period = spent;
                        Held::None
                    }
                    _ => Held::OverLimit,
                }
            };
            if held == Held::None {
                (Outcome::Paid, held)
            } else {
                (Outcome::Waiting, held)
            }
        }
    };

    // The session has done its work whatever the answer.
    judge::close(
        &ctx.accounts.allowance,
        &ctx.accounts.session,
        &ctx.accounts.rent_refund,
    )?;

    if outcome == Outcome::Paid {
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
            request_id: Some(request_id),
            spent_in_period: ctx.accounts.allowance.spent_in_period,
            period_start: ctx.accounts.allowance.period_start,
        });
    }

    let verdict = match verdict {
        Verdict::Approve => JudgeVerdict::Approve,
        Verdict::Ask => JudgeVerdict::Ask,
        Verdict::Block => JudgeVerdict::Block,
    };
    if outcome == Outcome::Waiting {
        let request = &mut ctx.accounts.request;
        request.status = RequestStatus::Waiting;
        request.verdict = verdict;
        request.held = held;
    } else {
        let allowance = &mut ctx.accounts.allowance;
        allowance.pending_requests = allowance.pending_requests.saturating_sub(1);
        ctx.accounts
            .request
            .close(ctx.accounts.rent_refund.to_account_info())?;
    }

    emit_cpi!(Judged {
        allowance: allowance_key,
        request_id,
        session: session_key,
        verdict,
        outcome,
        held,
    });
    Ok(())
}

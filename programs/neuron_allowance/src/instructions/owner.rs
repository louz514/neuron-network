//! Owner controls: edit the rules, rotate the assistant's key, and the Pause button.

use anchor_lang::prelude::*;

use crate::{
    events::{AgentChanged, JudgeChanged, PauseChanged, RulesUpdated},
    state::{Allowance, AllowanceRules},
};

#[event_cpi]
#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner)]
    pub allowance: Account<'info, Allowance>,
}

/// Spend already made this period still counts after the rules change, including
/// when the period length changes (see `Allowance::apply_rules`).
pub fn update_rules_handler(ctx: Context<OwnerOnly>, rules: AllowanceRules) -> Result<()> {
    rules.validate()?;
    let now = Clock::get()?.unix_timestamp;
    let allowance = &mut ctx.accounts.allowance;
    allowance.apply_rules(&rules, now);

    emit_cpi!(RulesUpdated {
        allowance: allowance.key(),
        period_limit: rules.period_limit,
        period_seconds: rules.period_seconds,
        approval_threshold: rules.approval_threshold,
        restrict_payees: rules.restrict_payees,
    });
    Ok(())
}

/// Rotating the session key revokes the old one immediately.
pub fn set_agent_handler(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
    let allowance = &mut ctx.accounts.allowance;
    let old_agent = allowance.agent;
    allowance.agent = agent;

    emit_cpi!(AgentChanged {
        allowance: allowance.key(),
        old_agent,
        new_agent: agent,
    });
    Ok(())
}

pub fn set_paused_handler(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
    let allowance = &mut ctx.accounts.allowance;
    allowance.paused = paused;

    emit_cpi!(PauseChanged {
        allowance: allowance.key(),
        paused,
    });
    Ok(())
}

/// Chooses the judge the assistant asks about payments outside its rules, and the
/// categories it may ask about. The default key turns the judge off. A request already
/// with the old judge can no longer be paid on that judge's word: it goes to the owner.
pub fn set_judge_handler(ctx: Context<OwnerOnly>, judge: Pubkey, categories: u16) -> Result<()> {
    let allowance = &mut ctx.accounts.allowance;
    allowance.judge = judge;
    allowance.judge_categories = categories;

    emit_cpi!(JudgeChanged {
        allowance: allowance.key(),
        judge,
        categories,
    });
    Ok(())
}

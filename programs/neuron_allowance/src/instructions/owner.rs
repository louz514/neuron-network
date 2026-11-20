//! Owner controls: edit the rules, rotate the assistant's key, and the Pause button.

use anchor_lang::prelude::*;

use crate::{
    events::{AgentChanged, PauseChanged, RulesUpdated},
    state::{Allowance, AllowanceRules},
};

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner)]
    pub allowance: Account<'info, Allowance>,
}

/// Spend already made this period still counts after the rules change.
pub fn update_rules_handler(ctx: Context<OwnerOnly>, rules: AllowanceRules) -> Result<()> {
    rules.validate()?;
    let allowance = &mut ctx.accounts.allowance;
    allowance.apply_rules(&rules);

    emit!(RulesUpdated {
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

    emit!(AgentChanged {
        allowance: allowance.key(),
        old_agent,
        new_agent: agent,
    });
    Ok(())
}

pub fn set_paused_handler(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
    let allowance = &mut ctx.accounts.allowance;
    allowance.paused = paused;

    emit!(PauseChanged {
        allowance: allowance.key(),
        paused,
    });
    Ok(())
}

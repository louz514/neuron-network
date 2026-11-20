use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{Mint, TokenAccount, TokenInterface},
};

use crate::{
    constants::ALLOWANCE_SEED,
    events::AllowanceCreated,
    state::{Allowance, AllowanceRules},
};

#[derive(Accounts)]
#[instruction(agent_id: [u8; 32])]
pub struct CreateAllowance<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        init,
        payer = owner,
        space = 8 + Allowance::INIT_SPACE,
        seeds = [ALLOWANCE_SEED, owner.key().as_ref(), agent_id.as_ref()],
        bump
    )]
    pub allowance: Account<'info, Allowance>,

    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        init,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = allowance,
        associated_token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(
    ctx: Context<CreateAllowance>,
    agent_id: [u8; 32],
    agent: Pubkey,
    rules: AllowanceRules,
) -> Result<()> {
    rules.validate()?;
    let now = Clock::get()?.unix_timestamp;

    let allowance = &mut ctx.accounts.allowance;
    allowance.owner = ctx.accounts.owner.key();
    allowance.agent = agent;
    allowance.agent_id = agent_id;
    allowance.mint = ctx.accounts.mint.key();
    allowance.vault = ctx.accounts.vault.key();
    allowance.apply_rules(&rules);
    allowance.period_start = now;
    allowance.spent_in_period = 0;
    allowance.paused = false;
    allowance.request_count = 0;
    allowance.pending_requests = 0;
    allowance.payee_count = 0;
    allowance.bump = ctx.bumps.allowance;

    emit!(AllowanceCreated {
        allowance: allowance.key(),
        owner: allowance.owner,
        agent,
        agent_id,
        mint: allowance.mint,
        vault: allowance.vault,
    });
    Ok(())
}

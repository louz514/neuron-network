use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{Mint, TokenAccount, TokenInterface},
};

use crate::{
    constants::ALLOWANCE_SEED,
    error::NeuronError,
    events::AllowanceCreated,
    state::{Allowance, AllowanceRules},
};

#[event_cpi]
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

    /// Classic SPL Token mints only (USDC is one). Token-2022 extensions such as
    /// transfer hooks, transfer fees or a permanent delegate would lock the vault,
    /// misreport amounts, or let the issuer move funds outside the rules.
    #[account(
        mint::token_program = token_program,
        constraint = *mint.to_account_info().owner == anchor_spl::token::ID @ NeuronError::UnsupportedMint
    )]
    pub mint: InterfaceAccount<'info, Mint>,

    /// `init_if_needed`: anyone can create an ATA for any owner, so with a plain
    /// `init` an attacker could block this allowance by pre-creating its vault.
    /// Anchor still checks the mint, authority and token program of an existing one.
    #[account(
        init_if_needed,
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
    allowance.apply_rules(&rules, now);
    allowance.period_start = now;
    allowance.spent_in_period = 0;
    allowance.paused = false;
    allowance.request_count = 0;
    allowance.pending_requests = 0;
    allowance.payee_count = 0;
    allowance.bump = ctx.bumps.allowance;
    allowance.judge = Pubkey::default();
    allowance.judge_categories = 0;
    allowance.payee_marks = Vec::new();

    emit_cpi!(AllowanceCreated {
        allowance: allowance.key(),
        owner: allowance.owner,
        agent,
        agent_id,
        mint: allowance.mint,
        vault: allowance.vault,
    });
    Ok(())
}

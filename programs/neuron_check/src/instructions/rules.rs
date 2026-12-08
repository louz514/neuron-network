//! Making and changing a wallet's rules.
//!
//! Only the rules' authority changes them, and never inside a checked transaction: a
//! transaction that could raise its own limit would check nothing.

use anchor_lang::prelude::*;

use crate::{
    constants::{MAX_CONTACTS, MAX_TOKENS, RULES_SEED},
    error::CheckError,
    events::RulesChanged,
    marks,
    state::{TokenLimit, WalletRules},
};

fn changed(rules: &WalletRules) {
    emit!(RulesChanged {
        wallet: rules.wallet,
        authority: rules.authority,
        period_seconds: rules.period_seconds,
        sol_limit: rules.sol_limit,
        tokens: rules.tokens.len() as u8,
        contacts: rules.contacts.len() as u8,
    });
}

#[derive(Accounts)]
pub struct InitRules<'info> {
    /// The wallet the rules are for.
    pub wallet: Signer<'info>,

    /// Pays the rules account's rent (the wallet itself, or anyone for it).
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(
        init,
        payer = payer,
        space = 8 + WalletRules::INIT_SPACE,
        seeds = [RULES_SEED, wallet.key().as_ref()],
        bump
    )]
    pub rules: Account<'info, WalletRules>,

    pub system_program: Program<'info, System>,
}

pub fn init_handler(
    ctx: Context<InitRules>,
    authority: Pubkey,
    period_seconds: i64,
    sol_limit: u64,
) -> Result<()> {
    require!(period_seconds > 0, CheckError::InvalidPeriod);
    let rules = &mut ctx.accounts.rules;
    rules.wallet = ctx.accounts.wallet.key();
    rules.authority = authority;
    rules.period_seconds = period_seconds;
    rules.period_start = Clock::get()?.unix_timestamp;
    rules.sol_limit = sol_limit;
    rules.sol_spent = 0;
    rules.tokens = Vec::new();
    rules.contacts = Vec::new();
    rules.open = false;
    rules.lamports_before = 0;
    rules.watched = Vec::new();
    rules.passed = 0;
    rules.bump = ctx.bumps.rules;
    changed(rules);
    Ok(())
}

#[derive(Accounts)]
pub struct ChangeRules<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        has_one = authority,
        constraint = !rules.open @ CheckError::RulesLocked
    )]
    pub rules: Account<'info, WalletRules>,
}

/// The period's length and how much SOL may leave in one. What was already spent this
/// period stays spent.
pub fn set_limits_handler(
    ctx: Context<ChangeRules>,
    period_seconds: i64,
    sol_limit: u64,
) -> Result<()> {
    require!(period_seconds > 0, CheckError::InvalidPeriod);
    let rules = &mut ctx.accounts.rules;
    rules.roll_period(Clock::get()?.unix_timestamp);
    rules.period_seconds = period_seconds;
    rules.sol_limit = sol_limit;
    changed(rules);
    Ok(())
}

/// How much of a token may leave in a period. `None` takes the token off the list, and
/// then none of it can leave in a checked transaction.
pub fn set_token_limit_handler(
    ctx: Context<ChangeRules>,
    mint: Pubkey,
    limit: Option<u64>,
) -> Result<()> {
    let rules = &mut ctx.accounts.rules;
    rules.roll_period(Clock::get()?.unix_timestamp);
    let at = rules.tokens.iter().position(|t| t.mint == mint);
    match (at, limit) {
        (Some(at), Some(limit)) => rules.tokens[at].limit = limit,
        (Some(at), None) => {
            rules.tokens.remove(at);
        }
        (None, Some(limit)) => {
            require!(
                rules.tokens.len() < MAX_TOKENS as usize,
                CheckError::TooManyTokens
            );
            rules.tokens.push(TokenLimit {
                mint,
                limit,
                spent: 0,
            });
        }
        (None, None) => {}
    }
    changed(rules);
    Ok(())
}

pub fn add_contact_handler(ctx: Context<ChangeRules>, contact: Pubkey) -> Result<()> {
    let rules = &mut ctx.accounts.rules;
    let mark = marks::mark(&contact);
    if !rules.contacts.contains(&mark) {
        require!(
            rules.contacts.len() < MAX_CONTACTS as usize,
            CheckError::TooManyContacts
        );
        rules.contacts.push(mark);
    }
    changed(rules);
    Ok(())
}

pub fn remove_contact_handler(ctx: Context<ChangeRules>, contact: Pubkey) -> Result<()> {
    let rules = &mut ctx.accounts.rules;
    let mark = marks::mark(&contact);
    rules.contacts.retain(|m| *m != mark);
    changed(rules);
    Ok(())
}

pub fn set_authority_handler(ctx: Context<ChangeRules>, authority: Pubkey) -> Result<()> {
    let rules = &mut ctx.accounts.rules;
    rules.authority = authority;
    changed(rules);
    Ok(())
}

#[derive(Accounts)]
pub struct CloseRules<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        has_one = authority,
        constraint = !rules.open @ CheckError::RulesLocked,
        close = recipient
    )]
    pub rules: Account<'info, WalletRules>,

    /// CHECK: receives the rules account's rent.
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,
}

pub fn close_handler(_ctx: Context<CloseRules>) -> Result<()> {
    Ok(())
}

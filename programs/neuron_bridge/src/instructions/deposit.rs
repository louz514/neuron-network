//! Lock tokens on Solana for the rollup. Each deposit gets a numbered record and is
//! folded into the bridge's deposit chain; the node's relayer mints the same
//! amount on the rollup, in order, once the deposit is finalized on Solana.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::{
    constants::DEPOSIT_SEED,
    error::BridgeError,
    events::Deposited,
    state::{next_deposit_chain, Asset, Bridge, Deposit},
};

#[derive(Accounts)]
pub struct DepositTokens<'info> {
    #[account(mut)]
    pub depositor: Signer<'info>,

    #[account(mut)]
    pub bridge: Account<'info, Bridge>,

    #[account(mut, has_one = bridge, has_one = vault)]
    pub asset: Account<'info, Asset>,

    #[account(mut, token::mint = asset.mint, token::authority = depositor)]
    pub depositor_token: Account<'info, TokenAccount>,

    #[account(mut)]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        init,
        payer = depositor,
        space = 8 + Deposit::INIT_SPACE,
        seeds = [DEPOSIT_SEED, bridge.key().as_ref(), bridge.deposit_count.to_le_bytes().as_ref()],
        bump
    )]
    pub deposit: Account<'info, Deposit>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// `recipient` is the owner of the wrapped tokens on the rollup.
pub fn handler(ctx: Context<DepositTokens>, amount: u64, recipient: Pubkey) -> Result<()> {
    require!(!ctx.accounts.bridge.paused, BridgeError::Paused);
    require!(amount > 0, BridgeError::ZeroAmount);
    require!(recipient != Pubkey::default(), BridgeError::InvalidRecipient);
    // The cap is on what the bridge owes the rollup (deposited minus withdrawn), not
    // the vault's balance: tokens sent straight to the vault can't fill it up.
    let asset = &ctx.accounts.asset;
    let outstanding = asset.deposited.saturating_sub(asset.withdrawn);
    let after = outstanding.checked_add(amount).ok_or(BridgeError::MathOverflow)?;
    require!(after <= asset.deposit_cap, BridgeError::DepositCapExceeded);

    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.depositor_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
    )?;

    let bridge_key = ctx.accounts.bridge.key();
    let bridge = &mut ctx.accounts.bridge;
    let asset = &mut ctx.accounts.asset;
    let index = bridge.deposit_count;
    let depositor = ctx.accounts.depositor.key();
    let chain = next_deposit_chain(&bridge.deposit_chain, index, &depositor, &recipient, &asset.mint, amount, asset.decimals);

    let deposit = &mut ctx.accounts.deposit;
    deposit.index = index;
    deposit.depositor = depositor;
    deposit.recipient = recipient;
    deposit.mint = asset.mint;
    deposit.amount = amount;
    deposit.decimals = asset.decimals;
    deposit.chain = chain;
    deposit.slot = Clock::get()?.slot;
    deposit.bump = ctx.bumps.deposit;

    bridge.deposit_count = index.checked_add(1).ok_or(BridgeError::MathOverflow)?;
    bridge.deposit_chain = chain;
    asset.deposited = asset.deposited.checked_add(amount).ok_or(BridgeError::MathOverflow)?;

    emit!(Deposited {
        bridge: bridge_key,
        index,
        depositor,
        recipient,
        mint: asset.mint,
        amount,
        chain,
    });
    Ok(())
}

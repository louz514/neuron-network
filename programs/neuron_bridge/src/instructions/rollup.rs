//! The bridge's rollup half. These instructions run on the Neuron rollup (the same
//! program, deployed at genesis): the relayer mints wrapped tokens for Solana
//! deposits, in order, and users burn them to withdraw. Each withdrawal is written
//! to its own permanent account, which Solana later proves against a settled
//! state root (`finalize_withdrawal`).
//!
//! Wrapped tokens are ordinary SPL tokens on the rollup, minted only here. The
//! rollup's native lamports (gas, faucet airdrops) are never withdrawable, so
//! unbacked lamports can't drain Solana's vaults.

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::{self, get_associated_token_address, AssociatedToken},
    token::{self, Burn, Mint, MintTo, Token, TokenAccount},
};

use crate::{
    constants::{ROLLUP_BRIDGE_SEED, WITHDRAWAL_SEED, WRAPPED_SEED},
    error::BridgeError,
    events::{DepositRelayed, RelayerChanged, RollupBridgeInitialized, WithdrawalRequested},
    program::NeuronBridge,
    state::{next_deposit_chain, RollupBridge, Withdrawal},
};

// ---------------- rollup_initialize ----------------

/// The rollup's genesis deploys this program with an upgrade authority recorded in
/// its programdata (the rollup refuses upgrades, so it's only this marker): that
/// key alone may create the rollup bridge, so nobody can front-run it.
#[derive(Accounts)]
#[instruction(chain_id: u64)]
pub struct RollupInitialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        init,
        payer = admin,
        space = 8 + RollupBridge::INIT_SPACE,
        seeds = [ROLLUP_BRIDGE_SEED, chain_id.to_le_bytes().as_ref()],
        bump
    )]
    pub rollup_bridge: Account<'info, RollupBridge>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program: Program<'info, NeuronBridge>,

    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

pub fn initialize_handler(ctx: Context<RollupInitialize>, chain_id: u64, relayer: Pubkey) -> Result<()> {
    let rb = &mut ctx.accounts.rollup_bridge;
    rb.admin = ctx.accounts.admin.key();
    rb.relayer = relayer;
    rb.chain_id = chain_id;
    rb.next_deposit = 0;
    rb.deposit_chain = [0; 32];
    rb.withdrawal_count = 0;
    rb.bump = ctx.bumps.rollup_bridge;
    emit!(RollupBridgeInitialized { rollup_bridge: rb.key(), chain_id, admin: rb.admin, relayer });
    Ok(())
}

// ---------------- rollup_set_relayer ----------------

#[derive(Accounts)]
pub struct RollupAdmin<'info> {
    pub admin: Signer<'info>,

    #[account(mut, has_one = admin)]
    pub rollup_bridge: Account<'info, RollupBridge>,
}

/// Rotating the relayer revokes the old key immediately.
pub fn set_relayer_handler(ctx: Context<RollupAdmin>, relayer: Pubkey) -> Result<()> {
    let rb = &mut ctx.accounts.rollup_bridge;
    let old_relayer = rb.relayer;
    rb.relayer = relayer;
    emit!(RelayerChanged { rollup_bridge: rb.key(), old_relayer, new_relayer: relayer });
    Ok(())
}

// ---------------- rollup_relay_deposit ----------------

/// A Solana `Deposit` record, as the relayer read it (at finalized commitment).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct RelayedDeposit {
    pub index: u64,
    pub depositor: Pubkey,
    pub recipient: Pubkey,
    /// The Solana mint.
    pub mint: Pubkey,
    pub amount: u64,
    pub decimals: u8,
    /// The Solana bridge's deposit chain after this deposit.
    pub chain: [u8; 32],
}

#[derive(Accounts)]
#[instruction(deposit: RelayedDeposit)]
pub struct RelayDeposit<'info> {
    #[account(mut)]
    pub relayer: Signer<'info>,

    #[account(mut, has_one = relayer @ BridgeError::NotRelayer)]
    pub rollup_bridge: Account<'info, RollupBridge>,

    /// Created on the first deposit of a Solana mint, with its decimals.
    #[account(
        init_if_needed,
        payer = relayer,
        seeds = [WRAPPED_SEED, rollup_bridge.key().as_ref(), deposit.mint.as_ref()],
        bump,
        mint::decimals = deposit.decimals,
        mint::authority = rollup_bridge,
    )]
    pub wrapped_mint: Account<'info, Mint>,

    /// CHECK: any rollup address; only names the token account below.
    #[account(address = deposit.recipient @ BridgeError::InvalidRecipient)]
    pub recipient: UncheckedAccount<'info>,

    /// CHECK: the recipient's associated token account for the wrapped mint, by
    /// address only; created if it doesn't exist. Its current owner is deliberately
    /// not checked: deposits relay strictly in order, so a recipient who reassigned
    /// or closed that account must not be able to stall every deposit after theirs.
    /// Only the ATA program can create an account at this address, always as a
    /// token account of this mint, so minting to it is safe.
    #[account(
        mut,
        address = get_associated_token_address(&deposit.recipient, &wrapped_mint.key()) @ BridgeError::InvalidRecipient
    )]
    pub recipient_token: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn relay_deposit_handler(ctx: Context<RelayDeposit>, deposit: RelayedDeposit) -> Result<()> {
    let rb = &ctx.accounts.rollup_bridge;
    require!(deposit.index == rb.next_deposit, BridgeError::DepositOutOfOrder);
    let chain = next_deposit_chain(
        &rb.deposit_chain,
        deposit.index,
        &deposit.depositor,
        &deposit.recipient,
        &deposit.mint,
        deposit.amount,
        deposit.decimals,
    );
    require!(chain == deposit.chain, BridgeError::DepositChainMismatch);

    if ctx.accounts.recipient_token.data_is_empty() {
        associated_token::create(CpiContext::new(
            ctx.accounts.associated_token_program.to_account_info(),
            associated_token::Create {
                payer: ctx.accounts.relayer.to_account_info(),
                associated_token: ctx.accounts.recipient_token.to_account_info(),
                authority: ctx.accounts.recipient.to_account_info(),
                mint: ctx.accounts.wrapped_mint.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                token_program: ctx.accounts.token_program.to_account_info(),
            },
        ))?;
    }

    let chain_id_le = rb.chain_id.to_le_bytes();
    let bump = [rb.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[ROLLUP_BRIDGE_SEED, &chain_id_le, &bump]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            MintTo {
                mint: ctx.accounts.wrapped_mint.to_account_info(),
                to: ctx.accounts.recipient_token.to_account_info(),
                authority: ctx.accounts.rollup_bridge.to_account_info(),
            },
            signer_seeds,
        ),
        deposit.amount,
    )?;

    let rb = &mut ctx.accounts.rollup_bridge;
    rb.next_deposit = deposit.index.checked_add(1).ok_or(BridgeError::MathOverflow)?;
    rb.deposit_chain = chain;
    emit!(DepositRelayed {
        rollup_bridge: rb.key(),
        index: deposit.index,
        recipient: deposit.recipient,
        mint: deposit.mint,
        wrapped_mint: ctx.accounts.wrapped_mint.key(),
        amount: deposit.amount,
        chain,
    });
    Ok(())
}

// ---------------- rollup_withdraw ----------------

#[derive(Accounts)]
#[instruction(mint: Pubkey)]
pub struct RollupWithdraw<'info> {
    #[account(mut)]
    pub sender: Signer<'info>,

    #[account(mut)]
    pub rollup_bridge: Account<'info, RollupBridge>,

    #[account(mut, seeds = [WRAPPED_SEED, rollup_bridge.key().as_ref(), mint.as_ref()], bump)]
    pub wrapped_mint: Account<'info, Mint>,

    #[account(mut, token::mint = wrapped_mint, token::authority = sender)]
    pub sender_token: Account<'info, TokenAccount>,

    #[account(
        init,
        payer = sender,
        space = 8 + Withdrawal::INIT_SPACE,
        seeds = [
            WITHDRAWAL_SEED,
            rollup_bridge.chain_id.to_le_bytes().as_ref(),
            rollup_bridge.withdrawal_count.to_le_bytes().as_ref()
        ],
        bump
    )]
    pub withdrawal: Account<'info, Withdrawal>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Burn `amount` wrapped tokens of Solana `mint`, payable on Solana to token
/// accounts owned by `recipient`.
pub fn withdraw_handler(ctx: Context<RollupWithdraw>, mint: Pubkey, amount: u64, recipient: Pubkey) -> Result<()> {
    require!(amount > 0, BridgeError::ZeroAmount);
    require!(recipient != Pubkey::default(), BridgeError::InvalidRecipient);

    token::burn(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Burn {
                mint: ctx.accounts.wrapped_mint.to_account_info(),
                from: ctx.accounts.sender_token.to_account_info(),
                authority: ctx.accounts.sender.to_account_info(),
            },
        ),
        amount,
    )?;

    let rb_key = ctx.accounts.rollup_bridge.key();
    let rb = &mut ctx.accounts.rollup_bridge;
    let index = rb.withdrawal_count;
    let w = &mut ctx.accounts.withdrawal;
    w.index = index;
    w.sender = ctx.accounts.sender.key();
    w.recipient = recipient;
    w.mint = mint;
    w.amount = amount;
    w.slot = Clock::get()?.slot;
    w.bump = ctx.bumps.withdrawal;
    rb.withdrawal_count = index.checked_add(1).ok_or(BridgeError::MathOverflow)?;

    emit!(WithdrawalRequested {
        rollup_bridge: rb_key,
        withdrawal: w.key(),
        index,
        sender: w.sender,
        recipient,
        mint,
        amount,
        slot: w.slot,
    });
    Ok(())
}

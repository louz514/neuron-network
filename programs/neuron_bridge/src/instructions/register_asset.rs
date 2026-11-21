use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    constants::{ASSET_SEED, VAULT_SEED},
    events::AssetRegistered,
    state::{Asset, Bridge},
};

/// The admin allows one mint (classic SPL Token only: no transfer fees or hooks).
/// SOL is bridged as wrapped SOL (the native mint); the SDK wraps and unwraps it.
#[derive(Accounts)]
pub struct RegisterAsset<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(has_one = admin)]
    pub bridge: Account<'info, Bridge>,

    pub mint: Account<'info, Mint>,

    #[account(
        init,
        payer = admin,
        space = 8 + Asset::INIT_SPACE,
        seeds = [ASSET_SEED, bridge.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub asset: Account<'info, Asset>,

    #[account(
        init,
        payer = admin,
        seeds = [VAULT_SEED, bridge.key().as_ref(), mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = bridge,
    )]
    pub vault: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<RegisterAsset>, deposit_cap: u64) -> Result<()> {
    let asset = &mut ctx.accounts.asset;
    asset.bridge = ctx.accounts.bridge.key();
    asset.mint = ctx.accounts.mint.key();
    asset.vault = ctx.accounts.vault.key();
    asset.decimals = ctx.accounts.mint.decimals;
    asset.deposit_cap = deposit_cap;
    asset.deposited = 0;
    asset.withdrawn = 0;
    asset.bump = ctx.bumps.asset;
    asset.vault_bump = ctx.bumps.vault;

    emit!(AssetRegistered {
        bridge: asset.bridge,
        asset: asset.key(),
        mint: asset.mint,
        vault: asset.vault,
        decimals: asset.decimals,
        deposit_cap,
    });
    Ok(())
}

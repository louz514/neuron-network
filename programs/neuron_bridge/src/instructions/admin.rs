use anchor_lang::prelude::*;

use crate::{
    error::BridgeError,
    events::{AdminChanged, AdminProposed, DepositCapChanged, PauseChanged},
    state::{Asset, Bridge},
};

#[derive(Accounts)]
pub struct BridgeAdmin<'info> {
    pub admin: Signer<'info>,

    #[account(mut, has_one = admin)]
    pub bridge: Account<'info, Bridge>,
}

/// Stops deposits and withdrawals (e.g. while investigating a bad state root).
pub fn set_paused_handler(ctx: Context<BridgeAdmin>, paused: bool) -> Result<()> {
    let bridge = &mut ctx.accounts.bridge;
    bridge.paused = paused;
    emit!(PauseChanged { bridge: bridge.key(), paused });
    Ok(())
}

/// Step 1 of a two-step admin handover.
pub fn propose_admin_handler(ctx: Context<BridgeAdmin>, new_admin: Pubkey) -> Result<()> {
    let bridge = &mut ctx.accounts.bridge;
    bridge.pending_admin = new_admin;
    emit!(AdminProposed { bridge: bridge.key(), proposed_admin: new_admin });
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,

    #[account(
        mut,
        constraint = bridge.pending_admin == new_admin.key() @ BridgeError::NotPendingAdmin
    )]
    pub bridge: Account<'info, Bridge>,
}

/// Step 2: the proposed admin accepts (proving the key is real and held).
pub fn accept_admin_handler(ctx: Context<AcceptAdmin>) -> Result<()> {
    let bridge = &mut ctx.accounts.bridge;
    let old_admin = bridge.admin;
    bridge.admin = ctx.accounts.new_admin.key();
    bridge.pending_admin = Pubkey::default();
    emit!(AdminChanged { bridge: bridge.key(), old_admin, new_admin: bridge.admin });
    Ok(())
}

#[derive(Accounts)]
pub struct SetDepositCap<'info> {
    pub admin: Signer<'info>,

    #[account(has_one = admin)]
    pub bridge: Account<'info, Bridge>,

    #[account(mut, has_one = bridge)]
    pub asset: Account<'info, Asset>,
}

/// Lower it to stop deposits of one asset; withdrawals are unaffected.
pub fn set_deposit_cap_handler(ctx: Context<SetDepositCap>, deposit_cap: u64) -> Result<()> {
    let asset = &mut ctx.accounts.asset;
    asset.deposit_cap = deposit_cap;
    emit!(DepositCapChanged { asset: asset.key(), deposit_cap });
    Ok(())
}

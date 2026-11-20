use anchor_lang::prelude::*;

use crate::{
    events::{AuthorityChanged, LogClosed},
    state::ReceiptLog,
};

#[derive(Accounts)]
pub struct SetAuthority<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner)]
    pub log: Account<'info, ReceiptLog>,
}

pub fn set_authority_handler(ctx: Context<SetAuthority>, authority: Pubkey) -> Result<()> {
    let log = &mut ctx.accounts.log;
    let old_authority = log.authority;
    log.authority = authority;

    emit!(AuthorityChanged {
        log: log.key(),
        old_authority,
        new_authority: authority,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseLog<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner, close = owner)]
    pub log: Account<'info, ReceiptLog>,
}

/// Past batches stay provable from their events; closing only stops new posts
/// and drops the recent on-chain roots.
pub fn close_log_handler(ctx: Context<CloseLog>) -> Result<()> {
    let log = &ctx.accounts.log;
    emit!(LogClosed {
        log: log.key(),
        batch_count: log.batch_count,
        receipt_count: log.receipt_count,
    });
    Ok(())
}

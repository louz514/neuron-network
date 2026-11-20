use anchor_lang::prelude::*;

use crate::{constants::RECEIPTS_SEED, events::LogCreated, merkle, state::ReceiptLog};

#[derive(Accounts)]
#[instruction(agent_id: [u8; 32])]
pub struct CreateLog<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        init,
        payer = owner,
        space = 8 + ReceiptLog::INIT_SPACE,
        seeds = [RECEIPTS_SEED, owner.key().as_ref(), agent_id.as_ref()],
        bump
    )]
    pub log: Account<'info, ReceiptLog>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<CreateLog>, agent_id: [u8; 32], authority: Pubkey) -> Result<()> {
    let slot = Clock::get()?.slot;
    let log_key = ctx.accounts.log.key();
    let owner = ctx.accounts.owner.key();
    let genesis = merkle::genesis_chain(&log_key.to_bytes(), &owner.to_bytes(), &agent_id, slot);

    let log = &mut ctx.accounts.log;
    log.owner = owner;
    log.authority = authority;
    log.agent_id = agent_id;
    log.batch_count = 0;
    log.receipt_count = 0;
    log.chain = genesis;
    log.last_posted_at = 0;
    log.recent = Default::default();
    log.bump = ctx.bumps.log;

    emit!(LogCreated {
        log: log_key,
        owner,
        authority,
        agent_id,
        genesis_chain: genesis,
        created_slot: slot,
    });
    Ok(())
}

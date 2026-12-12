//! The sequencer records a rollup block on Solana. Checkpoints must move forward
//! and link to the previous one, so the posted history is a single chain.

use anchor_lang::prelude::*;

use crate::{
    constants::{MAX_SLOT_GAP, RECENT_CHECKPOINTS},
    error::SettlementError,
    events::CheckpointPosted,
    state::{next_chain, Checkpoint, RollupState},
};

#[derive(Accounts)]
pub struct PostCheckpoint<'info> {
    pub sequencer: Signer<'info>,

    #[account(mut, has_one = sequencer)]
    pub rollup: Account<'info, RollupState>,
}

pub fn handler(
    ctx: Context<PostCheckpoint>,
    slot: u64,
    blockhash: [u8; 32],
    state_root: [u8; 32],
    prev_blockhash: [u8; 32],
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let rollup_key = ctx.accounts.rollup.key();
    let rollup = &mut ctx.accounts.rollup;

    require!(!rollup.paused, SettlementError::Paused);
    // A checkpoint built on an invalidated one would carry its bad state forward.
    require!(!rollup.latest_invalidated(), SettlementError::LatestInvalidated);
    require!(slot > rollup.latest_slot, SettlementError::SlotNotIncreasing);
    require!(
        slot <= rollup.latest_slot.saturating_add(MAX_SLOT_GAP),
        SettlementError::SlotGapTooLarge
    );
    require!(prev_blockhash == rollup.latest_blockhash, SettlementError::WrongParent);

    let index = rollup.checkpoint_count;
    let chain = next_chain(&rollup.chain, slot, &blockhash, &state_root);
    rollup.chain = chain;
    rollup.latest_slot = slot;
    rollup.latest_blockhash = blockhash;
    rollup.latest_state_root = state_root;
    rollup.checkpoint_count = index + 1;
    rollup.last_posted_at = now;
    rollup.recent[(index % RECENT_CHECKPOINTS as u64) as usize] = Checkpoint {
        slot,
        blockhash,
        state_root,
        posted_at: now,
        invalidated: false,
    };

    emit!(CheckpointPosted {
        rollup: rollup_key,
        index,
        slot,
        blockhash,
        state_root,
        prev_blockhash,
        chain,
        posted_at: now,
    });
    Ok(())
}

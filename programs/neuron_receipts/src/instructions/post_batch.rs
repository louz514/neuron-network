//! The runtime posts one Merkle root per batch of receipts. Cost is a normal
//! transaction fee: no new accounts, no rent.

use anchor_lang::prelude::*;

use crate::{
    constants::RECENT_BATCHES,
    error::ReceiptsError,
    events::BatchPosted,
    merkle,
    state::{ReceiptLog, RecentBatch},
};

#[derive(Accounts)]
pub struct PostBatch<'info> {
    /// Only signs; a relayer can pay the fee.
    pub authority: Signer<'info>,

    #[account(mut, has_one = authority)]
    pub log: Account<'info, ReceiptLog>,
}

/// `expected_batch_index` must equal the log's next index. A retry of a batch that
/// already landed (or a second poster) fails instead of posting a duplicate or
/// saving the batch under the wrong index.
pub fn handler(
    ctx: Context<PostBatch>,
    expected_batch_index: u64,
    root: [u8; 32],
    leaf_count: u32,
    first_at: i64,
    last_at: i64,
    data_hash: [u8; 32],
) -> Result<()> {
    require!(
        expected_batch_index == ctx.accounts.log.batch_count,
        ReceiptsError::UnexpectedBatchIndex
    );
    require!(leaf_count > 0, ReceiptsError::EmptyBatch);
    require!(first_at <= last_at, ReceiptsError::InvalidTimeRange);
    let now = Clock::get()?.unix_timestamp;

    let log = &mut ctx.accounts.log;
    let batch_index = log.batch_count;
    let chain = merkle::next_chain(
        &log.chain,
        batch_index,
        &root,
        leaf_count,
        first_at,
        last_at,
        &data_hash,
    );

    log.chain = chain;
    log.batch_count = batch_index.checked_add(1).ok_or(ReceiptsError::Overflow)?;
    log.receipt_count = log
        .receipt_count
        .checked_add(leaf_count as u64)
        .ok_or(ReceiptsError::Overflow)?;
    log.last_posted_at = now;
    log.recent[(batch_index % RECENT_BATCHES as u64) as usize] = RecentBatch {
        batch_index,
        root,
        leaf_count,
    };

    emit!(BatchPosted {
        log: log.key(),
        batch_index,
        root,
        leaf_count,
        first_at,
        last_at,
        data_hash,
        chain,
        posted_at: now,
    });
    Ok(())
}

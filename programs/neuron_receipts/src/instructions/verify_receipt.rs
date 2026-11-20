//! On-chain check that a receipt is in one of the recent batches. Succeeds or
//! errors; other programs can CPI into it (e.g. escrow releasing on a verified task).
//! Clients can call it via simulation for free.

use anchor_lang::prelude::*;

use crate::{error::ReceiptsError, merkle, state::ReceiptLog};

#[derive(Accounts)]
pub struct VerifyReceipt<'info> {
    pub log: Account<'info, ReceiptLog>,
}

pub fn handler(
    ctx: Context<VerifyReceipt>,
    batch_index: u64,
    leaf: [u8; 32],
    leaf_index: u32,
    proof: Vec<[u8; 32]>,
) -> Result<()> {
    let batch = ctx
        .accounts
        .log
        .recent_batch(batch_index)
        .ok_or(ReceiptsError::BatchNotRecent)?;
    require!(
        merkle::verify_proof(&leaf, leaf_index, batch.leaf_count, &proof, &batch.root),
        ReceiptsError::InvalidProof
    );
    Ok(())
}

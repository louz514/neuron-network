use anchor_lang::prelude::*;

use crate::constants::RECENT_BATCHES;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, InitSpace, PartialEq, Eq)]
pub struct RecentBatch {
    pub batch_index: u64,
    pub root: [u8; 32],
    /// Zero means the slot is empty.
    pub leaf_count: u32,
}

/// One per assistant. Constant size no matter how many receipts are posted:
/// batches live on as events plus a hash chain, and only recent roots are kept.
#[account]
#[derive(InitSpace)]
pub struct ReceiptLog {
    pub owner: Pubkey,
    /// Key allowed to post batches (the assistant's session key or its runtime).
    pub authority: Pubkey,
    /// Same stable id the allowance uses (e.g. sha256 of the OpenHermit agent_id).
    pub agent_id: [u8; 32],
    pub batch_count: u64,
    pub receipt_count: u64,
    /// Running hash over every batch ever posted (see `merkle::next_chain`).
    pub chain: [u8; 32],
    pub last_posted_at: i64,
    /// Ring buffer, slot = batch_index % RECENT_BATCHES. Literal length so the IDL
    /// can describe it; the assertion below keeps it in sync with the constant.
    pub recent: [RecentBatch; 8],
    pub bump: u8,
}

const _: () = assert!(RECENT_BATCHES == 8);

impl ReceiptLog {
    pub fn recent_batch(&self, batch_index: u64) -> Option<&RecentBatch> {
        let slot = &self.recent[(batch_index % RECENT_BATCHES as u64) as usize];
        (slot.leaf_count > 0 && slot.batch_index == batch_index).then_some(slot)
    }
}

use anchor_lang::prelude::*;

#[event]
pub struct LogCreated {
    pub log: Pubkey,
    pub owner: Pubkey,
    pub authority: Pubkey,
    pub agent_id: [u8; 32],
    /// Where this log's hash chain starts (replay from here).
    pub genesis_chain: [u8; 32],
    pub created_slot: u64,
}

#[event]
pub struct AuthorityChanged {
    pub log: Pubkey,
    pub old_authority: Pubkey,
    pub new_authority: Pubkey,
}

/// One per batch. The full list of these is what an auditor replays to
/// recompute `chain` and prove no batch was dropped or altered.
#[event]
pub struct BatchPosted {
    pub log: Pubkey,
    pub batch_index: u64,
    pub root: [u8; 32],
    pub leaf_count: u32,
    pub first_at: i64,
    pub last_at: i64,
    /// sha256 of the published batch file holding the full receipts.
    pub data_hash: [u8; 32],
    /// Hash chain value after this batch.
    pub chain: [u8; 32],
    pub posted_at: i64,
}

#[event]
pub struct LogClosed {
    pub log: Pubkey,
    pub batch_count: u64,
    pub receipt_count: u64,
}

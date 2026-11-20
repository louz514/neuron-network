//! Neuron receipts: the "Verified" checkmark.
//!
//! The runtime hashes every model call and tool call into a receipt, batches
//! them into a Merkle tree and posts only the root. Each assistant has one
//! constant-size log holding a hash chain over every batch plus the most recent
//! roots, so posting costs a transaction fee and never creates accounts.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod merkle;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("2tMDBHGbzZ2WeDdErsoFANGkNJdrgxk26FQ7jvKSufmb");

#[program]
pub mod neuron_receipts {
    use super::*;

    pub fn create_log(ctx: Context<CreateLog>, agent_id: [u8; 32], authority: Pubkey) -> Result<()> {
        create_log::handler(ctx, agent_id, authority)
    }

    pub fn set_authority(ctx: Context<SetAuthority>, authority: Pubkey) -> Result<()> {
        owner::set_authority_handler(ctx, authority)
    }

    pub fn post_batch(
        ctx: Context<PostBatch>,
        expected_batch_index: u64,
        root: [u8; 32],
        leaf_count: u32,
        first_at: i64,
        last_at: i64,
        data_hash: [u8; 32],
    ) -> Result<()> {
        post_batch::handler(ctx, expected_batch_index, root, leaf_count, first_at, last_at, data_hash)
    }

    pub fn verify_receipt(
        ctx: Context<VerifyReceipt>,
        batch_index: u64,
        leaf: [u8; 32],
        leaf_index: u32,
        proof: Vec<[u8; 32]>,
    ) -> Result<()> {
        verify_receipt::handler(ctx, batch_index, leaf, leaf_index, proof)
    }

    pub fn close_log(ctx: Context<CloseLog>) -> Result<()> {
        owner::close_log_handler(ctx)
    }
}

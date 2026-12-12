//! Neuron settlement: the Neuron rollup's checkpoints, recorded on Solana.
//!
//! The sequencer posts (slot, blockhash, state root) for rollup blocks. Each
//! checkpoint must move forward and name the previous checkpoint's blockhash, and
//! all of them are folded into a hash chain, so the posted history is one
//! unbroken, tamper-evident line. Recent state roots stay on chain for neuron_bridge
//! to prove withdrawals against, once past the challenge window. (Fraud proofs come later.)

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu");

#[program]
pub mod neuron_settlement {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        chain_id: u64,
        sequencer: Pubkey,
        genesis_blockhash: [u8; 32],
        genesis_state_root: [u8; 32],
    ) -> Result<()> {
        initialize::handler(ctx, chain_id, sequencer, genesis_blockhash, genesis_state_root)
    }

    pub fn post_checkpoint(
        ctx: Context<PostCheckpoint>,
        slot: u64,
        blockhash: [u8; 32],
        state_root: [u8; 32],
        prev_blockhash: [u8; 32],
    ) -> Result<()> {
        post_checkpoint::handler(ctx, slot, blockhash, state_root, prev_blockhash)
    }

    pub fn set_sequencer(ctx: Context<AdminOnly>, sequencer: Pubkey) -> Result<()> {
        admin::set_sequencer_handler(ctx, sequencer)
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        admin::set_paused_handler(ctx, paused)
    }

    pub fn set_challenge_period(ctx: Context<AdminOnly>, seconds: i64) -> Result<()> {
        admin::set_challenge_period_handler(ctx, seconds)
    }

    pub fn invalidate_checkpoint(ctx: Context<AdminOnly>, slot: u64) -> Result<()> {
        admin::invalidate_checkpoint_handler(ctx, slot)
    }

    /// Recovery from a bad checkpoint: requires `set_paused(true)` first.
    pub fn rewind(ctx: Context<AdminOnly>, to_slot: u64) -> Result<()> {
        admin::rewind_handler(ctx, to_slot)
    }

    /// The same, to a checkpoint that has left the recent list: the admin gives it in full.
    pub fn rewind_to(ctx: Context<AdminOnly>, slot: u64, blockhash: [u8; 32], state_root: [u8; 32]) -> Result<()> {
        admin::rewind_to_handler(ctx, slot, blockhash, state_root)
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        admin::propose_admin_handler(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        admin::accept_admin_handler(ctx)
    }

    pub fn verify_state_root(ctx: Context<VerifyStateRoot>, slot: u64, state_root: [u8; 32]) -> Result<()> {
        verify::handler(ctx, slot, state_root)
    }
}

use anchor_lang::prelude::*;

/// PDA seed for a rollup's settlement state: [ROLLUP_SEED, chain_id (u64 LE)].
#[constant]
pub const ROLLUP_SEED: &[u8] = b"rollup";

/// Recent checkpoints kept on chain (must match `RollupState::recent`'s literal length).
pub const RECENT_CHECKPOINTS: usize = 8;

/// A checkpoint may be at most this many slots past the latest one (~4.6 days of
/// 400 ms blocks), so one bogus `slot = u64::MAX` can't brick settlement.
#[constant]
pub const MAX_SLOT_GAP: u64 = 1_000_000;

/// Domain for the hash chain over every checkpoint.
pub const CHAIN_DOMAIN: &[u8] = b"neuron-settlement-chain-v1";

/// Domain for a rewind record folded into the chain.
pub const REWIND_DOMAIN: &[u8] = b"neuron-settlement-rewind-v1";

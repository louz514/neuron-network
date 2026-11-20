use anchor_lang::prelude::*;

/// PDA seed for an assistant's receipt log: [RECEIPTS_SEED, owner, agent_id].
#[constant]
pub const RECEIPTS_SEED: &[u8] = b"receipts";

/// How many recent batch roots stay on chain for direct verification.
/// Must match the literal array length of `ReceiptLog::recent` (checked at compile time).
pub const RECENT_BATCHES: usize = 8;

/// Merkle proofs longer than this can't belong to a batch with a u32 leaf count.
pub const MAX_PROOF_LEN: usize = 32;

/// Domain prefixes. Leaves are hashed off-chain as sha256(LEAF_PREFIX || receipt bytes);
/// internal nodes are sha256(NODE_PREFIX || left || right).
pub const LEAF_PREFIX: u8 = 0x00;
pub const NODE_PREFIX: u8 = 0x01;

/// Domain for the per-log hash chain over every posted batch.
pub const CHAIN_DOMAIN: &[u8] = b"neuron-receipts-chain-v1";

/// Domain for each log's genesis chain value (unique per log and creation slot).
pub const GENESIS_DOMAIN: &[u8] = b"neuron-receipts-genesis-v1";

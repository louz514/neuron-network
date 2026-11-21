use anchor_lang::prelude::*;

// ---- Solana side ----

/// One bridge per rollup: [BRIDGE_SEED, chain_id (u64 LE)].
#[constant]
pub const BRIDGE_SEED: &[u8] = b"bridge";

/// One per bridged mint: [ASSET_SEED, bridge, mint].
#[constant]
pub const ASSET_SEED: &[u8] = b"asset";

/// The token account holding an asset's deposits: [VAULT_SEED, bridge, mint].
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";

/// One record per deposit, for the relayer: [DEPOSIT_SEED, bridge, index (u64 LE)].
#[constant]
pub const DEPOSIT_SEED: &[u8] = b"deposit";

/// Marks a withdrawal paid: [CLAIM_SEED, bridge, withdrawal hash].
#[constant]
pub const CLAIM_SEED: &[u8] = b"claim";

// ---- rollup side ----

/// The rollup's half of the bridge: [ROLLUP_BRIDGE_SEED, chain_id (u64 LE)].
#[constant]
pub const ROLLUP_BRIDGE_SEED: &[u8] = b"rollup-bridge";

/// The wrapped mint of a Solana mint: [WRAPPED_SEED, rollup bridge, Solana mint].
#[constant]
pub const WRAPPED_SEED: &[u8] = b"wrapped";

/// A withdrawal record, proven on Solana: [WITHDRAWAL_SEED, chain_id (u64 LE), index (u64 LE)].
#[constant]
pub const WITHDRAWAL_SEED: &[u8] = b"withdrawal";

// ---- hashing ----

/// Domain for the deposit hash chain (the same chain on both sides).
pub const DEPOSIT_DOMAIN: &[u8] = b"neuron-bridge-deposit-v1";

/// Domain for a withdrawal's identity (the claim marker's seed).
pub const WITHDRAWAL_DOMAIN: &[u8] = b"neuron-bridge-withdrawal-v1";

/// The rollup's state root leaf domain. MUST match `ACCOUNT_DOMAIN` in
/// rollup/sequencer/src/state_root.rs: that is the tree withdrawals are proven in.
pub const ACCOUNT_DOMAIN: &[u8] = b"neuron-account-v1";

/// Inner node prefix of the state root tree (rollup/sequencer/src/state_root.rs).
pub const NODE_PREFIX: u8 = 0x01;

/// A state root tree has at most 2^32 leaves (u32 leaf count).
pub const MAX_PROOF_LEN: usize = 32;

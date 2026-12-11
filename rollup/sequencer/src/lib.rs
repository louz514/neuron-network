//! Neuron rollup sequencer (v0).
//!
//! A single-sequencer SVM chain built on Anza's `solana-svm` (Agave v3.0.13):
//! Solana programs run unchanged, plus `sol_infer` syscalls for deterministic
//! inference. Each block commits to a state root, which a settlement program
//! on Solana will later record.

pub mod bank;
pub mod infer;
pub mod models;
pub mod pq;
pub mod rollup;
pub mod state_root;

pub use rollup::{
    BIG_MODELS_MAX_COMPUTE_UNITS, BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES,
    reserved_account_keys, sanitize_transaction, transactions_root, verify_signatures, Block, BlockTimings, CheckedTransaction,
    Rejection, ReturnData, Rollup, RollupConfig, RollupMeta, Simulation, TxOutcome, LAMPORTS_PER_SIGNATURE, MAX_ACCOUNT_KEYS,
    MAX_BLOCK_COMPUTE_UNITS, MAX_RECENT_BLOCKHASHES, MAX_TRANSACTION_SIZE, MAX_TX_ACCOUNT_LOCKS,
};

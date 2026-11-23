//! Neuron rollup node: the block loop, persistence and replay, a Solana-compatible
//! JSON-RPC (HTTP + PubSub WebSocket), the settlement checkpoint poster, and the
//! bridge's deposit relayer.

pub mod bridge;
pub mod chain;
pub mod config;
pub mod genesis;
pub mod node;
pub mod rpc;
pub mod server;
pub mod settlement;
pub mod snapshot;
pub mod store;
pub mod util;

pub use {
    chain::{replay_data_dir, restore_data_dir, Chain, Mismatch},
    config::Config,
    genesis::Genesis,
    node::{Node, NodeOptions},
};

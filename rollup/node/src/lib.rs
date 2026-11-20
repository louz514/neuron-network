//! Neuron rollup node: the block loop, persistence and replay, a Solana-compatible
//! JSON-RPC (HTTP + PubSub WebSocket), and the settlement checkpoint poster.

pub mod chain;
pub mod config;
pub mod genesis;
pub mod node;
pub mod rpc;
pub mod server;
pub mod settlement;
pub mod store;
pub mod util;

pub use {
    chain::{replay_data_dir, Chain, Mismatch},
    config::Config,
    genesis::Genesis,
    node::{Node, NodeOptions},
};

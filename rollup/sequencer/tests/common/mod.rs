#![allow(dead_code)]

use {
    neuron_sequencer::{Block, Rollup},
    solana_hash::Hash,
    solana_instruction::Instruction,
    solana_keypair::Keypair,
    solana_signer::Signer,
    solana_transaction::Transaction,
    std::path::PathBuf,
};

/// 2026-09-21T15:06:40Z.
pub const GENESIS: i64 = 1_790_000_000;
pub const SOL: u64 = 1_000_000_000;

/// Path relative to the repository root.
pub fn repo_path(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)
}

pub fn read_program(rel: &str) -> Vec<u8> {
    std::fs::read(repo_path(rel)).unwrap_or_else(|e| panic!("{rel}: {e}. Build it first (see rollup/README.md)."))
}

pub fn sign(blockhash: Hash, payer: &Keypair, ixs: &[Instruction], extra: &[&Keypair]) -> Transaction {
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend_from_slice(extra);
    Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, blockhash)
}

pub fn tx(rollup: &Rollup, payer: &Keypair, ixs: &[Instruction], extra: &[&Keypair]) -> Transaction {
    sign(rollup.latest_blockhash(), payer, ixs, extra)
}

#[track_caller]
pub fn assert_ok(block: &Block, i: usize) {
    let t = &block.transactions[i];
    assert!(t.status.is_ok(), "tx {i} failed: {:?}\nlogs:\n{}", t.status, t.logs.join("\n"));
}

/// Deterministic keypair, so independent rollups can replay identical transactions.
pub fn keypair(n: u8) -> Keypair {
    Keypair::new_from_array([n; 32])
}

/// Deterministic pseudo-random int8 values.
pub fn int8s(seed: u64, len: usize) -> Vec<i8> {
    let mut x = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    (0..len)
        .map(|_| {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (x >> 56) as i8
        })
        .collect()
}

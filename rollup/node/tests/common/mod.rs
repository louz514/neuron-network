#![allow(dead_code)]

use {
    neuron_node::{
        config::{GenesisAccount, GenesisConfig, GenesisProgram},
        rpc, Node, NodeOptions,
    },
    serde_json::{json, Value},
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    std::{
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    },
};

pub const GENESIS: i64 = 1_790_000_000;
pub const SOL: u64 = 1_000_000_000;
pub const TOKEN: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub fn rollup_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

/// A fresh, empty directory under rollup/target/tmp.
pub fn temp_dir(name: &str) -> PathBuf {
    static N: AtomicUsize = AtomicUsize::new(0);
    let dir = rollup_dir()
        .join("target/tmp/node-tests")
        .join(format!("{name}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub fn keypair(n: u8) -> Keypair {
    Keypair::new_from_array([n; 32])
}

pub fn alice() -> Keypair {
    keypair(1)
}

pub fn faucet() -> Keypair {
    keypair(9)
}

/// Genesis: SPL Token + ATA, alice with 100 SOL, a faucet with 1,000 SOL.
pub fn genesis_config(dir: &PathBuf) -> GenesisConfig {
    let faucet_path = dir.join("faucet.json");
    solana_keypair::write_keypair_file(&faucet(), &faucet_path).unwrap();
    GenesisConfig {
        genesis_time: Some(GENESIS),
        accounts: vec![
            GenesisAccount { pubkey: Some(alice().pubkey().to_string()), keypair: None, lamports: 100 * SOL },
            GenesisAccount { pubkey: None, keypair: Some(faucet_path.clone()), lamports: 1_000 * SOL },
        ],
        programs: vec![
            GenesisProgram { program_id: TOKEN.to_string(), path: rollup_dir().join("fixtures/spl_token.so"), upgrade_authority: None },
            GenesisProgram { program_id: ATA.to_string(), path: rollup_dir().join("fixtures/spl_associated_token_account.so"), upgrade_authority: None },
        ],
        faucet_keypair: Some(faucet_path),
        models: vec![],
    }
}

pub fn options(dir: &PathBuf) -> NodeOptions {
    NodeOptions { data_dir: dir.join("data"), block_time_ms: 50, empty_block_ms: 2_000, ..NodeOptions::default() }
}

/// Open (or reopen) the node in `dir`.
pub fn open_node(dir: &PathBuf) -> Node {
    let config = genesis_config(dir);
    Node::open(options(dir), Some(&config), Some(faucet())).unwrap()
}

/// One JSON-RPC call through the same dispatcher the HTTP server uses.
pub fn call(node: &Node, method: &str, params: Value) -> Value {
    rpc::handle_request(node, json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
}

#[track_caller]
pub fn result(node: &Node, method: &str, params: Value) -> Value {
    let response = call(node, method, params);
    assert!(response.get("error").is_none(), "{method} failed: {response}");
    response["result"].clone()
}

pub fn ata(wallet: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[wallet.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA).0
}

pub fn initialize_mint2(mint: &Pubkey, authority: &Pubkey, decimals: u8) -> Instruction {
    let mut data = vec![20u8, decimals];
    data.extend_from_slice(authority.as_ref());
    data.push(0);
    Instruction::new_with_bytes(TOKEN, &data, vec![AccountMeta::new(*mint, false)])
}

pub fn create_ata(payer: &Pubkey, wallet: &Pubkey, mint: &Pubkey) -> Instruction {
    Instruction::new_with_bytes(
        ATA,
        &[1], // CreateIdempotent
        vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(ata(wallet, mint), false),
            AccountMeta::new_readonly(*wallet, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(solana_sdk_ids::system_program::id(), false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
    )
}

pub fn mint_to(mint: &Pubkey, dest: &Pubkey, authority: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![7u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction::new_with_bytes(
        TOKEN,
        &data,
        vec![AccountMeta::new(*mint, false), AccountMeta::new(*dest, false), AccountMeta::new_readonly(*authority, true)],
    )
}

pub fn token_transfer(source: &Pubkey, dest: &Pubkey, owner: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction::new_with_bytes(
        TOKEN,
        &data,
        vec![AccountMeta::new(*source, false), AccountMeta::new(*dest, false), AccountMeta::new_readonly(*owner, true)],
    )
}

//! Regression tests for the security review, node side (H1 and C2 are the
//! high/critical ones). Each reproduced its finding before the fix.

mod common;

use {
    common::*,
    neuron_node::{store, util::b64, Node},
    serde_json::{json, Value},
    solana_instruction::Instruction,
    solana_keypair::Keypair,
    solana_message::{compiled_instruction::CompiledInstruction, Message, MessageHeader},
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    solana_signer::Signer,
    solana_system_interface::instruction::transfer,
    solana_transaction::Transaction,
    std::{path::PathBuf, sync::Arc},
};

fn encode(tx: &Transaction) -> String {
    b64(&bincode::serialize(tx).unwrap())
}

fn started(name: &str) -> (Node, PathBuf) {
    let dir = temp_dir(name);
    let node = open_node(&dir);
    node.produce_block(GENESIS + 1);
    (node, dir)
}

fn log_len(dir: &PathBuf) -> u64 {
    std::fs::metadata(store::blocks_path(&dir.join("data"))).unwrap().len()
}

fn last_record(dir: &PathBuf) -> Value {
    let text = std::fs::read_to_string(store::blocks_path(&dir.join("data"))).unwrap();
    serde_json::from_str(text.lines().last().unwrap()).unwrap()
}

fn send_skip_preflight(node: &Node, tx: &Transaction) -> Value {
    call(node, "sendTransaction", json!([encode(tx), {"encoding": "base64", "skipPreflight": true}]))
}

fn blockhash(node: &Node) -> solana_hash::Hash {
    node.chain().rollup.latest_blockhash()
}

// ---------- H1: skipPreflight admitted anything ----------

/// A 1.4 MB unsigned transaction with skipPreflight went straight into the mempool
/// and was written to blocks.jsonl in full, for free.
#[test]
fn skip_preflight_still_checks_the_transaction() {
    let (node, dir) = started("skip-preflight");
    let before = log_len(&dir);

    let nobody = Keypair::new();
    let ixs: Vec<Instruction> = (0..23)
        .map(|_| Instruction { program_id: solana_sdk_ids::system_program::id(), accounts: vec![], data: vec![0xAB; 60_000] })
        .collect();
    let mut huge = Transaction::new_with_payer(&ixs, Some(&nobody.pubkey()));
    huge.signatures = vec![Signature::from([7u8; 64])];
    let response = send_skip_preflight(&node, &huge);
    assert!(response.get("result").is_none(), "accepted: {}", response["result"]);
    assert_eq!(response["error"]["code"], -32602, "{}", response["error"]["message"]);

    // A small one with a forged signature.
    let alice = alice();
    let mut forged = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &nobody.pubkey(), SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    forged.message.instructions[0].data[4] ^= 1;
    assert_eq!(send_skip_preflight(&node, &forged)["error"]["code"], -32003);
    // A stale blockhash.
    let stale = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &nobody.pubkey(), SOL)], Some(&alice.pubkey()), &[&alice], solana_hash::Hash::new_unique());
    assert_eq!(send_skip_preflight(&node, &stale)["error"]["data"]["err"], "BlockhashNotFound");

    assert_eq!(node.mempool_len(), 0);
    node.produce_block(GENESIS + 2);
    assert_eq!(last_record(&dir)["transactions"], json!([]));
    assert!(log_len(&dir) - before < 4096, "only an empty block was recorded");
}

/// Transactions rejected before execution change nothing, so they are not written
/// to the block log; their status is still reported.
#[test]
fn transactions_rejected_in_a_block_are_not_recorded() {
    let (node, dir) = started("not-recorded");
    let unfunded = Keypair::new();
    let t = Transaction::new_signed_with_payer(&[transfer(&unfunded.pubkey(), &Pubkey::new_unique(), 1)], Some(&unfunded.pubkey()), &[&unfunded], blockhash(&node));
    let sig = send_skip_preflight(&node, &t)["result"].as_str().expect("signed and fresh: queued").to_string();
    let block = node.produce_block(GENESIS + 2);
    assert!(!block.transactions[0].processed);
    assert_eq!(last_record(&dir)["transactions"], json!([]), "not persisted");
    let status = result(&node, "getSignatureStatuses", json!([[sig]]));
    assert_eq!(status["value"][0]["err"], "AccountNotFound");
}

/// The mempool deduplicated on an unverified signatures[0], so junk carrying a real
/// transaction's signature made the real one a no-op "already pending".
#[test]
fn junk_cannot_squat_a_real_signature() {
    let (node, _dir) = started("squat");
    let alice = alice();
    let bob = Pubkey::new_unique();
    let real = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    let mut junk = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, 2 * SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    junk.signatures[0] = real.signatures[0];

    assert!(send_skip_preflight(&node, &junk).get("error").is_some());
    assert_eq!(result(&node, "sendTransaction", json!([encode(&real), {"encoding": "base64"}])), real.signatures[0].to_string());
    node.produce_block(GENESIS + 2);
    assert_eq!(result(&node, "getBalance", json!([bob.to_string()]))["value"], SOL, "the real transfer landed");
}

/// More signatures than the header requires: rejected (Solana drops these at sigverify).
#[test]
fn the_signature_count_must_match_the_header() {
    let (node, _dir) = started("sig-count");
    let (alice, bob) = (alice(), Keypair::new());
    let mut t = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    t.signatures.push(bob.sign_message(&t.message_data())); // a valid signature by key 1
    assert!(t.verify().is_ok());
    let response = send_skip_preflight(&node, &t);
    assert_eq!(response["error"]["code"], -32013, "{response}");
    assert_eq!(node.mempool_len(), 0);
}

// ---------- C2: one transaction halted the node ----------

/// 40 account keys and a program id index of 39: block production panicked while
/// holding the chain write lock, so every later RPC call failed (and health said ok).
#[test]
fn oversized_key_lists_cannot_halt_the_node() {
    let (node, _dir) = started("halt");
    let node = Arc::new(node);
    let attacker = Keypair::new();
    let mut keys = vec![attacker.pubkey()];
    keys.extend((0..38).map(|_| Pubkey::new_unique()));
    keys.push(solana_sdk_ids::system_program::id());
    let message = Message {
        header: MessageHeader { num_required_signatures: 1, num_readonly_signed_accounts: 0, num_readonly_unsigned_accounts: 39 },
        account_keys: keys,
        recent_blockhash: blockhash(&node),
        instructions: vec![CompiledInstruction { program_id_index: 39, accounts: vec![], data: vec![] }],
    };
    let fee = call(&node, "getFeeForMessage", json!([b64(&bincode::serialize(&message).unwrap())]));
    assert_eq!(fee["result"]["value"], Value::Null, "{fee}");
    let mut t = Transaction::new_unsigned(message);
    t.sign(&[&attacker], blockhash(&node));
    let response = send_skip_preflight(&node, &t);
    assert!(response.get("error").is_some(), "{response}");

    let n = node.clone();
    let produced = std::thread::spawn(move || n.produce_block(GENESIS + 2)).join();
    assert!(produced.is_ok(), "block production panicked");
    assert_eq!(result(&node, "getSlot", json!([])), 2, "the node keeps producing and answering");
}

/// Health reflects the block loop: no block for several empty-block intervals is unhealthy.
#[test]
fn health_reports_block_production_liveness() {
    let dir = temp_dir("health");
    let config = genesis_config(&dir);
    let mut options = options(&dir);
    options.empty_block_ms = 100;
    let node = Node::open(options, Some(&config), Some(faucet())).unwrap();
    node.produce_block(GENESIS + 1);
    assert_eq!(result(&node, "getHealth", json!([])), "ok");
    std::thread::sleep(std::time::Duration::from_millis(600));
    let response = call(&node, "getHealth", json!([]));
    assert_eq!(response["error"]["code"], -32005, "{response}");
    node.produce_block(GENESIS + 2);
    assert_eq!(result(&node, "getHealth", json!([])), "ok");
}

fn open_with(name: &str, f: impl FnOnce(&mut neuron_node::NodeOptions)) -> (Node, PathBuf) {
    let dir = temp_dir(name);
    let config = genesis_config(&dir);
    let mut options = options(&dir);
    f(&mut options);
    let node = Node::open(options, Some(&config), Some(faucet())).unwrap();
    node.produce_block(GENESIS + 1);
    (node, dir)
}

// ---------- M3: RPC resource limits ----------

#[test]
fn batches_are_capped() {
    let (node, _dir) = started("batch");
    let one = json!({"jsonrpc": "2.0", "id": 1, "method": "getSlot"});
    let ok = neuron_node::rpc::handle_body(&node, &serde_json::to_vec(&vec![one.clone(); 100]).unwrap());
    assert_eq!(ok.as_array().unwrap().len(), 100);
    let too_many = neuron_node::rpc::handle_body(&node, &serde_json::to_vec(&vec![one; 101]).unwrap());
    assert_eq!(too_many["error"]["code"], -32600, "{too_many}");
}

#[test]
fn scan_responses_are_capped() {
    // System-owned accounts here: alice and the faucet (no data, 128 bytes each).
    let (node, _dir) = open_with("scan-cap", |o| o.rpc.max_response_bytes = 200);
    let system = solana_sdk_ids::system_program::id().to_string();
    let response = call(&node, "getProgramAccounts", json!([system]));
    assert_eq!(response["error"]["code"], -32012, "{response}");
    let both = json!([[alice().pubkey().to_string(), faucet().pubkey().to_string()]]);
    assert_eq!(call(&node, "getMultipleAccounts", both)["error"]["code"], -32012);
    assert!(call(&node, "getMultipleAccounts", json!([[alice().pubkey().to_string()]])).get("result").is_some());
}

#[test]
fn simulations_and_scans_have_bounded_concurrency() {
    let (node, _dir) = open_with("busy", |o| {
        o.rpc.max_concurrent_heavy = 1;
        o.rpc.heavy_wait = std::time::Duration::ZERO;
    });
    let alice = alice();
    let t = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &Pubkey::new_unique(), SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    let held = node.heavy_permit().unwrap();
    for (method, params) in [
        ("simulateTransaction", json!([encode(&t), {"encoding": "base64"}])),
        ("sendTransaction", json!([encode(&t), {"encoding": "base64"}])),
        ("getProgramAccounts", json!([solana_sdk_ids::system_program::id().to_string()])),
    ] {
        let response = call(&node, method, params);
        assert!(response["error"]["message"].as_str().unwrap().contains("busy"), "{method}: {response}");
    }
    drop(held);
    assert!(call(&node, "simulateTransaction", json!([encode(&t), {"encoding": "base64"}])).get("result").is_some());
}

/// base58 decoding is quadratic: only Solana-sized transactions may use it.
#[test]
fn large_transactions_must_use_base64() {
    let (node, _dir) = started("base58");
    let alice = alice();
    let ixs: Vec<Instruction> = (0..4)
        .map(|_| Instruction { program_id: solana_sdk_ids::system_program::id(), accounts: vec![], data: vec![1; 1_000] })
        .collect();
    let t = Transaction::new_signed_with_payer(&ixs, Some(&alice.pubkey()), &[&alice], blockhash(&node));
    let base58 = bs58::encode(bincode::serialize(&t).unwrap()).into_string();
    let response = call(&node, "sendTransaction", json!([base58]));
    assert_eq!(response["error"]["code"], -32602);
    assert!(response["error"]["message"].as_str().unwrap().contains("use base64"), "{response}");
    // The same transaction in base64 gets past decoding (and fails in the system program).
    let response = call(&node, "sendTransaction", json!([encode(&t), {"encoding": "base64"}]));
    assert_eq!(response["error"]["code"], -32002, "{response}");
}

// ---------- L2: RPC inputs that panicked ----------

#[test]
fn hostile_rpc_inputs_get_json_errors_not_panics() {
    let (node, _dir) = started("hostile");
    let clock = "SysvarC1ock11111111111111111111111111111111";
    let info = result(&node, "getAccountInfo", json!([clock, {"encoding": "base64", "dataSlice": {"offset": 1, "length": u64::MAX}}]));
    assert_eq!(info["value"]["space"], 40);
    let info = result(&node, "getAccountInfo", json!([clock, {"encoding": "base64", "dataSlice": {"offset": u64::MAX, "length": 8}}]));
    assert_eq!(info["value"]["data"][0], "");
    assert_eq!(call(&node, "getMinimumBalanceForRentExemption", json!([u64::MAX]))["error"]["code"], -32602);
    let filter = json!([solana_sdk_ids::system_program::id().to_string(), {"filters": [{"memcmp": {"offset": u64::MAX, "bytes": "1"}}]}]);
    assert_eq!(result(&node, "getProgramAccounts", filter), json!([]));
}

// ---------- M5: airdrops ----------

#[test]
fn airdrops_are_capped_and_can_be_disabled() {
    let (node, _dir) = started("airdrop-cap");
    let who = Pubkey::new_unique().to_string();
    assert!(call(&node, "requestAirdrop", json!([who, 10 * SOL])).get("result").is_some(), "10 SOL is the default cap");
    let response = call(&node, "requestAirdrop", json!([who, 10 * SOL + 1]));
    assert_eq!(response["error"]["code"], -32602);
    assert!(response["error"]["message"].as_str().unwrap().contains("per-request limit"), "{response}");

    let (node, _dir) = open_with("airdrop-off", |o| o.airdrop_max_lamports = 0);
    let response = call(&node, "requestAirdrop", json!([who, 1]));
    assert!(response["error"]["message"].as_str().unwrap().contains("disabled"), "{response}");
}

// ---------- M4 / H1: bounded indexes ----------

#[test]
fn rejected_statuses_expire() {
    let (node, _dir) = started("rejected-expiry");
    let unfunded = Keypair::new();
    let t = Transaction::new_signed_with_payer(&[transfer(&unfunded.pubkey(), &Pubkey::new_unique(), 1)], Some(&unfunded.pubkey()), &[&unfunded], blockhash(&node));
    let sig = t.signatures[0].to_string();
    node.submit(t).unwrap();
    node.produce_block(GENESIS + 2);
    assert_eq!(result(&node, "getSignatureStatuses", json!([[sig]]))["value"][0]["err"], "AccountNotFound");
    for i in 0..151 {
        node.produce_block(GENESIS + 3 + i);
    }
    assert_eq!(result(&node, "getSignatureStatuses", json!([[sig]]))["value"][0], Value::Null);
    assert_eq!(node.chain().rejected_count(), 0);
}

#[test]
fn transaction_history_can_be_bounded() {
    let (node, _dir) = open_with("history", |o| o.tx_history_slots = Some(5));
    let alice = alice();
    let t = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &Pubkey::new_unique(), SOL)], Some(&alice.pubkey()), &[&alice], blockhash(&node));
    let sig = node.submit(t).unwrap().to_string();
    node.produce_block(GENESIS + 2);
    assert!(result(&node, "getTransaction", json!([sig])).is_object());
    for i in 0..6 {
        node.produce_block(GENESIS + 3 + i);
    }
    assert_eq!(result(&node, "getTransaction", json!([sig])), Value::Null, "older than 5 slots");
    assert_eq!(result(&node, "getTransactionCount", json!([])), 1);
}

// ---------- L3: genesis safety ----------

#[test]
fn a_new_genesis_is_never_created_under_existing_blocks() {
    let dir = temp_dir("orphan-blocks");
    let data = dir.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(store::blocks_path(&data), "{}\n").unwrap();
    let err = Node::open(options(&dir), Some(&genesis_config(&dir)), Some(faucet())).err().expect("refused").to_string();
    assert!(err.contains("refusing to create a new genesis"), "{err}");
}

#[test]
fn an_old_genesis_version_is_refused_with_a_clear_error() {
    let dir = temp_dir("old-genesis");
    drop(open_node(&dir));
    let path = dir.join("data/genesis.json");
    let text = std::fs::read_to_string(&path).unwrap().replace("\"version\": 2", "\"version\": 1");
    std::fs::write(&path, text).unwrap();
    let err = format!("{:#}", Node::open(options(&dir), Some(&genesis_config(&dir)), Some(faucet())).err().expect("refused"));
    assert!(err.contains("genesis version 1") && err.contains("different chain"), "{err}");
}

// ---------- M1: block compute budget ----------

/// Blocks take mempool transactions in order while their requested compute units
/// fit in 48M; the rest wait for the next block instead of failing.
#[test]
fn transactions_over_the_block_budget_wait_for_the_next_block() {
    let (node, _dir) = started("cu-budget");
    let alice = alice();
    let bob = keypair(2).pubkey();
    for lamports in 1..=40 {
        let ixs = [
            solana_compute_budget_interface::ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
            transfer(&alice.pubkey(), &bob, SOL + lamports),
        ];
        node.submit(Transaction::new_signed_with_payer(&ixs, Some(&alice.pubkey()), &[&alice], blockhash(&node))).unwrap();
    }
    let first = node.produce_block(GENESIS + 2);
    assert_eq!(first.transactions.len(), 34, "34 × 1.4M CU fit in 48M");
    assert!(first.transactions.iter().all(|t| t.status.is_ok()));
    assert_eq!(node.mempool_len(), 6);
    let second = node.produce_block(GENESIS + 3);
    assert_eq!(second.transactions.len(), 6);
    assert!(second.transactions.iter().all(|t| t.status.is_ok()));
}

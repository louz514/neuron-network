//! What a block explorer needs: getBlock, getBlocks / getBlocksWithLimit and
//! getSignaturesForAddress, with Solana's shapes, plus the address index surviving
//! restarts and following `tx_history_slots` pruning.

mod common;

use {
    common::*,
    neuron_node::{Node, NodeOptions},
    serde_json::{json, Value},
    sha2::{Digest, Sha256},
    solana_hash::Hash,
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::transfer,
    solana_transaction::Transaction,
    std::{path::PathBuf, str::FromStr},
};

fn bob() -> Pubkey {
    keypair(2).pubkey()
}

fn carol() -> Pubkey {
    keypair(3).pubkey()
}

fn pay(node: &Node, to: &Pubkey, lamports: u64) -> String {
    let alice = alice();
    let bh = node.chain().rollup.latest_blockhash();
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), to, lamports)], Some(&alice.pubkey()), &[&alice], bh);
    node.submit(tx).unwrap().to_string()
}

fn open_with(dir: &PathBuf, f: impl FnOnce(&mut NodeOptions)) -> Node {
    let mut options = options(dir);
    f(&mut options);
    Node::open(options, Some(&genesis_config(dir)), Some(faucet())).unwrap()
}

/// Slot 1 empty; slot 2: bob, carol, bob (overdraft, fails on-chain), bob; slot 3 empty;
/// slot 4: bob; slot 5 empty. Returns the signatures in landing order.
fn build(node: &Node) -> Vec<String> {
    node.produce_block(GENESIS + 1);
    let s = vec![pay(node, &bob(), SOL), pay(node, &carol(), 2 * SOL), pay(node, &bob(), 1_000 * SOL), pay(node, &bob(), 3 * SOL)];
    node.produce_block(GENESIS + 2);
    node.produce_block(GENESIS + 3);
    let mut s = s;
    s.push(pay(node, &bob(), 4 * SOL));
    node.produce_block(GENESIS + 4);
    node.produce_block(GENESIS + 5);
    s
}

fn error(node: &Node, method: &str, params: Value) -> Value {
    let response = call(node, method, params);
    assert!(response.get("result").is_none(), "{method} should fail: {response}");
    response["error"].clone()
}

#[test]
fn get_block_shapes() {
    let dir = temp_dir("get-block");
    let node = open_node(&dir);
    let sigs = build(&node);
    let header = |slot| node.chain().header(slot).cloned().unwrap();

    let block = result(&node, "getBlock", json!([2, {"encoding": "json", "maxSupportedTransactionVersion": 0, "transactionDetails": "full", "rewards": true}]));
    let mut keys: Vec<&str> = block.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["blockHeight", "blockTime", "blockhash", "neuron", "parentSlot", "previousBlockhash", "rewards", "transactions"]);
    let h = header(2);
    assert_eq!(block["blockhash"], h.blockhash.to_string());
    assert_eq!(block["previousBlockhash"], header(1).blockhash.to_string());
    assert_eq!(block["parentSlot"], 1);
    assert_eq!(block["blockHeight"], 2);
    assert_eq!(block["blockTime"], GENESIS + 2);
    assert_eq!(block["rewards"], json!([]));
    assert_eq!(block["neuron"], json!({"stateRoot": hex::encode(h.state_root), "txRoot": hex::encode(h.transactions_root)}));
    assert_ne!(h.transactions_root, [0; 32]);

    // The neuron field is enough to recompute the blockhash (genesis v2).
    let prev = Hash::from_str(block["previousBlockhash"].as_str().unwrap()).unwrap();
    let recomputed = Sha256::new()
        .chain_update(b"neuron-block-v2")
        .chain_update(prev.as_ref())
        .chain_update(2u64.to_le_bytes())
        .chain_update((GENESIS + 2).to_le_bytes())
        .chain_update(hex::decode(block["neuron"]["stateRoot"].as_str().unwrap()).unwrap())
        .chain_update(hex::decode(block["neuron"]["txRoot"].as_str().unwrap()).unwrap())
        .finalize();
    assert_eq!(Hash::new_from_array(recomputed.into()).to_string(), block["blockhash"]);

    // Transactions in block order; each is getTransaction's JSON minus slot and blockTime.
    let txs = block["transactions"].as_array().unwrap();
    assert_eq!(txs.len(), 4);
    for (t, sig) in txs.iter().zip(&sigs[..4]) {
        assert_eq!(t["transaction"]["signatures"], json!([sig]));
        let mut expected = result(&node, "getTransaction", json!([sig, {"maxSupportedTransactionVersion": 0}]));
        let o = expected.as_object_mut().unwrap();
        o.remove("slot");
        o.remove("blockTime");
        assert_eq!(t, &expected);
        assert_eq!(t["version"], "legacy");
    }
    assert_eq!(txs[0]["meta"]["err"], Value::Null);
    assert_eq!(txs[2]["meta"]["err"], json!({"InstructionError": [0, {"Custom": 1}]}), "failed transactions are in the block");
    assert!(txs[0]["meta"]["logMessages"].as_array().unwrap().len() >= 2);

    // transactionDetails: signatures / none / accounts; rewards: false.
    let b = result(&node, "getBlock", json!([2, {"transactionDetails": "signatures", "rewards": false}]));
    assert_eq!(b["signatures"], json!(sigs[..4]));
    assert!(b.get("transactions").is_none() && b.get("rewards").is_none());
    assert_eq!(b["blockhash"], block["blockhash"]);
    let b = result(&node, "getBlock", json!([2, {"transactionDetails": "none"}]));
    assert!(b.get("transactions").is_none() && b.get("signatures").is_none());
    assert_eq!(b["neuron"], block["neuron"]);
    let b = result(&node, "getBlock", json!([2, {"transactionDetails": "accounts"}]));
    let t = &b["transactions"][0];
    assert_eq!(t["transaction"]["accountKeys"][0], json!({"pubkey": alice().pubkey().to_string(), "signer": true, "writable": true, "source": "transaction"}));
    assert_eq!(t["transaction"]["signatures"], json!([sigs[0]]));
    assert_eq!(t["meta"]["fee"], 5_000);
    assert!(t["meta"].get("logMessages").is_none());

    // Other encodings, and the deprecated encoding-string form.
    let b = result(&node, "getBlock", json!([2, {"encoding": "jsonParsed"}]));
    assert_eq!(b["transactions"][0]["transaction"]["message"]["accountKeys"][0]["pubkey"], alice().pubkey().to_string());
    let b = result(&node, "getBlock", json!([2, {"encoding": "base64"}]));
    assert_eq!(b["transactions"][0]["transaction"][1], "base64");
    assert_eq!(result(&node, "getBlock", json!([2, "json"]))["transactions"], block["transactions"]);
}

#[test]
fn empty_blocks_genesis_and_missing_slots() {
    let dir = temp_dir("empty-blocks");
    let node = open_node(&dir);
    build(&node);

    // Heartbeat blocks are real blocks.
    for slot in [1u64, 3, 5] {
        let b = result(&node, "getBlock", json!([slot]));
        assert_eq!(b["transactions"], json!([]), "slot {slot}");
        assert_eq!(b["neuron"]["txRoot"], "00".repeat(32));
        assert_eq!(b["parentSlot"], slot - 1);
        assert_eq!(b["previousBlockhash"], node.chain().header(slot - 1).unwrap().blockhash.to_string());
    }
    assert_eq!(result(&node, "getBlock", json!([3, {"transactionDetails": "signatures"}]))["signatures"], json!([]));

    // Genesis (slot 0).
    let g = result(&node, "getBlock", json!([0]));
    assert_eq!(g["blockhash"], node.chain().genesis_hash().to_string());
    assert_eq!(g["previousBlockhash"], Hash::default().to_string());
    assert_eq!(g["parentSlot"], 0);
    assert_eq!(g["blockHeight"], 0);
    assert_eq!(g["blockTime"], GENESIS);
    assert_eq!(g["neuron"]["stateRoot"], node.chain().genesis.genesis_state_root);

    // Past the tip: Agave's BlockNotAvailable (-32004). No slot below the tip is ever
    // skipped on this chain, so -32007 doesn't arise.
    let e = error(&node, "getBlock", json!([6]));
    assert_eq!(e["code"], -32004);
    assert_eq!(e["message"], "Block not available for slot 6");
    assert_eq!(error(&node, "getBlock", json!([u64::MAX]))["code"], -32004);
    assert_eq!(error(&node, "getBlock", json!([2, {"transactionDetails": "everything"}]))["code"], -32602);
    assert_eq!(error(&node, "getBlock", json!([2, {"encoding": "binary64"}]))["code"], -32602);
    assert_eq!(error(&node, "getBlock", json!(["two"]))["code"], -32602);
}

#[test]
fn get_blocks_and_limits() {
    let dir = temp_dir("get-blocks");
    let node = open_node(&dir);
    build(&node);
    assert_eq!(result(&node, "getBlocks", json!([0])), json!([0, 1, 2, 3, 4, 5]));
    assert_eq!(result(&node, "getBlocks", json!([2, 4])), json!([2, 3, 4]));
    assert_eq!(result(&node, "getBlocks", json!([3, 1_000_000_000])), json!([3, 4, 5]), "end is clamped to the tip");
    assert_eq!(result(&node, "getBlocks", json!([4, 2])), json!([]));
    assert_eq!(result(&node, "getBlocks", json!([9])), json!([]));
    assert_eq!(result(&node, "getBlocks", json!([1, {"commitment": "finalized"}])), json!([1, 2, 3, 4, 5]));
    assert_eq!(result(&node, "getBlocks", json!([1, 2, {"commitment": "confirmed"}])), json!([1, 2]));

    assert_eq!(result(&node, "getBlocksWithLimit", json!([1, 3])), json!([1, 2, 3]));
    assert_eq!(result(&node, "getBlocksWithLimit", json!([4, 10])), json!([4, 5]));
    assert_eq!(result(&node, "getBlocksWithLimit", json!([2, 0])), json!([]));
    assert_eq!(result(&node, "getBlocksWithLimit", json!([0, 500_000])), json!([0, 1, 2, 3, 4, 5]));
    let e = error(&node, "getBlocksWithLimit", json!([0, 500_001]));
    assert_eq!((e["code"].clone(), e["message"].clone()), (json!(-32602), json!("Limit too large; max 500000")));
    assert_eq!(error(&node, "getBlocksWithLimit", json!([0]))["code"], -32602);
    assert_eq!(error(&node, "getBlocks", json!([-1]))["code"], -32602);
    // (The 500,000-slot range cap needs a chain that long: see rpc::tests::block_ranges_follow_agave.)
}

#[test]
fn signatures_for_address_newest_first_with_pagination() {
    let dir = temp_dir("sigs-for-address");
    let node = open_node(&dir);
    let s = build(&node);
    // bob's transactions, newest first: slot 4, then slot 2 from last to first in block.
    let bobs = vec![s[4].clone(), s[3].clone(), s[2].clone(), s[0].clone()];
    let get = |cfg: Value| -> Vec<String> {
        result(&node, "getSignaturesForAddress", json!([bob().to_string(), cfg]))
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["signature"].as_str().unwrap().to_string())
            .collect()
    };

    let all = result(&node, "getSignaturesForAddress", json!([bob().to_string()]));
    assert_eq!(
        all[0],
        json!({"signature": s[4], "slot": 4, "err": null, "memo": null, "blockTime": GENESIS + 4, "confirmationStatus": "finalized"})
    );
    assert_eq!(all[2]["err"], json!({"InstructionError": [0, {"Custom": 1}]}));
    assert_eq!(all[2]["slot"], 2);
    assert_eq!(get(json!({})), bobs);

    // Pagination with before: pages of 2 cover everything once.
    assert_eq!(get(json!({"limit": 2})), bobs[..2]);
    assert_eq!(get(json!({"limit": 2, "before": bobs[1]})), bobs[2..]);
    assert_eq!(get(json!({"limit": 2, "before": bobs[3]})), Vec::<String>::new());
    // until (exclusive), and both together.
    assert_eq!(get(json!({"until": bobs[2]})), bobs[..2]);
    assert_eq!(get(json!({"before": bobs[0], "until": bobs[3]})), bobs[1..3]);
    assert_eq!(get(json!({"until": bobs[0]})), Vec::<String>::new());
    // before / until are positions: carol's transaction (slot 2, between bob's first two).
    assert_eq!(get(json!({"before": s[1]})), [s[0].clone()]);
    assert_eq!(get(json!({"until": s[1]})), bobs[..3]);
    // Unknown signatures: before → nothing, until → no lower bound (as Agave).
    let unknown = Keypair::new().sign_message(b"nope").to_string();
    assert_eq!(get(json!({"before": unknown})), Vec::<String>::new());
    assert_eq!(get(json!({"until": unknown})), bobs);

    // Every account key is indexed: the payer, and the System program.
    assert_eq!(result(&node, "getSignaturesForAddress", json!([alice().pubkey().to_string()])).as_array().unwrap().len(), 5);
    assert_eq!(result(&node, "getSignaturesForAddress", json!(["11111111111111111111111111111111"])).as_array().unwrap().len(), 5);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([carol().to_string()])).as_array().unwrap().len(), 1);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([Pubkey::new_unique().to_string()])), json!([]));

    // Limits.
    assert_eq!(error(&node, "getSignaturesForAddress", json!([bob().to_string(), {"limit": 0}]))["code"], -32602);
    let e = error(&node, "getSignaturesForAddress", json!([bob().to_string(), {"limit": 1001}]));
    assert_eq!(e["message"], "Invalid limit; max 1000");
    assert_eq!(error(&node, "getSignaturesForAddress", json!([bob().to_string(), {"before": "xyz"}]))["code"], -32602);
    assert_eq!(error(&node, "getSignaturesForAddress", json!(["not-a-key"]))["code"], -32602);
}

#[test]
fn the_default_limit_is_1000() {
    let dir = temp_dir("sigs-limit");
    let node = open_node(&dir);
    node.produce_block(GENESIS + 1);
    // Rent-exempt amounts (0.01 SOL + i), each a distinct transaction.
    let sigs: Vec<String> = (1..=1_001).map(|i| pay(&node, &bob(), 10_000_000 + i)).collect();
    let block = node.produce_block(GENESIS + 2);
    assert_eq!(block.transactions.iter().filter(|o| o.processed).count(), 1_001);
    let page = result(&node, "getSignaturesForAddress", json!([bob().to_string()]));
    let page = page.as_array().unwrap();
    assert_eq!(page.len(), 1_000);
    assert_eq!(page[0]["signature"], sigs[1_000], "newest first: last in the block");
    assert_eq!(page[999]["signature"], sigs[1]);
    let rest = result(&node, "getSignaturesForAddress", json!([bob().to_string(), {"before": sigs[1]}]));
    assert_eq!(rest, json!([{"signature": sigs[0], "slot": 2, "err": null, "memo": null, "blockTime": GENESIS + 2, "confirmationStatus": "finalized"}]));
}

#[test]
fn the_index_survives_a_restart() {
    let dir = temp_dir("index-restart");
    let queries = [
        ("getSignaturesForAddress", json!([bob().to_string()])),
        ("getSignaturesForAddress", json!([alice().pubkey().to_string(), {"limit": 3}])),
        ("getBlock", json!([2])),
        ("getBlock", json!([4, {"transactionDetails": "signatures"}])),
        ("getBlocks", json!([0])),
    ];
    let before: Vec<Value> = {
        let node = open_node(&dir);
        build(&node);
        queries.iter().map(|(m, p)| result(&node, m, p.clone())).collect()
    };
    let node = open_node(&dir);
    let after: Vec<Value> = queries.iter().map(|(m, p)| result(&node, m, p.clone())).collect();
    assert_eq!(after, before, "replay rebuilds the blocks and the address index");
    assert_eq!(after[0].as_array().unwrap().len(), 4);

    // New blocks extend it.
    let sig = pay(&node, &bob(), 9 * SOL);
    node.produce_block(GENESIS + 6);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([bob().to_string(), {"limit": 1}]))[0]["signature"], sig);
}

#[test]
fn history_pruning_bounds_blocks_and_the_index() {
    let dir = temp_dir("index-prune");
    let node = open_with(&dir, |o| o.tx_history_slots = Some(3));
    let s = build(&node); // tip 5: slots 2..5 are held, then 3..5 after the next block
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), 2);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([bob().to_string()])).as_array().unwrap().len(), 4);

    node.produce_block(GENESIS + 6); // tip 6: slot 2 is pruned
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), 3);
    assert_eq!(result(&node, "minimumLedgerSlot", json!([])), 3);
    let only = result(&node, "getSignaturesForAddress", json!([bob().to_string()]));
    assert_eq!(only.as_array().unwrap().iter().map(|e| e["signature"].clone()).collect::<Vec<_>>(), [json!(s[4])]);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([carol().to_string()])), json!([]));
    // A pruned `before` is unknown: nothing.
    assert_eq!(result(&node, "getSignaturesForAddress", json!([bob().to_string(), {"before": s[0]}])), json!([]));
    let e = error(&node, "getBlock", json!([2]));
    assert_eq!((e["code"].clone(), e["message"].clone()), (json!(-32001), json!("Block 2 cleaned up, does not exist on node. First available block: 3")));
    assert_eq!(result(&node, "getBlocks", json!([0])), json!([3, 4, 5, 6]));
    assert_eq!(result(&node, "getBlocksWithLimit", json!([0, 2])), json!([3, 4]));
    assert_eq!(result(&node, "getBlock", json!([4, {"transactionDetails": "signatures"}]))["signatures"], json!([s[4]]));

    // Once everything is pruned the index is empty: it doesn't keep keys forever.
    for i in 0..4 {
        node.produce_block(GENESIS + 7 + i);
    }
    assert_eq!(result(&node, "getSignaturesForAddress", json!([bob().to_string()])), json!([]));
    assert_eq!(node.chain().indexed_address_count(), 0);
    drop(node);

    // A restart with the same setting prunes the same way while replaying.
    let node = open_with(&dir, |o| o.tx_history_slots = Some(3));
    assert_eq!(node.chain().indexed_address_count(), 0);
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), 7);
    drop(node);
    // Without pruning, the full history is back (the log has everything).
    let node = open_node(&dir);
    assert_eq!(result(&node, "getSignaturesForAddress", json!([bob().to_string()])).as_array().unwrap().len(), 4);
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), 0);
}

#[test]
fn full_blocks_are_bounded_by_max_response_bytes() {
    let dir = temp_dir("block-bound");
    let node = open_with(&dir, |o| o.rpc.max_response_bytes = 1_000);
    build(&node);
    let e = error(&node, "getBlock", json!([2]));
    assert_eq!(e["code"], -32012);
    assert!(e["message"].as_str().unwrap().contains("use \"signatures\" and getTransaction"), "{e}");
    // The lighter modes, and getTransaction one by one, still work.
    let sigs = result(&node, "getBlock", json!([2, {"transactionDetails": "signatures"}]))["signatures"].clone();
    assert_eq!(sigs.as_array().unwrap().len(), 4);
    assert!(result(&node, "getTransaction", json!([sigs[0]])).is_object());
    assert_eq!(result(&node, "getBlock", json!([1]))["transactions"], json!([]), "an empty block always fits");
}

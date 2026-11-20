//! Persistence and replay: every state change goes through a recorded block, so a
//! data dir re-executes to the same chain, and tampering is caught.

mod common;

use {
    common::*,
    neuron_node::{replay_data_dir, store, Mismatch, Node},
    serde_json::{json, Value},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
    solana_transaction::Transaction,
    std::{io::Write, path::PathBuf, process::Command},
};

/// Transfers, a failing transfer, a token mint with CPIs, and an airdrop over a few blocks.
fn build_chain(node: &Node) -> Vec<String> {
    let alice = alice();
    let bob = bob();
    let mint = mint();
    let mut sigs = Vec::new();
    let mut t = GENESIS + 1;
    let mut produce = |node: &Node| {
        t += 1;
        node.produce_block(t);
    };

    produce(node); // slot 1: programs become usable
    let bh = node.chain().rollup.latest_blockhash();
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, SOL)], Some(&alice.pubkey()), &[&alice], bh);
    sigs.push(node.submit(tx).unwrap().to_string());
    // Fails on-chain (pays only the fee): more than alice has.
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, 1_000 * SOL)], Some(&alice.pubkey()), &[&alice], bh);
    sigs.push(node.submit(tx).unwrap().to_string());
    produce(node);

    let bh = node.chain().rollup.latest_blockhash();
    let rent = solana_rent::Rent::default().minimum_balance(82);
    let tx = Transaction::new_signed_with_payer(
        &[
            create_account(&alice.pubkey(), &mint.pubkey(), rent, 82, &TOKEN),
            initialize_mint2(&mint.pubkey(), &alice.pubkey(), 6),
            create_ata(&alice.pubkey(), &bob, &mint.pubkey()),
            mint_to(&mint.pubkey(), &ata(&bob, &mint.pubkey()), &alice.pubkey(), 5_000_000),
        ],
        Some(&alice.pubkey()),
        &[&alice, &mint],
        bh,
    );
    sigs.push(node.submit(tx).unwrap().to_string());
    sigs.push(node.request_airdrop(&bob, 3 * SOL).unwrap().to_string());
    produce(node);
    produce(node); // empty
    sigs
}

fn bob() -> Pubkey {
    keypair(2).pubkey()
}

fn mint() -> Keypair {
    Keypair::new_from_array([7; 32])
}

fn blocks_file(dir: &PathBuf) -> PathBuf {
    store::blocks_path(&dir.join("data"))
}

#[test]
fn restart_rebuilds_the_same_state_from_the_data_dir() {
    let dir = temp_dir("restart");
    let bob_ata = ata(&bob(), &mint().pubkey());
    let balances = |node: &Node| {
        (
            result(node, "getBalance", json!([bob().to_string()]))["value"].clone(),
            result(node, "getTokenAccountBalance", json!([bob_ata.to_string()]))["value"]["amount"].clone(),
        )
    };
    let (root, slot, hash, sigs, before) = {
        let node = open_node(&dir);
        let sigs = build_chain(&node);
        let statuses = result(&node, "getSignatureStatuses", json!([sigs]));
        for (i, s) in statuses["value"].as_array().unwrap().iter().enumerate() {
            assert_eq!(s["confirmationStatus"], "finalized", "tx {i}: {s}");
        }
        assert!(statuses["value"][1]["err"].is_object(), "the overdraft fails on-chain");
        let before = balances(&node);
        assert_eq!(before, (json!(4 * SOL), json!("5000000")), "1 SOL transfer + 3 SOL airdrop, 5 tokens");
        let chain = node.chain();
        (chain.rollup.state_root(), chain.slot(), chain.tip().blockhash, sigs, before)
    };
    assert_eq!(slot, 4);

    // Restart from disk: replayed to the same tip and state root, indexes rebuilt.
    let node = open_node(&dir);
    assert_eq!(node.chain().slot(), slot);
    assert_eq!(node.chain().rollup.state_root(), root);
    assert_eq!(node.chain().tip().blockhash, hash);
    assert_eq!(balances(&node), before);
    let tx = result(&node, "getTransaction", json!([sigs[2], {"encoding": "json"}]));
    assert_eq!(tx["slot"], 3);
    assert!(tx["meta"]["logMessages"].as_array().unwrap().iter().any(|l| l.as_str().unwrap().contains("Tokenkeg")));

    // And it keeps producing on top.
    let block = node.produce_block(GENESIS + 100);
    assert_eq!(block.slot, slot + 1);
    assert_eq!(block.parent_blockhash, hash);
    drop(node);

    let replayed = replay_data_dir(&dir.join("data"), |_| {}).unwrap();
    assert_eq!(replayed.blocks, 5);
    assert_eq!(replayed.chain.tip().blockhash, block.blockhash);
}

/// Rewrite one field of the block at `slot` in blocks.jsonl.
fn tamper(dir: &PathBuf, slot: u64, mut f: impl FnMut(&mut Value)) {
    let path = blocks_file(dir);
    let text = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<String> = text
        .lines()
        .map(|line| {
            let mut v: Value = serde_json::from_str(line).unwrap();
            if v["slot"] == slot {
                f(&mut v);
            }
            v.to_string()
        })
        .collect();
    std::fs::write(&path, lines.join("\n") + "\n").unwrap();
}

fn mismatch(dir: &PathBuf) -> Mismatch {
    let err = replay_data_dir(&dir.join("data"), |_| {}).err().expect("replay must fail");
    err.downcast::<Mismatch>().expect("a block mismatch")
}

#[test]
fn replay_detects_a_corrupted_block() {
    let base = temp_dir("corrupt");
    {
        let node = open_node(&base);
        build_chain(&node);
    }
    assert!(replay_data_dir(&base.join("data"), |_| {}).is_ok());
    let fresh = |name: &str| {
        let dir = temp_dir(name);
        let copy = |from: &PathBuf, to: &PathBuf| {
            std::fs::create_dir_all(to.join("programs")).unwrap();
            for entry in ["genesis.json", "blocks.jsonl"] {
                std::fs::copy(from.join(entry), to.join(entry)).unwrap();
            }
            for entry in std::fs::read_dir(from.join("programs")).unwrap() {
                let entry = entry.unwrap();
                std::fs::copy(entry.path(), to.join("programs").join(entry.file_name())).unwrap();
            }
        };
        copy(&base.join("data"), &dir.join("data"));
        dir
    };

    // A recorded state root that isn't what the block produces.
    let dir = fresh("corrupt-root");
    tamper(&dir, 2, |b| b["state_root"] = json!("00".repeat(32)));
    let m = mismatch(&dir);
    assert_eq!(m.slot, 2);
    assert!(m.to_string().contains("state_root"), "{m}");

    // A different timestamp changes the blockhash (the clock is part of the block).
    let dir = fresh("corrupt-time");
    tamper(&dir, 3, |b| b["unix_timestamp"] = json!(b["unix_timestamp"].as_i64().unwrap() + 1));
    let m = mismatch(&dir);
    assert_eq!(m.slot, 3);
    assert!(m.to_string().contains("blockhash"), "{m}");

    // A transaction's bytes altered (one lamport more): its signature no longer
    // verifies, so it doesn't execute and the state diverges.
    let dir = fresh("corrupt-tx");
    tamper(&dir, 2, |b| {
        let raw = neuron_node::util::unb64(b["transactions"][0]["tx"].as_str().unwrap()).unwrap();
        let mut tx: Transaction = bincode::deserialize(&raw).unwrap();
        let data = &mut tx.message.instructions[0].data;
        data[4] = data[4].wrapping_add(1); // lamports, little-endian, after the u32 tag
        b["transactions"][0]["tx"] = json!(neuron_node::util::b64(&bincode::serialize(&tx).unwrap()));
    });
    let m = mismatch(&dir);
    assert_eq!(m.slot, 2);
    assert!(m.to_string().contains("state_root"), "{m}");

    // A node refuses to start on a tampered data dir.
    let config = genesis_config(&dir);
    assert!(Node::open(options(&dir), Some(&config), Some(faucet())).is_err());

    // The CLI exits non-zero and prints the first mismatch.
    let out = Command::new(env!("CARGO_BIN_EXE_neuron-node"))
        .args(["replay", "--data-dir"])
        .arg(dir.join("data"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("mismatch at slot 2"), "{stderr}");

    let out = Command::new(env!("CARGO_BIN_EXE_neuron-node"))
        .args(["replay", "--data-dir"])
        .arg(base.join("data"))
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("replayed 4 blocks"));
}

#[test]
fn an_interrupted_append_is_dropped_on_restart() {
    let dir = temp_dir("torn");
    let tip = {
        let node = open_node(&dir);
        build_chain(&node);
        let tip = node.chain().tip().blockhash;
        tip
    };
    // A crash mid-write leaves a partial, unterminated line.
    let mut f = std::fs::OpenOptions::new().append(true).open(blocks_file(&dir)).unwrap();
    f.write_all(br#"{"slot":5,"unix_timestamp":17"#).unwrap();
    drop(f);

    let node = open_node(&dir);
    assert_eq!(node.chain().slot(), 4);
    assert_eq!(node.chain().tip().blockhash, tip);
    node.produce_block(GENESIS + 50);
    drop(node);
    let replayed = replay_data_dir(&dir.join("data"), |_| {}).unwrap();
    assert_eq!(replayed.blocks, 5);
    assert!(replayed.torn_tail.is_none());
}

#[test]
fn genesis_is_pinned_by_program_hash() {
    let dir = temp_dir("genesis");
    drop(open_node(&dir));
    let program = std::fs::read_dir(dir.join("data/programs")).unwrap().next().unwrap().unwrap().path();
    let mut elf = std::fs::read(&program).unwrap();
    elf[100] ^= 1;
    std::fs::write(&program, elf).unwrap();
    let err = replay_data_dir(&dir.join("data"), |_| {}).err().unwrap();
    assert!(err.to_string().contains("sha256"), "{err}");
}

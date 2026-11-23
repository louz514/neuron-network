//! Snapshots and the bounded block log: a chain that keeps going across restarts without
//! re-executing its whole history, on a bounded disk.

mod common;

use {
    common::*,
    neuron_node::{
        chain::replay_data_dir_from,
        config::StorageConfig,
        replay_data_dir, restore_data_dir,
        snapshot::{self, Snapshot},
        store, Node, NodeOptions,
    },
    serde_json::{json, Value},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
    solana_transaction::Transaction,
    std::path::{Path, PathBuf},
};

const EVERY: u64 = 4;

fn storage(archive_max_bytes: u64) -> StorageConfig {
    StorageConfig { snapshot_every_slots: EVERY, snapshots_keep: 2, archive_max_bytes }
}

fn open(dir: &PathBuf, storage: StorageConfig, tx_history_slots: Option<u64>) -> Node {
    let config = genesis_config(dir);
    let options = NodeOptions { storage: Some(storage), tx_history_slots, ..options(dir) };
    Node::open(options, Some(&config), Some(faucet())).unwrap()
}

fn data(dir: &Path) -> PathBuf {
    dir.join("data")
}

fn mint() -> Keypair {
    Keypair::new_from_array([7; 32])
}

fn bob() -> Pubkey {
    keypair(2).pubkey()
}

/// `n` blocks, each with a transfer; block 3 also creates a token mint and bob's token
/// account (CPIs, and return data from the token program). Returns every signature.
fn grow(node: &Node, n: u64, t0: i64) -> Vec<String> {
    let alice = alice();
    let mut sigs = Vec::new();
    for i in 0..n {
        let slot = node.chain().slot() + 1;
        let bh = node.chain().rollup.latest_blockhash();
        let pay = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob(), SOL / 10 + slot)], Some(&alice.pubkey()), &[&alice], bh);
        sigs.push(node.submit(pay).unwrap().to_string());
        if slot == 3 {
            let mint = mint();
            let rent = solana_rent::Rent::default().minimum_balance(82);
            let tx = Transaction::new_signed_with_payer(
                &[
                    create_account(&alice.pubkey(), &mint.pubkey(), rent, 82, &TOKEN),
                    initialize_mint2(&mint.pubkey(), &alice.pubkey(), 6),
                    create_ata(&alice.pubkey(), &bob(), &mint.pubkey()),
                    mint_to(&mint.pubkey(), &ata(&bob(), &mint.pubkey()), &alice.pubkey(), 5_000_000),
                ],
                Some(&alice.pubkey()),
                &[&alice, &mint],
                bh,
            );
            sigs.push(node.submit(tx).unwrap().to_string());
        }
        node.produce_block(t0 + i as i64);
    }
    sigs
}

fn get_tx(node: &Node, sig: &str) -> Value {
    result(node, "getTransaction", json!([sig, {"encoding": "json", "maxSupportedTransactionVersion": 0}]))
}

fn state(node: &Node) -> (u64, [u8; 32], String, Value) {
    let chain = node.chain();
    let tip = chain.tip().clone();
    drop(chain);
    let bob_balance = result(node, "getBalance", json!([bob().to_string()]))["value"].clone();
    (tip.slot, tip.state_root, tip.blockhash.to_string(), bob_balance)
}

#[test]
fn a_restart_starts_from_the_last_snapshot_and_keeps_its_history() {
    let dir = temp_dir("snap-restart");
    let (before, sigs, token_tx) = {
        let node = open(&dir, storage(0), None);
        let sigs = grow(&node, 10, GENESIS + 1);
        node.save_snapshot().unwrap(); // what a stop does
        node.wait_for_upkeep();
        let token_tx = get_tx(&node, &sigs[3]);
        assert!(token_tx["meta"]["innerInstructions"].as_array().is_some_and(|a| !a.is_empty()), "{token_tx}");
        (state(&node), sigs, token_tx)
    };
    assert_eq!(before.0, 10);
    let slots: Vec<u64> = snapshot::list(&data(&dir)).unwrap().iter().map(|(s, _)| *s).collect();
    assert_eq!(slots, vec![8, 10], "every 4 slots and at the stop, the newest 2 kept");
    let archives = store::list_archives(&data(&dir)).unwrap();
    assert!(archives.iter().all(|a| a.compressed), "{archives:?}");
    assert_eq!(archives.last().unwrap().last, 10);

    // From the snapshot at slot 10: nothing re-executed, and the history before it is back.
    let replayed = restore_data_dir(&data(&dir), None, None, |_| {}).unwrap();
    assert_eq!((replayed.from_snapshot, replayed.blocks, replayed.history), (Some(10), 0, 10));
    drop(replayed);

    let node = open(&dir, storage(0), None);
    assert_eq!(state(&node), before);
    // Lookups from before the restart answer exactly as they did, CPIs and all.
    assert_eq!(get_tx(&node, &sigs[3]), token_tx);
    for sig in &sigs {
        assert!(get_tx(&node, sig).is_object(), "{sig}");
    }
    assert_eq!(result(&node, "getTransactionCount", json!([])), json!(sigs.len()));
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), json!(0), "every block back to genesis, as before");
    let block = result(&node, "getBlock", json!([3, {"transactionDetails": "signatures", "rewards": false}]));
    assert_eq!(block["signatures"].as_array().unwrap().len(), 2);

    // It carries on, and a full replay from genesis agrees.
    let more = grow(&node, 3, GENESIS + 100);
    let after = state(&node);
    node.wait_for_upkeep();
    drop(node);
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!(replayed.blocks, 13);
    assert_eq!(replayed.chain.tip().blockhash.to_string(), after.2);
    assert_eq!(replayed.chain.tip().state_root, after.1);
    let full = Node::open(options(&dir), Some(&genesis_config(&dir)), Some(faucet())).unwrap();
    assert_eq!(get_tx(&full, &more[0])["slot"], 11);
}

#[test]
fn a_crash_re_executes_only_the_blocks_after_the_last_snapshot() {
    let dir = temp_dir("snap-crash");
    let before = {
        let node = open(&dir, storage(0), None);
        grow(&node, 10, GENESIS + 1);
        node.wait_for_upkeep();
        state(&node) // dropped without a final snapshot, as in a crash
    };
    let replayed = restore_data_dir(&data(&dir), None, None, |_| {}).unwrap();
    assert_eq!((replayed.from_snapshot, replayed.blocks), (Some(8), 2));
    assert_eq!(replayed.active_first, Some(9));
    drop(replayed);
    let node = open(&dir, storage(0), None);
    assert_eq!(state(&node), before);
    // The next block follows on, and the log rolls over at the next snapshot.
    grow(&node, 2, GENESIS + 50);
    node.wait_for_upkeep();
    assert_eq!(store::list_archives(&data(&dir)).unwrap().last().unwrap().last, 12);
}

#[test]
fn a_damaged_snapshot_is_skipped_for_an_older_one() {
    let dir = temp_dir("snap-damaged");
    let before = {
        let node = open(&dir, storage(0), None);
        grow(&node, 9, GENESIS + 1);
        node.wait_for_upkeep();
        state(&node)
    };
    let snaps = snapshot::list(&data(&dir)).unwrap();
    assert_eq!(snaps.iter().map(|(s, _)| *s).collect::<Vec<_>>(), vec![4, 8]);
    let newest = &snaps[1].1;
    let mut bytes = std::fs::read(newest).unwrap();
    let at = bytes.len() / 2;
    bytes[at] ^= 1;
    std::fs::write(newest, &bytes).unwrap();
    assert!(Snapshot::read(newest).unwrap_err().to_string().contains(&newest.display().to_string()));

    let replayed = restore_data_dir(&data(&dir), None, None, |_| {}).unwrap();
    assert_eq!((replayed.from_snapshot, replayed.blocks), (Some(4), 5));
    drop(replayed);
    assert_eq!(state(&open(&dir, storage(0), None)), before);
}

#[test]
fn a_snapshot_from_another_chain_is_refused() {
    let dir = temp_dir("snap-other");
    let other = temp_dir("snap-other-chain");
    {
        let node = open(&dir, storage(0), None);
        grow(&node, 4, GENESIS + 1);
        node.wait_for_upkeep();
    }
    {
        // Same accounts, another genesis time: another chain.
        let mut config = genesis_config(&other);
        config.genesis_time = Some(GENESIS + 7);
        let node = Node::open(NodeOptions { storage: Some(storage(0)), ..options(&other) }, Some(&config), Some(faucet())).unwrap();
        grow(&node, 4, GENESIS + 8);
        node.wait_for_upkeep();
    }
    let theirs = snapshot::list(&data(&other)).unwrap().pop().unwrap().1;
    let snap = Snapshot::read(&theirs).unwrap();
    let err = replay_data_dir_from(&data(&dir), snap, |_| {}).err().expect("refused").to_string();
    assert!(err.contains("belongs to the chain with genesis"), "{err}");
}

#[test]
fn old_archives_go_past_the_budget_but_never_past_the_oldest_snapshot() {
    let dir = temp_dir("snap-prune");
    let before = {
        let node = open(&dir, storage(1), Some(6));
        grow(&node, 14, GENESIS + 1);
        node.save_snapshot().unwrap();
        node.wait_for_upkeep();
        state(&node)
    };
    // Snapshots at 12 and 14 are kept; every archive the one at 12 covers went.
    let snaps: Vec<u64> = snapshot::list(&data(&dir)).unwrap().iter().map(|(s, _)| *s).collect();
    assert_eq!(snaps, vec![12, 14]);
    let archives = store::list_archives(&data(&dir)).unwrap();
    assert_eq!(archives.iter().map(|a| (a.first, a.last)).collect::<Vec<_>>(), vec![(13, 14)]);

    // Genesis can't be replayed any more, the oldest snapshot can.
    let err = replay_data_dir(&data(&dir), |_| {}).err().expect("blocks were pruned").to_string();
    assert!(err.contains("has no blocks 1..12"), "{err}");
    let oldest = Snapshot::read(&snapshot::list(&data(&dir)).unwrap()[0].1).unwrap();
    let replayed = replay_data_dir_from(&data(&dir), oldest, |_| {}).unwrap();
    assert_eq!(replayed.blocks, 2);
    assert_eq!(replayed.chain.tip().state_root, before.1);
    drop(replayed);

    // A restart has the history the log still holds: back to slot 13.
    let node = open(&dir, storage(1), Some(6));
    assert_eq!(state(&node), before);
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), json!(13));
    assert!(result(&node, "getBlockTime", json!([13])).is_i64());
    assert!(call(&node, "getBlockTime", json!([12])).get("error").is_some());
}

#[test]
fn headers_are_kept_only_as_long_as_transactions() {
    let dir = temp_dir("snap-headers");
    let node = open(&dir, StorageConfig { snapshot_every_slots: 1_000, snapshots_keep: 2, archive_max_bytes: 0 }, Some(5));
    grow(&node, 12, GENESIS + 1);
    assert_eq!(result(&node, "getFirstAvailableBlock", json!([])), json!(7));
    assert!(result(&node, "getBlockTime", json!([7])).is_i64());
    assert!(call(&node, "getBlockTime", json!([6])).get("error").is_some());
    assert!(result(&node, "getBlockTime", json!([0])).is_i64(), "genesis stays");
    assert_eq!(result(&node, "getBlocks", json!([0, 20])), json!([7, 8, 9, 10, 11, 12]));
}

#[test]
fn the_snapshot_format_round_trips_and_rejects_damage() {
    let dir = temp_dir("snap-format");
    let node = open(&dir, storage(0), None);
    grow(&node, 5, GENESIS + 1);
    let snap = node.chain().snapshot();
    assert_eq!(snap.slot(), 5);
    assert!(snap.changed.iter().any(|(k, _)| *k == bob()), "bob's account is new since genesis");
    assert!(snap.changed.len() < node.chain().rollup.state_leaves().len(), "unchanged genesis accounts stay out");
    let bytes = snap.encode();
    let back = Snapshot::decode(&bytes).unwrap();
    assert_eq!(back.encode(), bytes);
    assert_eq!(back.meta, snap.meta);
    for cut in [bytes.len() - 1, 40, 4] {
        assert!(Snapshot::decode(&bytes[..cut]).is_err());
    }
}

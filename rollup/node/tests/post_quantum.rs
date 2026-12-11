//! Post-quantum keys in the node: switched on by `[upgrades]`, recorded in the data dir's
//! `genesis.json`, and applied from the same block by every later start, restore and replay.
//! (What the keys themselves do is tested in the sequencer: `sequencer/tests/post_quantum.rs`.)

mod common;

use {
    base64::Engine,
    common::*,
    ml_dsa::{signature::Keypair as _, MlDsa44, SigningKey},
    neuron_node::{
        chain::replay_data_dir_from,
        config::{StorageConfig, UpgradesConfig},
        genesis::Genesis,
        node::SubmitError,
        replay_data_dir, restore_data_dir,
        snapshot::{self, Snapshot},
        Mismatch, Node, NodeOptions,
    },
    neuron_sequencer::{
        pq::{self, SCHEME_ML_DSA_44},
        Block,
    },
    serde_json::{json, Value},
    solana_hash::Hash,
    solana_instruction::Instruction,
    solana_keypair::Keypair,
    solana_message::Message,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account_with_seed, transfer},
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::path::{Path, PathBuf},
};

const ON: UpgradesConfig = UpgradesConfig { post_quantum_keys: true, big_models: false };
const OFF: UpgradesConfig = UpgradesConfig { post_quantum_keys: false, big_models: false };
const NATIVE_LOADER: &str = "NativeLoader1111111111111111111111111111111";

// ----- helpers -----

fn try_open(dir: &PathBuf, upgrades: UpgradesConfig, storage: Option<StorageConfig>) -> anyhow::Result<Node> {
    let config = genesis_config(dir);
    Node::open(NodeOptions { upgrades, storage, ..options(dir) }, Some(&config), Some(faucet()))
}

fn open(dir: &PathBuf, upgrades: UpgradesConfig, storage: Option<StorageConfig>) -> Node {
    try_open(dir, upgrades, storage).unwrap()
}

fn data(dir: &Path) -> PathBuf {
    dir.join("data")
}

fn genesis_bytes(dir: &Path) -> Vec<u8> {
    std::fs::read(Genesis::path(&data(dir))).unwrap()
}

fn genesis_json(dir: &Path) -> Value {
    serde_json::from_slice(&genesis_bytes(dir)).unwrap()
}

/// A deterministic ML-DSA-44 key pair.
struct PqKey {
    signing: SigningKey<MlDsa44>,
    public: Vec<u8>,
    hash: [u8; 32],
}

fn pq_key(n: u8) -> PqKey {
    let signing = SigningKey::<MlDsa44>::from_seed(&[n; 32].into());
    let public = signing.verifying_key().encode().to_vec();
    let hash = pq::key_hash(SCHEME_ML_DSA_44, &public);
    PqKey { signing, public, hash }
}

impl PqKey {
    /// This key's signature for the attestation in `message` that is for `signer` and names
    /// the key `named` (its own hash, unless a test is forging).
    fn attest(&self, message: &Message, signer: &Pubkey, named: &[u8; 32]) -> Vec<u8> {
        let digest = pq::signing_digest(&pq::message_digest(message), signer, named);
        self.signing.expanded_key().sign_deterministic(&digest, pq::SIGNING_CONTEXT).expect("signs").encode().to_vec()
    }
}

fn blockhash(node: &Node) -> Hash {
    node.chain().rollup.latest_blockhash()
}

/// `ixs` paid and signed by `payer`, with its post-quantum attestation when `key` is given.
fn build(blockhash: Hash, payer: &Keypair, ixs: &[Instruction], key: Option<&PqKey>) -> Transaction {
    let me = payer.pubkey();
    let mut all = Vec::new();
    if let Some(key) = key {
        all.push(pq::instruction::attest(&me, SCHEME_ML_DSA_44, &key.hash, &[0u8; pq::ML_DSA_44_SIGNATURE_LEN]));
    }
    all.extend_from_slice(ixs);
    let mut message = Message::new_with_blockhash(&all, Some(&me), &blockhash);
    if let Some(key) = key {
        let signature = key.attest(&message, &me, &key.hash);
        assert!(pq::instruction::set_attestation_signature(&mut message, &me, &key.hash, &signature));
    }
    Transaction::new(&[payer], message, blockhash)
}

/// Create `owner`'s record and register `key` in it.
fn register(blockhash: Hash, owner: &Keypair, key: &PqKey) -> Transaction {
    let me = owner.pubkey();
    let space = pq::record_size(SCHEME_ML_DSA_44).unwrap();
    let create = create_account_with_seed(
        &me,
        &pq::record_address(&me),
        &me,
        pq::RECORD_SEED,
        solana_rent::Rent::default().minimum_balance(space),
        space as u64,
        &pq::PROGRAM_ID,
    );
    build(blockhash, owner, &[create, pq::instruction::register(&me, SCHEME_ML_DSA_44, &key.public)], Some(key))
}

fn require(blockhash: Hash, owner: &Keypair, key: &PqKey) -> Transaction {
    build(blockhash, owner, &[pq::instruction::set_required(&owner.pubkey(), true, &key.hash)], Some(key))
}

fn bob() -> Pubkey {
    keypair(2).pubkey()
}

/// A payment from `payer` to bob, a different amount each slot (so no two are the same).
fn pay(node: &Node, payer: &Keypair, key: Option<&PqKey>) -> Transaction {
    let lamports = SOL / 100 + node.chain().slot();
    build(blockhash(node), payer, &[transfer(&payer.pubkey(), &bob(), lamports)], key)
}

/// The next block, holding `txs`, each of which must be accepted and succeed.
#[track_caller]
fn next_block(node: &Node, txs: Vec<Transaction>) -> Block {
    for tx in txs {
        if let Err(e) = node.submit(tx) {
            panic!("not accepted: {e}");
        }
    }
    // Its own statement: the chain's read lock must be released before a block is produced.
    let time = GENESIS + node.chain().slot() as i64 + 1;
    let block = node.produce_block(time);
    for (i, t) in block.transactions.iter().enumerate() {
        assert!(t.status.is_ok(), "slot {} tx {i}: {:?}\n{}", block.slot, t.status, t.logs.join("\n"));
    }
    block
}

fn tip(node: &Node) -> (u64, String, [u8; 32]) {
    let chain = node.chain();
    let tip = chain.tip();
    (tip.slot, tip.blockhash.to_string(), tip.state_root)
}

/// The program's account as the RPC reports it (null: none).
fn program(node: &Node) -> Value {
    result(node, "getAccountInfo", json!([pq::PROGRAM_ID.to_string(), {"encoding": "base64"}]))["value"].clone()
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn send(node: &Node, tx: &Transaction, skip_preflight: bool) -> Value {
    let wire = b64(&bincode::serialize(tx).unwrap());
    call(node, "sendTransaction", json!([wire, {"encoding": "base64", "skipPreflight": skip_preflight}]))
}

/// `tx` is refused when submitted, as a signature failure that says why.
#[track_caller]
fn assert_refused(node: &Node, tx: &Transaction, why: &str) {
    match node.submit(tx.clone()) {
        Err(SubmitError::Rejected(r)) => {
            assert_eq!(r.error, TransactionError::SignatureFailure, "{r}");
            assert!(r.detail.as_deref().is_some_and(|d| d.contains(why)), "{r}");
        }
        Err(e) => panic!("refused for another reason: {e}"),
        Ok(_) => panic!("accepted"),
    }
    assert_eq!(node.mempool_len(), 0, "nothing was queued");
    // Over the RPC, preflight or not: Solana's code for a bad signature, and the reason.
    for skip_preflight in [false, true] {
        let response = send(node, tx, skip_preflight);
        assert_eq!(response["error"]["code"], -32003, "{response}");
        assert!(response["error"]["message"].as_str().is_some_and(|m| m.contains(why)), "{response}");
    }
}

const REQUIRED: &str = "requires its post-quantum key";

// ----- a new chain -----

#[test]
fn a_new_chain_has_them_from_genesis() {
    let (dir, plain_dir) = (temp_dir("pq-new"), temp_dir("pq-new-plain"));
    let node = open(&dir, ON, None);
    let genesis = genesis_json(&dir);
    assert_eq!(genesis["version"], 3);
    assert_eq!(genesis["upgrades"], json!({"post_quantum_keys": 0}));
    assert_eq!(program(&node)["executable"], true);
    assert_eq!(program(&node)["owner"], NATIVE_LOADER);

    // The same config without the upgrade is a different genesis state: another chain,
    // and its genesis file is exactly what it was before upgrades existed.
    let plain = open(&plain_dir, OFF, None);
    assert_ne!(node.chain().genesis_hash(), plain.chain().genesis_hash());
    assert_eq!(genesis_json(&plain_dir)["version"], 2);
    assert!(genesis_json(&plain_dir).get("upgrades").is_none());
    assert_eq!(program(&plain), Value::Null);
    drop(plain);

    // Keys work from the first block.
    let (alice, key) = (alice(), pq_key(1));
    assert_eq!(next_block(&node, vec![register(blockhash(&node), &alice, &key)]).slot, 1);
    next_block(&node, vec![require(blockhash(&node), &alice, &key)]);
    assert_refused(&node, &pay(&node, &alice, None), REQUIRED);
    next_block(&node, vec![pay(&node, &alice, Some(&key))]);
    let (before, file) = (tip(&node), genesis_bytes(&dir));
    drop(node);

    // A restart is the same chain whether the config still asks for the upgrade or not.
    for upgrades in [OFF, ON] {
        let node = open(&dir, upgrades, None);
        assert_eq!(tip(&node), before);
        assert_eq!(genesis_bytes(&dir), file, "genesis.json isn't rewritten");
        assert_refused(&node, &pay(&node, &alice, None), REQUIRED);
    }
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!((replayed.blocks, replayed.chain.tip().blockhash.to_string()), (3, before.1));
}

// ----- a chain that was already running -----

#[test]
fn an_existing_chain_takes_them_on_from_its_next_block() {
    let dir = temp_dir("pq-upgrade");
    let (alice, key, other_key) = (alice(), pq_key(1), pq_key(2));

    // Four blocks on a chain that knows nothing about post-quantum keys.
    let node = open(&dir, OFF, None);
    for _ in 0..4 {
        next_block(&node, vec![pay(&node, &alice, None)]);
    }
    let genesis_hash = node.chain().genesis_hash();
    let (before, old_file) = (tip(&node), genesis_bytes(&dir));
    assert_eq!(before.0, 4);
    assert_eq!(genesis_json(&dir)["version"], 2);
    drop(node);

    // Restarting without asking for the upgrade leaves everything alone.
    let node = open(&dir, OFF, None);
    assert_eq!(genesis_bytes(&dir), old_file);
    assert_eq!(node.chain().genesis.upgrades.post_quantum_keys, None);
    drop(node);

    // Asking for it: slot 5, the block after the tip, is written into genesis.json. Nothing
    // else in the file changes, and neither do the blocks so far or the genesis hash.
    let node = open(&dir, ON, None);
    let genesis = genesis_json(&dir);
    assert_eq!(genesis["version"], 3);
    assert_eq!(genesis["upgrades"], json!({"post_quantum_keys": 5}));
    let mut rest = genesis.clone();
    rest.as_object_mut().unwrap().remove("upgrades");
    rest["version"] = json!(2);
    assert_eq!(rest, serde_json::from_slice::<Value>(&old_file).unwrap());
    assert_eq!(node.chain().genesis.upgrades.post_quantum_keys, Some(5));
    assert_eq!(node.chain().genesis_hash(), genesis_hash);
    assert_eq!(tip(&node), before);
    assert_eq!(program(&node), Value::Null, "the program appears with slot 5's block, not before");

    // Slot 5 is the first block with keys: a registration sent now lands in it.
    let block = next_block(&node, vec![register(blockhash(&node), &alice, &key)]);
    assert_eq!(block.slot, 5);
    assert_eq!(program(&node)["owner"], NATIVE_LOADER);
    // An attestation costs one more signature fee, and the fee RPC knows it.
    let attested = pay(&node, &alice, Some(&key));
    let fee = result(&node, "getFeeForMessage", json!([b64(&bincode::serialize(&attested.message).unwrap())]));
    assert_eq!(fee["value"], 10_000);
    // Until alice requires her key, she can still sign with Ed25519 alone.
    next_block(&node, vec![pay(&node, &alice, None), require(blockhash(&node), &alice, &key)]);
    assert_refused(&node, &pay(&node, &alice, None), REQUIRED);
    // An attestation that names her key but was signed by another one.
    let mut forged = pay(&node, &alice, Some(&key));
    let by_other = other_key.attest(&forged.message, &alice.pubkey(), &key.hash);
    assert!(pq::instruction::set_attestation_signature(&mut forged.message, &alice.pubkey(), &key.hash, &by_other));
    let forged = Transaction::new(&[&alice], forged.message.clone(), forged.message.recent_blockhash);
    assert_refused(&node, &forged, "doesn't verify");
    // Signed with both, it lands. Accounts without a key (the faucet here) carry on as before.
    assert!(send(&node, &attested, false).get("result").is_some());
    assert!(call(&node, "requestAirdrop", json!([bob().to_string(), SOL])).get("result").is_some());
    assert_eq!(next_block(&node, vec![]).transactions.len(), 2);
    let after = tip(&node);
    assert_eq!(after.0, 7);
    let new_file = genesis_bytes(&dir);
    drop(node);

    // Every later start is the same chain under the same rule, asked for again or not.
    for upgrades in [OFF, ON] {
        let node = open(&dir, upgrades, None);
        assert_eq!(tip(&node), after);
        assert_eq!(genesis_bytes(&dir), new_file, "written once");
        assert_refused(&node, &pay(&node, &alice, None), REQUIRED);
    }

    // Anyone replaying from genesis with the data dir gets the same seven blocks...
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!((replayed.blocks, replayed.chain.tip().blockhash.to_string(), replayed.chain.tip().state_root), (7, after.1.clone(), after.2));
    drop(replayed);
    // ...and only with the slot the chain recorded: the block there commits to it.
    let mismatch_at = |genesis: &Value| {
        std::fs::write(Genesis::path(&data(&dir)), serde_json::to_vec_pretty(genesis).unwrap()).unwrap();
        let err = replay_data_dir(&data(&dir), |_| {}).err().expect("the replay fails");
        err.downcast_ref::<Mismatch>().unwrap_or_else(|| panic!("not a mismatch: {err:#}")).slot
    };
    let mut later = genesis.clone();
    later["upgrades"]["post_quantum_keys"] = json!(6);
    assert_eq!(mismatch_at(&later), 5);
    let mut earlier = genesis.clone();
    earlier["upgrades"]["post_quantum_keys"] = json!(4);
    assert_eq!(mismatch_at(&earlier), 4);
    assert_eq!(mismatch_at(&serde_json::from_slice(&old_file).unwrap()), 5, "nor without the upgrade");
}

// ----- snapshots -----

#[test]
fn snapshots_restore_on_either_side_of_the_switch() {
    let dir = temp_dir("pq-snapshots");
    let storage = || Some(StorageConfig { snapshot_every_slots: 4, snapshots_keep: 8, archive_max_bytes: 0 });
    let (alice, key) = (alice(), pq_key(1));
    {
        let node = open(&dir, OFF, storage());
        for _ in 0..5 {
            next_block(&node, vec![pay(&node, &alice, None)]);
        }
        node.wait_for_upkeep();
    }
    // The node starts from the snapshot at slot 4 and replays slot 5; the upgrade is slot 6.
    let node = open(&dir, ON, storage());
    assert_eq!(genesis_json(&dir)["upgrades"], json!({"post_quantum_keys": 6}));
    assert_eq!(next_block(&node, vec![register(blockhash(&node), &alice, &key)]).slot, 6);
    next_block(&node, vec![require(blockhash(&node), &alice, &key)]);
    next_block(&node, vec![pay(&node, &alice, Some(&key))]); // slot 8: a snapshot
    next_block(&node, vec![pay(&node, &alice, Some(&key))]);
    let (after, hash) = (tip(&node), blockhash(&node));
    node.wait_for_upkeep();
    drop(node);
    let snapshots = snapshot::list(&data(&dir)).unwrap();
    assert_eq!(snapshots.iter().map(|(slot, _)| *slot).collect::<Vec<_>>(), vec![4, 8]);
    let same_tip = |chain: &neuron_node::Chain| (chain.tip().slot, chain.tip().blockhash.to_string(), chain.tip().state_root) == after;

    // From the snapshot taken after the switch: the program is one of its accounts, and
    // alice's key is still required.
    let replayed = restore_data_dir(&data(&dir), None, None, |_| {}).unwrap();
    assert_eq!((replayed.from_snapshot, replayed.blocks), (Some(8), 1));
    assert!(same_tip(&replayed.chain));
    let unattested = build(hash, &alice, &[transfer(&alice.pubkey(), &bob(), 1)], None);
    let attested = build(hash, &alice, &[transfer(&alice.pubkey(), &bob(), 1)], Some(&key));
    assert_eq!(replayed.chain.rollup.check_transaction(&unattested, true).unwrap_err().error, TransactionError::SignatureFailure);
    assert!(replayed.chain.rollup.check_transaction(&attested, true).is_ok());
    drop(replayed);

    // From the snapshot taken before it, across the switch; and from genesis.
    let replayed = replay_data_dir_from(&data(&dir), Snapshot::read(&snapshots[0].1).unwrap(), |_| {}).unwrap();
    assert_eq!((replayed.from_snapshot, replayed.blocks), (Some(4), 5));
    assert!(same_tip(&replayed.chain));
    drop(replayed);
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!(replayed.blocks, 9);
    assert!(same_tip(&replayed.chain));
    drop(replayed);

    // A genesis file without the upgrade can't pick the chain up after the switch. The
    // snapshot at slot 8 holds the program, so it is refused; the one at slot 4 restores,
    // and the block at slot 6 then doesn't match its record.
    let mut without = genesis_json(&dir);
    without.as_object_mut().unwrap().remove("upgrades");
    without["version"] = json!(2);
    std::fs::write(Genesis::path(&data(&dir)), serde_json::to_vec_pretty(&without).unwrap()).unwrap();
    let err = restore_data_dir(&data(&dir), None, None, |_| {}).err().expect("refused");
    assert_eq!(err.downcast_ref::<Mismatch>().map(|m| m.slot), Some(6), "{err:#}");
    let err = replay_data_dir_from(&data(&dir), Snapshot::read(&snapshots[1].1).unwrap(), |_| {}).err().expect("refused");
    assert!(format!("{err:#}").contains("has the post-quantum keys program"), "{err:#}");
}

// ----- interrupted starts -----

/// The slot is written into genesis.json before any block is made under it. If the node
/// stops in between (asked for, recorded, no block yet), the next start carries on to the
/// same chain, asked again or not: the keys start at the recorded slot.
#[test]
fn stopping_right_after_the_slot_is_recorded_loses_nothing() {
    for storage in [None, Some(StorageConfig { snapshot_every_slots: 3, snapshots_keep: 8, archive_max_bytes: 0 })] {
        let dir = temp_dir(if storage.is_some() { "pq-recorded-then-stopped-snapshots" } else { "pq-recorded-then-stopped" });
        let alice = alice();
        let node = open(&dir, OFF, storage.clone());
        for _ in 0..4 {
            next_block(&node, vec![pay(&node, &alice, None)]);
        }
        node.wait_for_upkeep();
        drop(node);

        // Asked for and recorded, and the process ends before a block.
        let node = open(&dir, ON, storage.clone());
        assert_eq!(genesis_json(&dir)["upgrades"], json!({"post_quantum_keys": 5}));
        assert_eq!(node.chain().slot(), 4);
        node.wait_for_upkeep();
        drop(node);

        // Started again without asking: slot 5 is still where the keys begin.
        let node = open(&dir, OFF, storage.clone());
        assert_eq!(node.chain().rollup.config().post_quantum_activation_slot, Some(5));
        assert!(program(&node).is_null());
        assert_eq!(next_block(&node, vec![pay(&node, &alice, None)]).slot, 5);
        assert!(!program(&node).is_null());
        assert_eq!(next_block(&node, vec![pay(&node, &alice, None)]).slot, 6);
        let after = tip(&node);
        node.wait_for_upkeep();
        drop(node);
        if storage.is_none() {
            let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
            assert_eq!((replayed.chain.tip().blockhash.to_string(), replayed.chain.tip().state_root), (after.1.clone(), after.2));
        }
        let node = open(&dir, ON, storage.clone());
        assert_eq!(tip(&node), after);
        assert_eq!(genesis_json(&dir)["upgrades"], json!({"post_quantum_keys": 5}));
    }
}

/// If the end of the block log is lost after the slot was recorded, the tip is further
/// behind that slot than one block. The chain gets there block by block and the keys still
/// start at the recorded slot, not at the first block made after the restart.
#[test]
fn a_tip_behind_the_recorded_slot_still_switches_at_it() {
    let dir = temp_dir("pq-tip-behind");
    let alice = alice();
    let node = open(&dir, OFF, None);
    for _ in 0..4 {
        next_block(&node, vec![pay(&node, &alice, None)]);
    }
    drop(node);
    drop(open(&dir, ON, None));
    assert_eq!(genesis_json(&dir)["upgrades"], json!({"post_quantum_keys": 5}));

    // Lose the last two blocks.
    let log = data(&dir).join("blocks.jsonl");
    let text = std::fs::read_to_string(&log).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 4);
    std::fs::write(&log, lines[..2].join("\n") + "\n").unwrap();

    let node = open(&dir, OFF, None);
    assert_eq!(node.chain().slot(), 2);
    for slot in 3..=6u64 {
        assert_eq!(next_block(&node, vec![pay(&node, &alice, None)]).slot, slot);
        assert_eq!(!program(&node).is_null(), slot >= 5, "slot {slot}");
    }
    let after = tip(&node);
    drop(node);
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!((replayed.chain.tip().blockhash.to_string(), replayed.chain.tip().state_root), (after.1, after.2));
}

// ----- the genesis file -----

#[test]
fn a_genesis_file_is_read_strictly() {
    let dir = temp_dir("pq-genesis-file");
    drop(open(&dir, ON, None));
    let path = Genesis::path(&data(&dir));
    let good = genesis_json(&dir);
    let refused = |edit: &dyn Fn(&mut Value), why: &str| {
        let mut genesis = good.clone();
        edit(&mut genesis);
        std::fs::write(&path, serde_json::to_vec_pretty(&genesis).unwrap()).unwrap();
        let err = format!("{:#}", try_open(&dir, OFF, None).err().expect("refused"));
        assert!(err.contains(why), "{err}");
    };
    // Version 2 is what a neuron-node from before upgrades reads, and all it reads: a chain
    // with an upgrade is version 3 so that such a node refuses it. The two always agree.
    refused(&|g| g["version"] = json!(2), "lists upgrades");
    refused(&|g| drop(g.as_object_mut().unwrap().remove("upgrades")), "lists no upgrades");
    // An upgrade this neuron-node doesn't know is a rule it can't apply.
    refused(&|g| g["upgrades"]["something_newer"] = json!(7), "something_newer");
    refused(&|g| g["version"] = json!(4), "genesis version 4");
    // Taking the upgrade out altogether is another genesis state.
    refused(
        &|g| {
            g.as_object_mut().unwrap().remove("upgrades");
            g["version"] = json!(2);
        },
        "genesis mismatch",
    );
    std::fs::write(&path, serde_json::to_vec_pretty(&good).unwrap()).unwrap();
    drop(open(&dir, OFF, None));
}

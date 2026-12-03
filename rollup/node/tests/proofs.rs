//! Account proofs against posted state roots: proof snapshots at checkpoint
//! slots, `getProofSnapshots` / `getAccountProof`, retention, accounts that changed
//! since a snapshot, replay rebuilding the snapshots, and genesis programs with an
//! upgrade authority (what `neuron_bridge`'s rollup side is initialized with).

mod common;

use {
    common::*,
    neuron_node::{chain::ProofSnapshotOptions, config::GenesisProgram, Genesis, Node, NodeOptions},
    neuron_sequencer::state_root,
    serde_json::json,
    solana_account::ReadableAccount,
    solana_keypair::Keypair,
    solana_loader_v3_interface::get_program_data_address,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::transfer,
    solana_transaction::Transaction,
    std::path::PathBuf,
};

fn proof_options(dir: &PathBuf) -> NodeOptions {
    NodeOptions { proof_snapshots: Some(ProofSnapshotOptions { every: 3, keep: 2 }), ..options(dir) }
}

fn open(dir: &PathBuf) -> Node {
    Node::open(proof_options(dir), Some(&genesis_config(dir)), Some(faucet())).unwrap()
}

fn pay(node: &Node, to: &Pubkey, lamports: u64) {
    let alice = alice();
    let blockhash = node.chain().rollup.latest_blockhash();
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), to, lamports)], Some(&alice.pubkey()), &[&alice], blockhash);
    node.submit(tx).unwrap();
}

fn produce_to(node: &Node, slot: u64) {
    while node.chain().slot() < slot {
        let next = node.chain().slot() + 1;
        node.produce_block(GENESIS + next as i64);
    }
}

fn hex32(v: &serde_json::Value) -> [u8; 32] {
    hex::decode(v.as_str().unwrap()).unwrap().try_into().unwrap()
}

#[test]
fn accounts_are_provable_against_snapshot_state_roots() {
    let dir = temp_dir("proofs");
    let node = open(&dir);
    let bob = Keypair::new().pubkey();
    pay(&node, &bob, 5 * SOL);
    produce_to(&node, 9);

    // Snapshots every 3 slots, the last 2 kept.
    let snapshots = result(&node, "getProofSnapshots", json!([]));
    let slots: Vec<u64> = snapshots.as_array().unwrap().iter().map(|s| s["slot"].as_u64().unwrap()).collect();
    assert_eq!(slots, vec![6, 9]);
    for s in snapshots.as_array().unwrap() {
        let header_root = node.chain().header(s["slot"].as_u64().unwrap()).unwrap().state_root;
        assert_eq!(hex32(&s["stateRoot"]), header_root, "a snapshot's root is its block's state root");
    }

    // The newest snapshot by default; the proof verifies against the block's root.
    let p = result(&node, "getAccountProof", json!([bob.to_string()]));
    assert_eq!(p["slot"], 9);
    let leaf = hex32(&p["leaf"]);
    let account = node.chain().rollup.get_account(&bob).unwrap();
    assert_eq!(leaf, state_root::account_hash(&bob, &account));
    assert_eq!(p["account"]["lamports"], 5 * SOL);
    let proof: Vec<[u8; 32]> = p["proof"].as_array().unwrap().iter().map(hex32).collect();
    let root = node.chain().header(9).unwrap().state_root;
    assert_eq!(hex32(&p["stateRoot"]), root);
    assert!(state_root::verify_proof(
        &leaf,
        p["leafIndex"].as_u64().unwrap() as u32,
        p["leafCount"].as_u64().unwrap() as u32,
        &proof,
        &root
    ));
    // An explicit kept slot works too; an old one, or a missing account, doesn't.
    assert_eq!(result(&node, "getAccountProof", json!([bob.to_string(), {"slot": 6}]))["slot"], 6);
    let err = call(&node, "getAccountProof", json!([bob.to_string(), {"slot": 3}]));
    assert!(err["error"]["message"].as_str().unwrap().contains("No proof snapshot for slot 3"), "{err}");
    let nobody = Pubkey::new_unique();
    let err = call(&node, "getAccountProof", json!([nobody.to_string()]));
    assert!(err["error"]["message"].as_str().unwrap().contains("is not in the state"), "{err}");

    // Bob changes after slot 9: that snapshot can't vouch for today's account, a later one can.
    pay(&node, &bob, 1);
    produce_to(&node, 11);
    let err = call(&node, "getAccountProof", json!([bob.to_string(), {"slot": 9}]));
    assert!(err["error"]["message"].as_str().unwrap().contains("changed after slot 9"), "{err}");
    produce_to(&node, 12);
    let p = result(&node, "getAccountProof", json!([bob.to_string()]));
    assert_eq!(p["slot"], 12);
    assert_eq!(p["account"]["lamports"], 5 * SOL + 1);

    // Replay rebuilds the same snapshots.
    let before = result(&node, "getProofSnapshots", json!([]));
    drop(node);
    let node = open(&dir);
    assert_eq!(result(&node, "getProofSnapshots", json!([])), before);
    assert_eq!(result(&node, "getAccountProof", json!([bob.to_string()]))["slot"], 12);

    // Without snapshot options there are none, and the error says how to get them.
    drop(node);
    let node = Node::open(options(&dir), Some(&genesis_config(&dir)), Some(faucet())).unwrap();
    assert_eq!(result(&node, "getProofSnapshots", json!([])), json!([]));
    let err = call(&node, "getAccountProof", json!([bob.to_string()]));
    assert!(err["error"]["message"].as_str().unwrap().contains("[settlement]"), "{err}");
}

#[test]
fn genesis_programs_can_record_an_upgrade_authority() {
    let authority = Keypair::new().pubkey();
    let with = |authority: Option<String>| {
        let dir = temp_dir("upgrade-authority");
        let mut config = genesis_config(&dir);
        config.programs.push(GenesisProgram {
            program_id: "3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji".into(),
            path: rollup_dir().join("fixtures/spl_token.so"), // any ELF will do
            upgrade_authority: authority,
        });
        let genesis = Genesis::create(&dir.join("data"), &config, Default::default()).unwrap();
        (dir, genesis)
    };
    let (dir, genesis) = with(Some(authority.to_string()));
    let (_, plain) = with(None);
    assert_ne!(genesis.genesis_state_root, plain.genesis_state_root, "the authority is part of the genesis state");

    // Recorded in genesis.json, and in the programdata like a Solana deploy.
    let record = genesis.programs.iter().find(|p| p.upgrade_authority.is_some()).unwrap();
    assert_eq!(record.upgrade_authority.as_deref(), Some(authority.to_string().as_str()));
    let rollup = Genesis::load(&dir.join("data")).unwrap().unwrap().rollup(&dir.join("data")).unwrap();
    let program_id = Pubkey::from_str_const("3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji");
    let programdata = rollup.get_account(&get_program_data_address(&program_id)).unwrap();
    let data = programdata.data();
    assert_eq!(&data[0..4], &3u32.to_le_bytes(), "UpgradeableLoaderState::ProgramData");
    assert_eq!(data[12], 1, "Some(authority)");
    assert_eq!(&data[13..45], authority.as_ref());

    // A genesis.json written before the field existed still loads, with no authority.
    let text = std::fs::read_to_string(dir.join("data/genesis.json")).unwrap();
    assert!(text.contains("upgrade_authority"));
    let plain_text = serde_json::to_string(&plain).unwrap();
    assert!(!plain_text.contains("upgrade_authority"), "omitted when absent, so old genesis files are unchanged");
}

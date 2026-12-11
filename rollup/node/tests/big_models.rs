//! Room for big models in the node: asked for by `[upgrades] big_models`, part of a new
//! chain's genesis, and never added to a chain that exists. With it, a model whose layer is
//! too big for an ordinary account is placed at genesis and runs, its layer read in place.
//! (What the rule changes for a transaction is tested in the sequencer:
//! `sequencer/tests/big_models.rs`, and reading in place in `sequencer/tests/llm.rs`.)

mod common;

use {
    common::*,
    neuron_llm_core::{
        host::{
            convert::convert,
            generate_int,
            llama2c::{Checkpoint, Shape},
            tokenizer::Tokenizer,
        },
        layout::{Model, Sampling, SessionLayout},
        matmul::Reference,
    },
    neuron_node::{
        config::{GenesisModel, GenesisProgram, UpgradesConfig},
        genesis::Genesis,
        replay_data_dir, Node, NodeOptions,
    },
    neuron_sequencer::{models::part_address, Block},
    serde_json::{json, Value},
    solana_account::ReadableAccount,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
    solana_transaction::Transaction,
    std::path::{Path, PathBuf},
};

const ON: UpgradesConfig = UpgradesConfig { post_quantum_keys: false, big_models: true };
const OFF: UpgradesConfig = UpgradesConfig { post_quantum_keys: false, big_models: false };
const MAX_ACCOUNT: usize = 10 * 1024 * 1024;
const SESSION_PREFIX: usize = 32;

fn try_open(dir: &PathBuf, upgrades: UpgradesConfig) -> anyhow::Result<Node> {
    let config = genesis_config(dir);
    Node::open(NodeOptions { upgrades, ..options(dir) }, Some(&config), Some(faucet()))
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

fn tip(node: &Node) -> (u64, String, [u8; 32]) {
    let chain = node.chain();
    let tip = chain.tip();
    (tip.slot, tip.blockhash.to_string(), tip.state_root)
}

/// The next block, holding `txs`, each of which must be accepted.
#[track_caller]
fn next_block(node: &Node, txs: Vec<Transaction>) -> Block {
    for tx in txs {
        if let Err(e) = node.submit(tx) {
            panic!("not accepted: {e}");
        }
    }
    // Its own statement: the chain's read lock must be released before a block is produced.
    let time = GENESIS + node.chain().slot() as i64 + 1;
    node.produce_block(time)
}

/// A transfer by alice that asks for `units` compute units.
fn pay(node: &Node, units: u32, lamports: u64) -> Transaction {
    let alice = alice();
    let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(units), transfer(&alice.pubkey(), &keypair(50).pubkey(), lamports)];
    Transaction::new_signed_with_payer(&ixs, Some(&alice.pubkey()), &[&alice], node.chain().rollup.latest_blockhash())
}

/// How many of 20 transfers that each ask for 3,000,000 compute units one block takes: a
/// block holds 48,000,000.
fn taken_of_twenty(node: &Node) -> usize {
    let txs = (0..20).map(|i| pay(node, 3_000_000, SOL / 1000 + i)).collect();
    let block = next_block(node, txs);
    assert!(block.transactions.iter().all(|t| t.status.is_ok()));
    let taken = block.transactions.len();
    // The rest go in the next block.
    assert_eq!(next_block(node, vec![]).transactions.len(), 20 - taken);
    taken
}

#[test]
fn a_new_chain_has_room_from_genesis_and_keeps_it() {
    let (dir, plain_dir) = (temp_dir("big-new"), temp_dir("big-new-plain"));
    let node = try_open(&dir, ON).unwrap();
    let genesis = genesis_json(&dir);
    assert_eq!(genesis["version"], 3);
    assert_eq!(genesis["upgrades"], json!({"big_models": 0}));
    assert!(node.chain().rollup.config().big_models);
    // What a transaction asks for is what it counts as in a block: 16 of 3,000,000 fill one.
    assert_eq!(taken_of_twenty(&node), 16);

    // Without it, the genesis file is what it was before upgrades existed, and a transaction
    // that asks for 3,000,000 counts as Solana's 1,400,000: all twenty fit in a block.
    let plain = try_open(&plain_dir, OFF).unwrap();
    assert_eq!(genesis_json(&plain_dir)["version"], 2);
    assert!(genesis_json(&plain_dir).get("upgrades").is_none());
    assert!(!plain.chain().rollup.config().big_models);
    assert_eq!(taken_of_twenty(&plain), 20);
    drop(plain);

    // A restart is the same chain whether the config still asks for it or not, and the data
    // dir alone replays to it.
    let (before, file) = (tip(&node), genesis_bytes(&dir));
    drop(node);
    for upgrades in [OFF, ON] {
        let node = try_open(&dir, upgrades).unwrap();
        assert_eq!(tip(&node), before);
        assert_eq!(genesis_bytes(&dir), file, "genesis.json isn't rewritten");
        assert!(node.chain().rollup.config().big_models);
    }
    let replayed = replay_data_dir(&data(&dir), |_| {}).unwrap();
    assert_eq!((replayed.chain.tip().slot, replayed.chain.tip().blockhash.to_string(), replayed.chain.tip().state_root), before);
}

#[test]
fn a_chain_that_exists_cannot_take_it_on() {
    let dir = temp_dir("big-existing");
    let node = try_open(&dir, OFF).unwrap();
    next_block(&node, vec![pay(&node, 200_000, SOL / 100)]);
    let (before, file) = (tip(&node), genesis_bytes(&dir));
    drop(node);

    let refused = try_open(&dir, ON).err().expect("refused").to_string();
    assert!(refused.contains("only a new chain can have it"), "{refused}");
    assert_eq!(genesis_bytes(&dir), file, "nothing was written");

    // Without asking, it carries on as it was.
    let node = try_open(&dir, OFF).unwrap();
    assert_eq!(tip(&node), before);
    assert!(!node.chain().rollup.config().big_models);
    drop(node);

    // Nor can a genesis file say it starts later: it is from the first block or not at all.
    let mut later = genesis_json(&dir);
    later["version"] = json!(3);
    later["upgrades"] = json!({"big_models": 5});
    std::fs::write(Genesis::path(&data(&dir)), serde_json::to_vec_pretty(&later).unwrap()).unwrap();
    let refused = try_open(&dir, OFF).err().expect("refused").to_string();
    assert!(refused.contains("big models"), "{refused}");
}

/// A model with random weights and one layer of about 12.8 MB: too big for an account of
/// 10 MiB. The tokenizer is the small test model's.
fn model_with_a_big_layer(tok_bytes: &[u8]) -> Vec<u8> {
    let shape = Shape { dim: 896, hidden: 3584, n_layers: 1, n_heads: 14, n_kv_heads: 14, vocab: 512, seq_len: 64 };
    let tok = Tokenizer::parse(tok_bytes, shape.vocab).unwrap();
    let mut x: u64 = 7;
    let mut rnd = |n: usize| -> Vec<f32> {
        (0..n)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                ((x >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 0.2
            })
            .collect()
    };
    let (d, h, l, v) = (shape.dim, shape.hidden, shape.n_layers, shape.vocab);
    let emb = rnd(v * d);
    let ck = Checkpoint {
        shape,
        token_embedding: emb.clone(),
        rms_att: vec![1.0; l * d],
        wq: rnd(l * d * d),
        wk: rnd(l * d * d),
        wv: rnd(l * d * d),
        wo: rnd(l * d * d),
        rms_ffn: vec![1.0; l * d],
        w1: rnd(l * d * h),
        w2: rnd(l * h * d),
        w3: rnd(l * d * h),
        rms_final: vec![1.0; d],
        wcls: emb,
        rope_theta: 10000.0,
        bos: 1,
        eos: 2,
    };
    convert(&ck, &tok)
}

#[test]
fn a_layer_too_big_for_an_account_needs_big_models_and_runs_in_place() {
    let Ok(tok_bytes) = std::fs::read(rollup_dir().join("../llm/weights/tok512.bin")) else {
        return eprintln!("no weights; skipped");
    };
    let blob = model_with_a_big_layer(&tok_bytes);
    let cfg = Model::parse(&blob).unwrap().cfg;
    assert!(Model::parse(&blob).unwrap().lay.layer_stride > MAX_ACCOUNT);
    let program = Pubkey::new_from_array([77; 32]);
    let model = keypair(20).pubkey();
    let config_in = |dir: &PathBuf| {
        std::fs::write(dir.join("big-layer.nllm"), &blob).unwrap();
        let mut config = genesis_config(dir);
        config.programs.push(GenesisProgram { program_id: program.to_string(), path: rollup_dir().join("target/deploy/neuron_llm_rollup.so"), upgrade_authority: None });
        config.models.push(GenesisModel { path: dir.join("big-layer.nllm"), address: model.to_string(), program_id: program.to_string(), authority: alice().pubkey().to_string() });
        config
    };

    // A chain without room for big models can't hold it, and says what would.
    let plain_dir = temp_dir("big-layer-plain");
    let refused = Node::open(NodeOptions { upgrades: OFF, ..options(&plain_dir) }, Some(&config_in(&plain_dir)), Some(faucet())).err().expect("refused").to_string();
    assert!(refused.contains("doesn't fit") && refused.contains("big_models = true"), "{refused}");

    let dir = temp_dir("big-layer");
    let node = Node::open(NodeOptions { upgrades: ON, ..options(&dir) }, Some(&config_in(&dir)), Some(faucet())).unwrap();
    // Three accounts: the header, the layer on its own (over 10 MiB), and everything else.
    let lens: Vec<usize> = genesis_json(&dir)["models"][0]["parts"].as_array().unwrap().iter().map(|l| l.as_u64().unwrap() as usize).collect();
    assert_eq!(lens.len(), 3, "{lens:?}");
    assert!(lens[1] > MAX_ACCOUNT && lens[2] < MAX_ACCOUNT, "{lens:?}");
    let (layer, rest) = (part_address(&model, 1, &program), part_address(&model, 2, &program));
    {
        let chain = node.chain();
        let acct = chain.rollup.get_account(&layer).expect("the layer's account");
        assert_eq!((acct.owner(), acct.data().len()), (&program, 48 + lens[1]));
        assert!(acct.data().len() > MAX_ACCOUNT);
    }

    let alice = alice();
    let session = keypair(21);
    let max_seq = 16;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    next_block(&node, vec![]); // programs become usable
    let mut start = vec![3u8];
    start.extend_from_slice(&(max_seq as u16).to_le_bytes());
    start.extend_from_slice(&[0u8; 16]); // greedy
    start.extend_from_slice(&1u16.to_le_bytes()); // the prompt: BOS
    let ixs = [
        create_account(&alice.pubkey(), &session.pubkey(), solana_rent::Rent::default().minimum_balance(space), space as u64, &program),
        Instruction::new_with_bytes(program, &start, vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(alice.pubkey(), true)]),
    ];
    let bh = node.chain().rollup.latest_blockhash();
    let b = next_block(&node, vec![Transaction::new_signed_with_payer(&ixs, Some(&alice.pubkey()), &[&alice, &session], bh)]);
    assert!(b.transactions[0].status.is_ok(), "{:?}", b.transactions[0].logs);
    let session_state = |node: &Node| {
        let chain = node.chain();
        let acct = chain.rollup.get_account(&session.pubkey()).unwrap();
        let body = &acct.data()[SESSION_PREFIX..];
        let word = |at: usize| u32::from_le_bytes(body[at..at + 4].try_into().unwrap());
        (word(8), word(12), word(24))
    };
    let send = |node: &Node, ixs: &[Instruction]| {
        let bh = node.chain().rollup.latest_blockhash();
        next_block(node, vec![Transaction::new_signed_with_payer(ixs, Some(&alice.pubkey()), &[&alice], bh)])
    };
    let head = || vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false)];

    // Handed to the program like any other part, the layer's account can't be used: no
    // program can be given an account over 10 MiB. The Step fails and nothing moves.
    let handed = [
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        Instruction::new_with_bytes(program, &[&[4u8][..], &u16::MAX.to_le_bytes(), &0u32.to_le_bytes()].concat(), [head(), vec![AccountMeta::new_readonly(layer, false), AccountMeta::new_readonly(rest, false)]].concat()),
    ];
    let b = send(&node, &handed);
    assert!(b.transactions[0].status.is_err(), "{:?}", b.transactions[0].logs);
    assert_eq!(session_state(&node), (0, 0, 0));

    // Read in place, it runs: the Step names the layer's account without handing it over.
    for i in 0u32.. {
        if session_state(&node).2 != 0 {
            break;
        }
        assert!(i < 100, "runaway");
        let mut limit = ComputeBudgetInstruction::set_compute_unit_limit(1_400_000);
        limit.accounts.push(AccountMeta::new_readonly(layer, false));
        let body = [&[11u8][..], &u16::MAX.to_le_bytes(), &0u32.to_le_bytes(), &[1, 1], &i.to_le_bytes()].concat();
        let step = [limit, Instruction::new_with_bytes(program, &body, [head(), vec![AccountMeta::new_readonly(rest, false)]].concat())];
        let b = send(&node, &step);
        assert!(b.transactions[0].status.is_ok(), "{:?}\n{}", b.transactions[0].status, b.transactions[0].logs.join("\n"));
    }
    let tokens: Vec<u32> = {
        let chain = node.chain();
        let acct = chain.rollup.get_account(&session.pubkey()).unwrap();
        let body = &acct.data()[SESSION_PREFIX..];
        let lay = SessionLayout::new(&cfg, max_seq).unwrap();
        let n = u32::from_le_bytes(body[16..20].try_into().unwrap()) as usize;
        (1..n).map(|i| u16::from_le_bytes([body[lay.tokens + 2 * i], body[lay.tokens + 2 * i + 1]]) as u32).collect()
    };
    assert!(!tokens.is_empty());
    assert_eq!(tokens, generate_int(&blob, &[1], max_seq, Sampling::GREEDY, &mut Reference).tokens);

    // The data dir alone replays to the same chain (the blob comes from its copy).
    let before = tip(&node);
    drop(node);
    std::fs::remove_file(dir.join("big-layer.nllm")).unwrap();
    let node = Node::open(NodeOptions { upgrades: OFF, ..options(&dir) }, None, Some(faucet())).unwrap();
    assert_eq!(tip(&node), before);
    assert!(node.chain().rollup.config().big_models);
}

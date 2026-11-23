//! A language model in the genesis state: it runs from slot 1 without an upload, and a data
//! dir holding it replays to the same chain. Needs llm/weights (llm/fetch.sh) and the rollup
//! build of the LLM program (`npm run llm:build-programs`); skipped without the weights.

mod common;

use {
    common::*,
    neuron_llm_core::{
        host::{convert::convert, generate_int, llama2c::Checkpoint, tokenizer::Tokenizer},
        layout::{Model, Sampling, SessionLayout},
        matmul::Reference,
    },
    neuron_node::{
        config::{GenesisModel, GenesisProgram},
        Node,
    },
    solana_account::ReadableAccount,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    solana_system_interface::instruction::create_account,
    solana_transaction::Transaction,
};

const SESSION_PREFIX: usize = 32;

#[test]
fn a_genesis_model_runs_without_an_upload_and_replays() {
    let weights = rollup_dir().join("../llm/weights");
    let (Ok(ck), Ok(tk)) = (std::fs::read(weights.join("stories260K.bin")), std::fs::read(weights.join("tok512.bin"))) else {
        return eprintln!("no weights; skipped");
    };
    let ck = Checkpoint::parse(&ck).unwrap();
    let blob = convert(&ck, &Tokenizer::parse(&tk, ck.shape.vocab).unwrap());
    let cfg = Model::parse(&blob).unwrap().cfg;

    let dir = temp_dir("genesis-model");
    std::fs::write(dir.join("stories260K.nllm"), &blob).unwrap();
    let program = Pubkey::new_from_array([77; 32]);
    let model = keypair(20).pubkey();
    let mut config = genesis_config(&dir);
    config.programs.push(GenesisProgram { program_id: program.to_string(), path: rollup_dir().join("target/deploy/neuron_llm_rollup.so"), upgrade_authority: None });
    config.models.push(GenesisModel { path: dir.join("stories260K.nllm"), address: model.to_string(), program_id: program.to_string(), authority: alice().pubkey().to_string() });
    let node = Node::open(options(&dir), Some(&config), Some(faucet())).unwrap();

    // Slot 0 holds the finalized model, and the data dir its own copy of the blob.
    {
        let chain = node.chain();
        let acct = chain.rollup.get_account(&model).expect("the model is in the genesis state");
        assert_eq!((acct.owner(), &acct.data()[0..4], acct.data()[4]), (&program, &b"NMDL"[..], 1));
        assert_eq!(acct.data()[96..], blob[..], "one part: the whole blob");
    }
    assert_eq!(std::fs::read(dir.join(format!("data/models/{model}.nllm"))).unwrap(), blob);

    // A session, then Steps until the story ends.
    let alice = alice();
    let session = keypair(21);
    let max_seq = 64;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let mut t = GENESIS + 1;
    let mut block = |node: &Node| {
        t += 1;
        node.produce_block(t)
    };
    block(&node); // programs become usable
    let mut start = vec![3u8];
    start.extend_from_slice(&(max_seq as u16).to_le_bytes());
    start.extend_from_slice(&[0u8; 16]); // greedy
    start.extend_from_slice(&1u16.to_le_bytes()); // the prompt: BOS
    let ixs = [
        create_account(&alice.pubkey(), &session.pubkey(), solana_rent::Rent::default().minimum_balance(space), space as u64, &program),
        Instruction::new_with_bytes(program, &start, vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(alice.pubkey(), true)]),
    ];
    let bh = node.chain().rollup.latest_blockhash();
    node.submit(Transaction::new_signed_with_payer(&ixs, Some(&alice.pubkey()), &[&alice, &session], bh)).unwrap();
    block(&node);
    for i in 0u32.. {
        let done = {
            let chain = node.chain();
            let acct = chain.rollup.get_account(&session.pubkey()).unwrap();
            u32::from_le_bytes(acct.data()[SESSION_PREFIX + 24..SESSION_PREFIX + 28].try_into().unwrap())
        };
        if done != 0 {
            break;
        }
        assert!(i < 200, "runaway");
        let step = [
            ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
            Instruction::new_with_bytes(program, &[&[4u8][..], &u16::MAX.to_le_bytes(), &0u32.to_le_bytes(), &i.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false)]),
        ];
        let bh = node.chain().rollup.latest_blockhash();
        node.submit(Transaction::new_signed_with_payer(&step, Some(&alice.pubkey()), &[&alice], bh)).unwrap();
        let b = block(&node);
        assert!(b.transactions[0].status.is_ok(), "{:?}", b.transactions[0].logs);
    }
    let (tokens, tip) = {
        let chain = node.chain();
        let acct = chain.rollup.get_account(&session.pubkey()).unwrap();
        let body = &acct.data()[SESSION_PREFIX..];
        let lay = SessionLayout::new(&cfg, max_seq).unwrap();
        let n = u32::from_le_bytes(body[16..20].try_into().unwrap()) as usize;
        let tokens: Vec<u32> = (1..n).map(|i| u16::from_le_bytes([body[lay.tokens + 2 * i], body[lay.tokens + 2 * i + 1]]) as u32).collect();
        (tokens, (chain.slot(), chain.rollup.state_root()))
    };
    assert!(!tokens.is_empty());
    assert_eq!(tokens, generate_int(&blob, &[1], max_seq, Sampling::GREEDY, &mut Reference).tokens);

    // The data dir alone replays to the same chain (the blob comes from its copy).
    drop(node);
    std::fs::remove_file(dir.join("stories260K.nllm")).unwrap();
    let node = Node::open(options(&dir), None, Some(faucet())).unwrap();
    let chain = node.chain();
    assert_eq!((chain.slot(), chain.rollup.state_root()), tip);
}

//! The Neuron LLM end to end on the real SVM: upload the weights to an account, finalize
//! (SHA-256 pinned on chain), then generate a story where every token is computed by the
//! program. The on-chain tokens must equal the host's integer reference exactly.
//!
//! Two builds of the same program:
//! - `neuron_llm.so`: plain bytecode, runs on Solana (mainnet).
//! - `neuron_llm_rollup.so`: matmuls via `sol_infer` on the Neuron rollup.
//!
//! Needs `llm/fetch.sh` (weights) and `npm run llm:build-programs`. Run with
//! `--nocapture` to see the story and the cost per token.

mod common;

use {
    common::*,
    neuron_llm_core::{
        host::{
            bpe::Bpe,
            convert::{convert, part_lens, part_lens_by_region},
            hf,
            tokenizer::TextTokenizer,
            generate_int,
            llama2c::Checkpoint,
            tokenizer::Tokenizer,
        },
        layout::{Model, Sampling, SessionLayout},
        matmul::Reference,
    },
    neuron_sequencer::{Block, Rollup, RollupConfig},
    sha2::{Digest, Sha256},
    solana_account::ReadableAccount,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_signer::Signer,
    solana_system_interface::instruction::create_account,
};

const MODEL_HEADER: usize = 96;
const SESSION_PREFIX: usize = 32;
/// Keeps every write transaction under Solana's 1,232-byte packet limit.
const CHUNK: usize = 960;
const TX_CU_LIMIT: u32 = 1_400_000;

fn model_blob() -> Vec<u8> {
    let ck = Checkpoint::parse(&read_program("llm/weights/stories260K.bin")).expect("checkpoint");
    let tok = Tokenizer::parse(&read_program("llm/weights/tok512.bin"), ck.shape.vocab).expect("tokenizer");
    convert(&ck, &tok)
}

struct Env {
    rollup: Rollup,
    payer: Keypair,
    program: Pubkey,
    model: Keypair,
}

fn ix(program: Pubkey, tag: u8, body: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = vec![tag];
    data.extend_from_slice(body);
    Instruction::new_with_bytes(program, &data, accounts)
}

fn one(ixs: &[Instruction], extra: &[&Keypair], e: &mut Env) -> Block {
    let t = tx(&e.rollup, &e.payer, ixs, extra);
    e.rollup.produce_block(vec![t])
}

/// Deploys `so` and uploads + finalizes the model. Returns the env and the write tx count.
fn setup(so: &str, blob: &[u8]) -> (Env, usize) {
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 10_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program(so));
    let model = keypair(10);
    let mut e = Env { rollup, payer, program, model };

    let space = MODEL_HEADER + blob.len();
    let (model_key, payer_key) = (e.model.pubkey(), e.payer.pubkey());
    let accts = move || vec![AccountMeta::new(model_key, false), AccountMeta::new_readonly(payer_key, true)];
    let init = [
        create_account(&e.payer.pubkey(), &e.model.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(e.program, 0, &(blob.len() as u32).to_le_bytes(), accts()),
    ];
    let model_kp = keypair(10);
    let b = one(&init, &[&model_kp], &mut e);
    assert_ok(&b, 0);

    // Upload in packet-sized writes, many per block.
    let writes: Vec<_> = blob
        .chunks(CHUNK)
        .enumerate()
        .map(|(i, c)| {
            let mut body = ((i * CHUNK) as u32).to_le_bytes().to_vec();
            body.extend_from_slice(c);
            let t = tx(&e.rollup, &e.payer, &[ix(e.program, 1, &body, accts())], &[]);
            assert!(bincode_len(&t) <= 1232, "write tx is {} bytes", bincode_len(&t));
            t
        })
        .collect();
    let n_writes = writes.len();
    // Each write requests the default 200K CU, and a block holds 48M.
    for batch in writes.chunks(200) {
        let b = e.rollup.produce_block(batch.to_vec());
        for i in 0..b.transactions.len() {
            assert_ok(&b, i);
        }
    }
    // Locking hashes the whole blob (about 0.5 CU per byte), so give it a full transaction.
    let b = one(&[ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(e.program, 2, &[], accts())], &[], &mut e);
    assert_ok(&b, 0);
    let c = Model::parse(blob).unwrap().cfg;
    let shape = format!("Neuron LLM model: dim {} hidden {} layers {}", c.dim, c.hidden, c.n_layers);
    assert!(b.transactions[0].logs.iter().any(|l| l.contains(&shape)), "{shape}");

    // The account holds exactly the blob, locked with its SHA-256.
    let acct = e.rollup.get_account(&e.model.pubkey()).unwrap();
    let data = acct.data();
    assert_eq!(&data[MODEL_HEADER..], blob);
    assert_eq!(u32::from_le_bytes(data[4..8].try_into().unwrap()), 1, "finalized");
    assert_eq!(&data[48..80], Sha256::digest(blob).as_slice());
    (e, n_writes)
}

fn bincode_len(t: &solana_transaction::Transaction) -> usize {
    bincode::serialize(t).unwrap().len()
}

fn start_body(max_seq: u16, s: Sampling, prompt: &[u16]) -> Vec<u8> {
    let mut b = max_seq.to_le_bytes().to_vec();
    b.extend_from_slice(&s.temp_q16.to_le_bytes());
    b.extend_from_slice(&s.min_p_q16.to_le_bytes());
    b.extend_from_slice(&s.seed.to_le_bytes());
    for t in prompt {
        b.extend_from_slice(&t.to_le_bytes());
    }
    b
}

struct Run {
    tokens: Vec<u32>,
    text: String,
    step_txs: usize,
    total_cu: u64,
    max_tx_cu: u64,
}

/// Starts a session and sends Step transactions until it's done.
fn generate(e: &mut Env, blob: &[u8], max_seq: usize, sampling: Sampling, prompt: &[u16]) -> Run {
    generate_with(e, blob, max_seq, sampling, prompt, &[], &keypair(11))
}

/// [`generate`] for a model stored in parts (`parts` = the part accounts 1..). A model with a
/// 32,000-token vocabulary requests the 256 KB heap.
fn generate_with(e: &mut Env, blob: &[u8], max_seq: usize, sampling: Sampling, prompt: &[u16], parts: &[Pubkey], session: &Keypair) -> Run {
    let cfg = Model::parse(blob).unwrap().cfg;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, sampling, prompt),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    let b = one(&start, &[session], e);
    assert_ok(&b, 0);

    let mut step_accounts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)];
    step_accounts.extend(parts.iter().map(|p| AccountMeta::new_readonly(*p, false)));
    let mut step = vec![ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT)];
    if cfg.vocab > 4096 {
        step.push(ComputeBudgetInstruction::request_heap_frame(256 * 1024));
    }
    step.push(ix(e.program, 4, &[&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), step_accounts));
    step_until_done(e, blob, max_seq, prompt, &session.pubkey(), &step)
}

/// Sends `step` (a Step transaction's instructions) until the started session is done.
fn step_until_done(e: &mut Env, blob: &[u8], max_seq: usize, prompt: &[u16], session: &Pubkey, step: &[Instruction]) -> Run {
    let cfg = Model::parse(blob).unwrap().cfg;
    let mut run = Run { tokens: vec![], text: String::new(), step_txs: 0, total_cu: 0, max_tx_cu: 0 };
    let trace = std::env::var("LLM_TRACE").is_ok();
    loop {
        let b = one(step, &[], e);
        if trace {
            let t = &b.transactions[0];
            let summary = t.logs.iter().find(|l| l.contains("Program log: units ")).cloned().unwrap_or_else(|| format!("{:?}", t.status));
            println!("step tx {}: {} CU, {}", run.step_txs, t.compute_units, summary);
        }
        assert_ok(&b, 0);
        let t = &b.transactions[0];
        run.step_txs += 1;
        run.total_cu += t.compute_units;
        run.max_tx_cu = run.max_tx_cu.max(t.compute_units);
        for l in &t.logs {
            if let Some(piece) = l.strip_prefix("Program log: ") {
                if !piece.starts_with("units ") {
                    run.text.push_str(piece);
                }
            }
        }
        let summary = t.logs.iter().find(|l| l.contains("Program log: units ")).expect("summary log");
        if summary.ends_with("done 1") || summary.ends_with("done 2") {
            break;
        }
        assert!(run.step_txs < 10_000, "runaway");
    }

    let acct = e.rollup.get_account(session).unwrap();
    let body = &acct.data()[SESSION_PREFIX..];
    let lay = SessionLayout::new(&cfg, max_seq).unwrap();
    let n_tokens = u32::from_le_bytes(body[16..20].try_into().unwrap()) as usize;
    run.tokens = (prompt.len()..n_tokens).map(|i| u16::from_le_bytes([body[lay.tokens + 2 * i], body[lay.tokens + 2 * i + 1]]) as u32).collect();
    run.text = run.text.replace("\\n", "\n");
    run
}

fn report(label: &str, n_writes: usize, blob: &[u8], r: &Run) {
    let n = r.tokens.len().max(1) as f64;
    println!(
        "\n[{label}] model {} bytes in {n_writes} write txs; {} tokens in {} step txs\n  \
         {:.0} CU per token, {:.2} txs per token, max {} CU in one tx\n  story: {}\n",
        blob.len(),
        r.tokens.len(),
        r.step_txs,
        r.total_cu as f64 / n,
        r.step_txs as f64 / n,
        r.max_tx_cu,
        r.text.trim().replace('\n', " / ")
    );
}

#[test]
fn llm_on_the_rollup_matches_the_host_reference() {
    let blob = model_blob();
    let (mut e, n_writes) = setup("rollup/target/deploy/neuron_llm_rollup.so", &blob);
    let prompt = [1u16]; // BOS: the model writes a story from nothing, like llama2.c's `run -t 0`.
    let max_seq = 256;
    let r = generate(&mut e, &blob, max_seq, Sampling::GREEDY, &prompt);
    let want = generate_int(&blob, &prompt, max_seq, Sampling::GREEDY, &mut Reference);
    assert_eq!(r.tokens, want.tokens, "on-chain tokens differ from the host reference");
    assert!(r.text.starts_with("Once upon a time, there was a little girl named Lily."), "{}", r.text);
    report("rollup, sol_infer", n_writes, &blob, &r);
}

#[test]
fn llm_in_plain_bytecode_matches_the_host_reference() {
    // Exactly what Solana would run: no sol_infer, 1.4M CU per transaction.
    let blob = model_blob();
    let (mut e, n_writes) = setup("rollup/target/deploy/neuron_llm.so", &blob);
    let prompt = [1u16];
    // The full context: the latest positions are the costliest, so this exercises the
    // program's per-unit cost estimate where its margin is smallest.
    let max_seq = 256;
    let r = generate(&mut e, &blob, max_seq, Sampling::GREEDY, &prompt);
    let want = generate_int(&blob, &prompt, max_seq, Sampling::GREEDY, &mut Reference);
    assert_eq!(r.tokens, want.tokens, "on-chain tokens differ from the host reference");
    report("plain bytecode (mainnet-compatible)", n_writes, &blob, &r);
}

#[test]
fn llm_sampling_is_reproducible_on_chain() {
    let blob = model_blob();
    let (mut e, _) = setup("rollup/target/deploy/neuron_llm_rollup.so", &blob);
    let tok = Tokenizer::parse(&read_program("llm/weights/tok512.bin"), 512).unwrap();
    let prompt: Vec<u16> = tok.encode("Once upon a time, there was a robot", true).iter().map(|&t| t as u16).collect();
    let sampling = Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 }; // temp 0.8, min-p 0.1
    let r = generate(&mut e, &blob, 160, sampling, &prompt);
    let want = generate_int(&blob, &prompt, 160, sampling, &mut Reference);
    assert_eq!(r.tokens, want.tokens);
    println!("\n[sampled, seed 7] {}\n", r.text.trim().replace('\n', " / "));
}

#[test]
fn llm_model_is_locked_and_authority_checked() {
    let blob = model_blob();
    let (mut e, _) = setup("rollup/target/deploy/neuron_llm_rollup.so", &blob);
    let model_key = e.model.pubkey();
    let accts = move |who: Pubkey| vec![AccountMeta::new(model_key, false), AccountMeta::new_readonly(who, true)];

    // No writes after finalize, even by the authority.
    let mut body = 0u32.to_le_bytes().to_vec();
    body.extend_from_slice(&[0xFF; 8]);
    let b = one(&[ix(e.program, 1, &body, accts(e.payer.pubkey()))], &[], &mut e);
    assert!(b.transactions[0].status.is_err(), "write after finalize must fail");
    let b = one(&[ix(e.program, 2, &[], accts(e.payer.pubkey()))], &[], &mut e);
    assert!(b.transactions[0].status.is_err(), "finalize twice must fail");

    // A second model, still loading: a stranger can't write to it.
    let other = keypair(12);
    let stranger = keypair(13);
    e.rollup.airdrop(&stranger.pubkey(), 10 * SOL);
    let space = MODEL_HEADER + 64;
    let init = [
        create_account(&e.payer.pubkey(), &other.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(e.program, 0, &64u32.to_le_bytes(), vec![AccountMeta::new(other.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)]),
    ];
    let b = one(&init, &[&other], &mut e);
    assert_ok(&b, 0);
    let mut body = 0u32.to_le_bytes().to_vec();
    body.extend_from_slice(&[1; 8]);
    let w = ix(e.program, 1, &body, vec![AccountMeta::new(other.pubkey(), false), AccountMeta::new_readonly(stranger.pubkey(), true)]);
    let b = one(&[w], &[&stranger], &mut e);
    assert!(b.transactions[0].status.is_err(), "stranger write must fail");

    // A session can't be started against a model that isn't finalized.
    let session = keypair(14);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, 16).unwrap().len;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(16, Sampling::GREEDY, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(other.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    let b = one(&start, &[&session], &mut e);
    assert!(b.transactions[0].status.is_err(), "session on an unfinalized model must fail");
}

// neuron_llm error codes (LlmError, from 0x4c00).
const WRONG_AUTHORITY: u32 = 0x4c03;
const NOT_LOADING: u32 = 0x4c06;
const BAD_MODEL: u32 = 0x4c08;
const BAD_RECIPIENT: u32 = 0x4c0b;

fn failed_with(b: &Block, code: u32) -> bool {
    format!("{:?}", b.transactions[0].status).contains(&format!("Custom({code})"))
}

/// Deleted (no lamports, no data, back with the System Program), or never existed.
fn is_gone(e: &Env, key: &Pubkey) -> bool {
    e.rollup.get_account(key).map_or(true, |a| a.lamports() == 0 && a.data().is_empty() && *a.owner() == Pubkey::default())
}

/// CloseModel (5) and CloseSession (6): deposits go back to the authority's chosen recipient;
/// a finalized model stays locked.
fn close_returns_deposits(so: &str) {
    let blob = model_blob();
    let (mut e, _) = setup(so, &blob);
    let (payer, program, model) = (e.payer.pubkey(), e.program, e.model.pubkey());
    let stranger = keypair(13);
    e.rollup.airdrop(&stranger.pubkey(), 10 * SOL);
    let close = move |tag: u8, acct: Pubkey, who: Pubkey, to: Pubkey| {
        ix(program, tag, &[], vec![AccountMeta::new(acct, false), AccountMeta::new_readonly(who, true), AccountMeta::new(to, false)])
    };

    // A finalized model can't be closed, even by its authority.
    let b = one(&[close(5, model, payer, keypair(15).pubkey())], &[], &mut e);
    assert!(failed_with(&b, NOT_LOADING), "close finalized model: {:?}", b.transactions[0].status);

    // A model still loading: only its authority can close it, and not into itself.
    let loading = keypair(12);
    let space = MODEL_HEADER + 64;
    let deposit = Rent::default().minimum_balance(space);
    let init = [
        create_account(&payer, &loading.pubkey(), deposit, space as u64, &program),
        ix(program, 0, &64u32.to_le_bytes(), vec![AccountMeta::new(loading.pubkey(), false), AccountMeta::new_readonly(payer, true)]),
    ];
    assert_ok(&one(&init, &[&loading], &mut e), 0);
    let b = one(&[close(5, loading.pubkey(), stranger.pubkey(), stranger.pubkey())], &[&stranger], &mut e);
    assert!(failed_with(&b, WRONG_AUTHORITY), "stranger close: {:?}", b.transactions[0].status);
    let b = one(&[close(5, loading.pubkey(), payer, loading.pubkey())], &[], &mut e);
    assert!(failed_with(&b, BAD_RECIPIENT), "close into itself: {:?}", b.transactions[0].status);

    let dest = keypair(15).pubkey();
    assert_ok(&one(&[close(5, loading.pubkey(), payer, dest)], &[], &mut e), 0);
    assert_eq!(e.rollup.balance(&dest), deposit, "the whole deposit comes back");
    assert!(is_gone(&e, &loading.pubkey()));

    // A session: only its authority can close it, model and session accounts aren't confused.
    let session = keypair(14);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, 16).unwrap().len;
    let s_deposit = Rent::default().minimum_balance(space);
    let start = [
        create_account(&payer, &session.pubkey(), s_deposit, space as u64, &program),
        ix(
            program,
            3,
            &start_body(16, Sampling::GREEDY, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(payer, true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);
    let b = one(&[close(6, session.pubkey(), stranger.pubkey(), stranger.pubkey())], &[&stranger], &mut e);
    assert!(failed_with(&b, WRONG_AUTHORITY), "stranger close session: {:?}", b.transactions[0].status);
    let b = one(&[close(6, model, payer, dest)], &[], &mut e);
    assert!(failed_with(&b, WRONG_AUTHORITY), "model closed as a session: {:?}", b.transactions[0].status);
    let b = one(&[close(5, session.pubkey(), payer, dest)], &[], &mut e);
    assert!(failed_with(&b, BAD_MODEL), "session closed as a model: {:?}", b.transactions[0].status);

    let dest2 = keypair(16).pubkey();
    assert_ok(&one(&[close(6, session.pubkey(), payer, dest2)], &[], &mut e), 0);
    assert_eq!(e.rollup.balance(&dest2), s_deposit, "the whole deposit comes back");
    assert!(is_gone(&e, &session.pubkey()));

    // A closed session can't be stepped, and the finalized model is untouched.
    let step = ix(program, 4, &[&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false)]);
    assert!(one(&[step], &[], &mut e).transactions[0].status.is_err(), "step on a closed session must fail");
    let acct = e.rollup.get_account(&model).unwrap();
    assert_eq!(&acct.data()[MODEL_HEADER..], &blob[..]);
    assert_eq!(u32::from_le_bytes(acct.data()[4..8].try_into().unwrap()), 1, "still finalized");
}

#[test]
fn llm_close_returns_deposits_in_bytecode() {
    close_returns_deposits("rollup/target/deploy/neuron_llm.so");
}

#[test]
fn llm_close_returns_deposits_on_the_rollup() {
    close_returns_deposits("rollup/target/deploy/neuron_llm_rollup.so");
}

/// Runs one unit per transaction and compares the whole session account with the host
/// after every unit, so any divergence is caught at the exact layer where it happens.
fn lockstep<M: neuron_llm_core::matmul::MatMul>(so: &str, mm: &mut M, units: usize) -> Vec<u64> {
    use neuron_llm_core::{
        forward::{step, Scratch},
        layout::Session,
    };
    let blob = model_blob();
    let (mut e, _) = setup(so, &blob);
    let model = Model::parse(&blob).unwrap();
    let max_seq = 32;
    let session = keypair(11);
    let lay = SessionLayout::new(&model.cfg, max_seq).unwrap();
    let space = SESSION_PREFIX + lay.len;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, Sampling::GREEDY, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);

    let mut host = vec![0u8; lay.len];
    let mut ss = Session::init(model.cfg, &mut host, max_seq, &[1], Sampling::GREEDY, &e.model.pubkey().to_bytes()).unwrap();
    let (ni, nb) = Scratch::sizes(&model.cfg, max_seq);
    let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
    let mut s = Scratch::new(&model.cfg, max_seq, &mut i32s, &mut i8s);
    let step_ix = [
        ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT),
        ix(e.program, 4, &[&1u16.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)]),
    ];
    let mut costs = vec![];
    for u in 0..units {
        step(&model, &mut ss, &mut s, mm);
        let b = one(&step_ix, &[], &mut e);
        assert_ok(&b, 0);
        costs.push(b.transactions[0].compute_units);
        let acct = e.rollup.get_account(&session.pubkey()).unwrap();
        let chain = &acct.data()[SESSION_PREFIX..];
        if let Some(i) = (0..lay.len).find(|&i| chain[i] != ss.buf[i]) {
            let region = if i < lay.x {
                "header".to_string()
            } else if i < lay.tokens {
                "x".to_string()
            } else if i < lay.kv {
                "tokens".to_string()
            } else {
                let (l, o) = ((i - lay.kv) / lay.kv_stride, (i - lay.kv) % lay.kv_stride);
                let (slots, hs) = (model.cfg.n_kv_heads * max_seq, model.cfg.head_size());
                let what = [("keys (transposed)", 0), ("values", slots * hs), ("key sums", 2 * slots * hs), ("key scales", 2 * slots * hs + slots * 4), ("value scales", 2 * slots * hs + slots * 8)].iter().rev().find(|(_, at)| o >= *at).unwrap().0;
                format!("layer {l} {what}")
            };
            panic!("unit {u}: session differs from the host first at byte {i} ({region}); CU per unit so far {costs:?}");
        }
    }
    costs
}

#[test]
fn llm_every_unit_matches_the_host_on_the_rollup() {
    let costs = lockstep("rollup/target/deploy/neuron_llm_rollup.so", &mut Reference, 14);
    println!("\n[rollup] CU per unit (5 layers + classifier per token): {costs:?}\n");
}

#[test]
fn llm_every_unit_matches_the_host_in_bytecode() {
    let costs = lockstep("rollup/target/deploy/neuron_llm.so", &mut neuron_llm_core::matmul::Packed, 14);
    println!("\n[bytecode] CU per unit (5 layers + classifier per token): {costs:?}\n");
}

/// Per-stage compute for one full token (5 layers + classifier) at a given position, from the
/// `profile` builds. `cargo test --release --test llm profile -- --ignored --nocapture`.
fn profile_token(so: &str, at: usize) -> (Vec<(String, u64, u64)>, u64) {
    let blob = model_blob();
    let (mut e, _) = setup(so, &blob);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let max_seq = 256;
    let session = keypair(11);
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, Sampling::GREEDY, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);
    let step = |units: u16, e: &Env| {
        [
            ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT),
            ix(e.program, 4, &[&units.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)]),
        ]
    };
    let state = |e: &Env| {
        let a = e.rollup.get_account(&session.pubkey()).unwrap();
        let b = &a.data()[SESSION_PREFIX..];
        (u32::from_le_bytes(b[8..12].try_into().unwrap()) as usize, u32::from_le_bytes(b[12..16].try_into().unwrap()) as usize)
    };
    // Advance to `at` (fast), then to a token boundary (one unit at a time).
    while state(&e).0 < at {
        let ixs = step(u16::MAX, &e);
        assert_ok(&one(&ixs, &[], &mut e), 0);
    }
    while state(&e).1 != 0 {
        let ixs = step(1, &e);
        assert_ok(&one(&ixs, &[], &mut e), 0);
    }
    let mut stages: Vec<(String, u64, u64)> = vec![];
    let mut total = 0;
    for _ in 0..=cfg.n_layers {
        let ixs = step(1, &e);
        let b = one(&ixs, &[], &mut e);
        assert_ok(&b, 0);
        total += b.transactions[0].compute_units;
        for l in &b.transactions[0].logs {
            if let Some(rest) = l.strip_prefix("Program log: prof|") {
                let f: Vec<&str> = rest.split('|').collect();
                let (cu, marks): (u64, u64) = (f[1].parse().unwrap(), f[2].parse().unwrap());
                match stages.iter_mut().find(|s| s.0 == f[0]) {
                    Some(s) => {
                        s.1 += cu;
                        s.2 += marks;
                    }
                    None => stages.push((f[0].to_string(), cu, marks)),
                }
            }
        }
    }
    stages.sort_by(|a, b| b.1.cmp(&a.1));
    (stages, total)
}

#[test]
#[ignore]
fn llm_profile() {
    for (label, so) in [("plain bytecode", "rollup/target/deploy/neuron_llm_profile.so"), ("rollup sol_infer", "rollup/target/deploy/neuron_llm_rollup_profile.so")] {
        for at in [2, 200] {
            let (stages, total) = profile_token(so, at);
            println!("\n[{label}] one token at position ~{at}: {total} CU in 6 single-unit txs");
            let sum: u64 = stages.iter().map(|s| s.1).sum();
            for (name, cu, marks) in &stages {
                println!("  {:>9} CU {:>5.1}%  {name} ({marks} marks)", cu, *cu as f64 * 100.0 / sum as f64);
            }
        }
    }
}

/// Step transactions don't name a position, so many can run back to back in one block: each
/// continues where the previous one stopped. A trailing nonce (ignored by the program) keeps
/// them distinct. The story must still match the host exactly.
#[test]
fn llm_many_steps_per_block() {
    let blob = model_blob();
    let (mut e, _) = setup("rollup/target/deploy/neuron_llm_rollup.so", &blob);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let max_seq = 256;
    let session = keypair(11);
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, Sampling::GREEDY, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);

    let per_block: u32 = std::env::var("LLM_PER_BLOCK").ok().and_then(|v| v.parse().ok()).unwrap_or(8);
    let mut nonce = 0u32;
    let mut exec = std::time::Duration::ZERO;
    let mut blocks = 0;
    let mut per_block_tokens = vec![];
    loop {
        let txs: Vec<_> = (0..per_block)
            .map(|_| {
                nonce += 1;
                let body = [&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes(), &nonce.to_le_bytes()].concat();
                let ixs = [
                    ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT),
                    ix(e.program, 4, &body, vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)]),
                ];
                tx(&e.rollup, &e.payer, &ixs, &[])
            })
            .collect();
        let t0 = std::time::Instant::now();
        let b = e.rollup.produce_block(txs);
        exec += t0.elapsed();
        blocks += 1;
        let mut toks = 0;
        for i in 0..b.transactions.len() {
            assert_ok(&b, i);
            let s = b.transactions[i].logs.iter().find(|l| l.contains("Program log: units ")).unwrap();
            toks += s.split_whitespace().nth(5).unwrap().parse::<usize>().unwrap();
        }
        per_block_tokens.push(toks);
        let acct = e.rollup.get_account(&session.pubkey()).unwrap();
        if u32::from_le_bytes(acct.data()[SESSION_PREFIX + 24..SESSION_PREFIX + 28].try_into().unwrap()) != 0 {
            break;
        }
        assert!(blocks < 1000);
    }
    let acct = e.rollup.get_account(&session.pubkey()).unwrap();
    let body = &acct.data()[SESSION_PREFIX..];
    let lay = SessionLayout::new(&cfg, max_seq).unwrap();
    let n = u32::from_le_bytes(body[16..20].try_into().unwrap()) as usize;
    let tokens: Vec<u32> = (1..n).map(|i| u16::from_le_bytes([body[lay.tokens + 2 * i], body[lay.tokens + 2 * i + 1]]) as u32).collect();
    let want = generate_int(&blob, &[1], max_seq, Sampling::GREEDY, &mut Reference);
    assert_eq!(tokens, want.tokens);
    let full: Vec<_> = per_block_tokens.iter().take(per_block_tokens.len() - 1).collect();
    println!(
        "\n[{per_block} step txs per block] {} tokens in {blocks} blocks; tokens per block (full blocks): min {} max {}; \
         block production {:.0} ms total, {:.0} tokens/s of sequencer time\n",
        tokens.len(),
        full.iter().copied().min().unwrap_or(&0),
        full.iter().copied().max().unwrap_or(&0),
        exec.as_secs_f64() * 1e3,
        tokens.len() as f64 / exec.as_secs_f64()
    );
}

/// Compute per unit (one per transaction) across a whole story in the bytecode build, to
/// calibrate the program's cost estimate. `--ignored --nocapture`; prints CSV.
#[test]
#[ignore]
fn llm_bytecode_unit_costs() {
    let blob = model_blob();
    let (mut e, _) = setup("rollup/target/deploy/neuron_llm.so", &blob);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let max_seq: usize = std::env::var("LLM_MAX_SEQ").ok().and_then(|v| v.parse().ok()).unwrap_or(256);
    let session = keypair(11);
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let sampling = Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 3 };
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, sampling, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);
    println!("pos,unit,cu");
    for i in 0u32.. {
        let acct = e.rollup.get_account(&session.pubkey()).unwrap();
        let b = &acct.data()[SESSION_PREFIX..];
        let (pos, layer, done) = (u32::from_le_bytes(b[8..12].try_into().unwrap()), u32::from_le_bytes(b[12..16].try_into().unwrap()), u32::from_le_bytes(b[24..28].try_into().unwrap()));
        if done != 0 {
            break;
        }
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT),
            ix(e.program, 4, &[&1u16.to_le_bytes()[..], &0u32.to_le_bytes(), &i.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)]),
        ];
        let blk = one(&ixs, &[], &mut e);
        assert_ok(&blk, 0);
        println!("{pos},{layer},{}", blk.transactions[0].compute_units);
    }
}

/// Experiment: what the classifier unit costs with a 32,000-token vocabulary (stories15M's),
/// on a throwaway model with random weights, one small layer and the real tokenizer. Needs
/// `neuron_llm_rollup_profile.so` (features profile,sol-infer) and llm/weights/tokenizer.bin.
#[test]
#[ignore]
fn llm_vocab_32k_classifier_cost() {
    use neuron_llm_core::host::llama2c::Shape;
    let tok_bytes = read_program("llm/weights/tokenizer.bin");
    let shape = Shape { dim: 32, hidden: 32, n_layers: 1, n_heads: 4, n_kv_heads: 4, vocab: 32000, seq_len: 64 };
    let tok = Tokenizer::parse(&tok_bytes, shape.vocab).unwrap();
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
        eos: 1,
    };
    let blob = convert(&ck, &tok);
    println!("blob {} bytes", blob.len());
    // Locking a model this size takes more than one transaction (hashing and checking 32,001
    // vocabulary offsets), so the experiment places it already locked.
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 10_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program("rollup/target/deploy/neuron_llm_rollup_profile.so"));
    let model = keypair(10);
    let mut data = vec![0u8; MODEL_HEADER];
    data[0..4].copy_from_slice(b"NMDL");
    data[4..8].copy_from_slice(&1u32.to_le_bytes());
    data[8..12].copy_from_slice(&(blob.len() as u32).to_le_bytes());
    data[16..48].copy_from_slice(payer.pubkey().as_ref());
    data[48..80].copy_from_slice(Sha256::digest(&blob).as_slice());
    data.extend_from_slice(&blob);
    let mut acct = solana_account::AccountSharedData::new(Rent::default().minimum_balance(data.len()), data.len(), &program);
    solana_account::WritableAccount::data_as_mut_slice(&mut acct).copy_from_slice(&data);
    rollup.set_account(model.pubkey(), acct);
    let mut e = Env { rollup, payer, program, model };
    let cfg = Model::parse(&blob).unwrap().cfg;
    let max_seq = 32;
    let session = keypair(11);
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let sampling = Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 };
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        ix(
            e.program,
            3,
            &start_body(max_seq as u16, sampling, &[1]),
            vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)],
        ),
    ];
    assert_ok(&one(&start, &[&session], &mut e), 0);
    for heap in [None, Some(256 * 1024)] {
        let mut ixs = vec![ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT)];
        if let Some(bytes) = heap {
            ixs.push(ComputeBudgetInstruction::request_heap_frame(bytes));
        }
        ixs.push(ix(e.program, 4, &[&1u16.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)]));
        // Unit 1: the layer. Unit 2: the classifier (with sampling).
        for unit in ["layer", "classifier"] {
            let b = one(&ixs, &[], &mut e);
            let t = &b.transactions[0];
            println!("heap {heap:?}, {unit}: {:?}, {} CU", t.status, t.compute_units);
            for l in &t.logs {
                if l.contains("prof|") || l.contains("units ") || l.contains("rror") || l.contains("memory") {
                    println!("    {l}");
                }
            }
            if t.status.is_err() {
                break;
            }
        }
    }
}

// ---- models in parts ---------------------------------------------------------------

const PART_HEADER: usize = 48;
const KV_PART_HEADER: usize = 48;
const MAX_ACCOUNT: usize = 10 * 1024 * 1024;
const SEAL_CHUNK: usize = 1 << 20;

/// The fingerprint SealModel computes for a model in parts: h = SHA-256(h ‖ chunk) over 1 MiB
/// chunks of the whole blob, from 32 zero bytes.
fn chained_fingerprint(blob: &[u8]) -> [u8; 32] {
    let mut h = [0u8; 32];
    for c in blob.chunks(SEAL_CHUNK) {
        let mut d = Sha256::new();
        d.update(h);
        d.update(c);
        h = d.finalize().into();
    }
    h
}

struct Parted {
    env: Env,
    parts: Vec<Keypair>,
    lens: Vec<usize>,
    n_writes: usize,
    seal_txs: usize,
}

impl Parted {
    fn keys(&self) -> Vec<Pubkey> {
        self.parts.iter().map(|k| k.pubkey()).collect()
    }
}

/// Deploys `so`, creates the model account and its parts (at most `first` / `rest` bytes of
/// blob each), initializes them and uploads the blob in writes of `chunk` bytes. Stops
/// before sealing. `CHUNK` keeps each write inside Solana's 1,232-byte packet; the Neuron
/// rollup admits transactions up to 64 KiB, so a rollup-only model can use bigger writes.
fn upload_parts(so: &str, blob: &[u8], first: usize, rest: usize, chunk: usize) -> Parted {
    upload_parts_lens(so, blob, &part_lens(blob, first, rest).unwrap(), chunk)
}

/// [`upload_parts`] with the parts' lengths given.
fn upload_parts_lens(so: &str, blob: &[u8], lens: &[usize], chunk: usize) -> Parted {
    let lens = lens.to_vec();
    let n = lens.len();
    assert!(n >= 2, "{lens:?}");
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 10_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program(so));
    let mut e = Env { rollup, payer, program, model: keypair(10) };
    let parts: Vec<Keypair> = (1..n).map(|i| keypair(30 + i as u8)).collect();

    let rent = |space: usize| Rent::default().minimum_balance(space);
    let model_space = MODEL_HEADER + 32 * (n - 1) + lens[0];
    let mut ixs = vec![create_account(&e.payer.pubkey(), &e.model.pubkey(), rent(model_space), model_space as u64, &e.program)];
    for (p, &len) in parts.iter().zip(&lens[1..]) {
        ixs.push(create_account(&e.payer.pubkey(), &p.pubkey(), rent(PART_HEADER + len), (PART_HEADER + len) as u64, &e.program));
    }
    let mut init_accts = vec![AccountMeta::new(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)];
    init_accts.extend(parts.iter().map(|p| AccountMeta::new(p.pubkey(), false)));
    let mut body = (blob.len() as u32).to_le_bytes().to_vec();
    body.push(n as u8);
    ixs.push(ix(e.program, 0, &body, init_accts));
    let model_kp = keypair(10);
    let mut signers: Vec<&Keypair> = vec![&model_kp];
    signers.extend(parts.iter());
    assert_ok(&one(&ixs, &signers, &mut e), 0);

    // Writes, each inside one part: [model w, authority s] for part 0, [model, authority s,
    // part w] for the rest.
    let mut writes = vec![];
    let mut start = 0;
    for (i, &len) in lens.iter().enumerate() {
        for (j, c) in blob[start..start + len].chunks(chunk).enumerate() {
            let mut body = ((start + j * chunk) as u32).to_le_bytes().to_vec();
            body.extend_from_slice(c);
            let accts = if i == 0 {
                vec![AccountMeta::new(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)]
            } else {
                vec![AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true), AccountMeta::new(parts[i - 1].pubkey(), false)]
            };
            let t = tx(&e.rollup, &e.payer, &[ix(e.program, 1, &body, accts)], &[]);
            let limit = if chunk == CHUNK { 1232 } else { 64 * 1024 };
            assert!(bincode_len(&t) <= limit, "write tx is {} bytes", bincode_len(&t));
            writes.push(t);
        }
        start += len;
    }
    let n_writes = writes.len();
    for batch in writes.chunks(200) {
        let b = e.rollup.produce_block(batch.to_vec());
        for i in 0..b.transactions.len() {
            assert_ok(&b, i);
        }
    }
    Parted { env: e, parts, lens, n_writes, seal_txs: 0 }
}

fn model_and_parts(p: &Parted, model_writable: bool) -> Vec<AccountMeta> {
    let e = &p.env;
    let mut a = vec![if model_writable { AccountMeta::new(e.model.pubkey(), false) } else { AccountMeta::new_readonly(e.model.pubkey(), false) }, AccountMeta::new_readonly(e.payer.pubkey(), true)];
    a.extend(p.parts.iter().map(|k| AccountMeta::new_readonly(k.pubkey(), false)));
    a
}

/// SealModel until it's done (two units per transaction), then FinalizeModel. Checks the
/// fingerprint against the host's.
fn seal_and_finalize(p: &mut Parted, blob: &[u8]) {
    let cfg = Model::parse(blob).unwrap().cfg;
    let units = blob.len().div_ceil(SEAL_CHUNK) + (cfg.vocab + 1).div_ceil(8192);
    loop {
        let sealed = u32::from_le_bytes(p.env.rollup.get_account(&p.env.model.pubkey()).unwrap().data()[80..84].try_into().unwrap()) as usize;
        if sealed == units {
            break;
        }
        let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(p.env.program, 7, &2u16.to_le_bytes(), model_and_parts(p, true))];
        let b = one(&ixs, &[], &mut p.env);
        assert_ok(&b, 0);
        p.seal_txs += 1;
        assert!(p.seal_txs < 100, "runaway seal");
    }
    let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(p.env.program, 2, &[], model_and_parts(p, true))];
    let b = one(&ixs, &[], &mut p.env);
    assert_ok(&b, 0);
    let fp = chained_fingerprint(blob);
    let hex: String = fp.iter().map(|b| format!("{b:02x}")).collect();
    assert!(b.transactions[0].logs.iter().any(|l| l.contains(&format!("fingerprint {hex}"))), "{:?}", b.transactions[0].logs);
    let acct = p.env.rollup.get_account(&p.env.model.pubkey()).unwrap();
    assert_eq!(u32::from_le_bytes(acct.data()[4..8].try_into().unwrap()), 1, "finalized");
    assert_eq!(&acct.data()[48..80], &fp);
    // Every part holds exactly its piece of the blob.
    let n = p.lens.len();
    assert_eq!(&acct.data()[MODEL_HEADER + 32 * (n - 1)..], &blob[..p.lens[0]]);
    let mut start = p.lens[0];
    for (k, &len) in p.parts.iter().zip(&p.lens[1..]) {
        assert_eq!(&p.env.rollup.get_account(&k.pubkey()).unwrap().data()[PART_HEADER..], &blob[start..start + len]);
        start += len;
    }
}

fn in_parts_matches_the_host(so: &str) {
    let blob = model_blob();
    // Small parts, so stories260K splits into several (one layer is ~41 KB).
    let mut p = upload_parts(so, &blob, 120_000, 100_000, CHUNK);
    seal_and_finalize(&mut p, &blob);
    let keys = p.keys();
    for (i, sampling) in [Sampling::GREEDY, Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 }].into_iter().enumerate() {
        let want = generate_int(&blob, &[1], 256, sampling, &mut Reference);
        let got = generate_with(&mut p.env, &blob, 256, sampling, &[1], &keys, &keypair(40 + i as u8));
        assert_eq!(got.tokens, want.tokens, "{} parts, {sampling:?}", p.lens.len());
    }
}

#[test]
fn llm_in_parts_matches_the_host_on_the_rollup() {
    in_parts_matches_the_host("rollup/target/deploy/neuron_llm_rollup.so");
}

#[test]
fn llm_in_parts_matches_the_host_in_bytecode() {
    in_parts_matches_the_host("rollup/target/deploy/neuron_llm.so");
}

#[test]
fn llm_parts_are_checked() {
    let so = "rollup/target/deploy/neuron_llm_rollup.so";
    let blob = model_blob();
    let mut p = upload_parts(so, &blob, 120_000, 100_000, CHUNK);
    let (program, model, payer) = (p.env.program, p.env.model.pubkey(), p.env.payer.pubkey());
    let keys = p.keys();

    // Finalize before sealing: NotSealed.
    let fin = |p: &Parted| [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(program, 2, &[], model_and_parts(p, true))];
    let ixs = fin(&p);
    assert!(failed_with(&one(&ixs, &[], &mut p.env), 0x4c0d));

    // Sealing stops writes: NotLoading.
    let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(program, 7, &1u16.to_le_bytes(), model_and_parts(&p, true))];
    assert_ok(&one(&ixs, &[], &mut p.env), 0);
    let write = ix(program, 1, &[&0u32.to_le_bytes()[..], &[0u8; 8]].concat(), vec![AccountMeta::new(model, false), AccountMeta::new_readonly(payer, true)]);
    assert!(failed_with(&one(&[write], &[], &mut p.env), 0x4c06));

    seal_and_finalize(&mut p, &blob);

    // A Step needs the model's own parts, in order.
    let session = keypair(11);
    let cfg = Model::parse(&blob).unwrap().cfg;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, 64).unwrap().len;
    let start = [
        create_account(&payer, &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &program),
        ix(program, 3, &start_body(64, Sampling::GREEDY, &[1]), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(payer, true)]),
    ];
    assert_ok(&one(&start, &[&session], &mut p.env), 0);
    let step = |parts: Vec<Pubkey>| {
        let mut a = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(model, false)];
        a.extend(parts.into_iter().map(|k| AccountMeta::new_readonly(k, false)));
        [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(program, 4, &[&1u16.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), a)]
    };
    const WRONG_PART: u32 = 0x4c0c;
    let pos = |e: &Env| u32::from_le_bytes(e.rollup.get_account(&session.pubkey()).unwrap().data()[SESSION_PREFIX + 8..SESSION_PREFIX + 12].try_into().unwrap());
    let layer = |e: &Env| u32::from_le_bytes(e.rollup.get_account(&session.pubkey()).unwrap().data()[SESSION_PREFIX + 12..SESSION_PREFIX + 16].try_into().unwrap());
    // A Step brings only the parts its next units need (a big model doesn't fit one
    // transaction). With none, it runs what the model account alone holds, then stops: no
    // error, and nothing past the first missing region.
    let before = (pos(&p.env), layer(&p.env));
    let ixs = step(vec![]);
    assert_ok(&one(&ixs, &[], &mut p.env), 0);
    assert_eq!((pos(&p.env), layer(&p.env)), before, "the first layer isn't in the model account, so nothing ran");
    // Any order works: each part says where it starts.
    let mut swapped = keys.clone();
    swapped.reverse();
    let ixs = step(swapped);
    assert_ok(&one(&ixs, &[], &mut p.env), 0);
    assert!((pos(&p.env), layer(&p.env)) != before, "with every part, the unit ran");
    // A copy of a part, owned by the program but not in the model's part table.
    let fake = keypair(60);
    let real = p.env.rollup.get_account(&keys[0]).unwrap();
    p.env.rollup.set_account(fake.pubkey(), real.clone());
    let mut faked = keys.clone();
    faked[0] = fake.pubkey();
    let ixs = step(faked);
    assert!(failed_with(&one(&ixs, &[], &mut p.env), WRONG_PART), "a part not in the table");
    let ixs = step(keys.clone());
    assert_ok(&one(&ixs, &[], &mut p.env), 0);

    // A finalized model in parts can't be closed.
    let mut close = vec![AccountMeta::new(model, false), AccountMeta::new_readonly(payer, true), AccountMeta::new(payer, false)];
    close.extend(keys.iter().map(|k| AccountMeta::new(*k, false)));
    assert!(failed_with(&one(&[ix(program, 5, &[], close)], &[], &mut p.env), 0x4c06));
}

#[test]
fn llm_unfinished_parts_return_their_deposits() {
    let blob = model_blob();
    let mut p = upload_parts("rollup/target/deploy/neuron_llm_rollup.so", &blob, 120_000, 100_000, CHUNK);
    let (program, model, payer) = (p.env.program, p.env.model.pubkey(), p.env.payer.pubkey());
    let keys = p.keys();
    // Half sealed, then abandoned.
    let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(program, 7, &1u16.to_le_bytes(), model_and_parts(&p, true))];
    assert_ok(&one(&ixs, &[], &mut p.env), 0);
    let held: u64 = std::iter::once(model).chain(keys.iter().copied()).map(|k| p.env.rollup.balance(&k)).sum();
    // Every part has to come along.
    let mut close = vec![AccountMeta::new(model, false), AccountMeta::new_readonly(payer, true), AccountMeta::new(payer, false)];
    assert!(failed_with(&one(&[ix(program, 5, &[], close.clone())], &[], &mut p.env), 0x4c0c));
    // (That failed attempt still paid its fee, so count from here.)
    let before = p.env.rollup.balance(&payer);
    close.extend(keys.iter().map(|k| AccountMeta::new(*k, false)));
    let b = one(&[ix(program, 5, &[], close)], &[], &mut p.env);
    assert_ok(&b, 0);
    assert_eq!(p.env.rollup.balance(&payer), before + held - b.transactions[0].fee);
    assert!(is_gone(&p.env, &model));
    for k in &keys {
        assert!(is_gone(&p.env, k));
    }
}

/// stories15M (15M parameters, a 32,000-token vocabulary, 15.96 MB: two accounts) end to
/// end on the rollup: upload, seal, finalize, then a sampled story that must match the host
/// token for token. Needs llm/weights/stories15M.bin and tokenizer.bin (llm/fetch.sh).
#[test]
#[ignore]
fn llm_stories15m_on_the_rollup() {
    let ck = Checkpoint::parse(&read_program("llm/weights/stories15M.bin")).expect("checkpoint");
    let tok = Tokenizer::parse(&read_program("llm/weights/tokenizer.bin"), ck.shape.vocab).expect("tokenizer");
    let blob = convert(&ck, &tok);
    let first = MAX_ACCOUNT - MODEL_HEADER - 32 * 7;
    let mut p = upload_parts("rollup/target/deploy/neuron_llm_rollup.so", &blob, first, MAX_ACCOUNT - PART_HEADER, 32 * 1024);
    seal_and_finalize(&mut p, &blob);
    println!("\n[stories15M] {} bytes in {} parts ({:?}); {} write txs, {} seal txs", blob.len(), p.lens.len(), p.lens, p.n_writes, p.seal_txs);
    let keys = p.keys();
    let prompt: Vec<u16> = tok.encode("Once upon a time", true).into_iter().map(|t| t as u16).collect();
    let sampling = Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 7 };
    let want = generate_int(&blob, &prompt, 256, sampling, &mut Reference);
    let got = generate_with(&mut p.env, &blob, 256, sampling, &prompt, &keys, &keypair(11));
    report("stories15M, rollup sol_infer", p.n_writes, &blob, &got);
    assert_eq!(got.tokens, want.tokens);
}

// ---- the spend judge -------------------------------------------------------------------------
//
// The judge (llm/judge) is a model of our own that reads a payment request and answers
// approve, ask or block. It runs on this same program, unchanged: a session's prompt is the
// request, its first generated token is the verdict. Needs llm/judge/model/judge.bin.

use neuron_llm_core::judge::{self, normalize, Verdict};

fn judge_model() -> (Vec<u8>, Tokenizer) {
    let ck = Checkpoint::parse(&read_program("llm/judge/model/judge.bin")).expect("judge checkpoint");
    let tok = Tokenizer::parse(&read_program("llm/judge/model/judge-tok.bin"), ck.shape.vocab).expect("judge tokenizer");
    (convert(&ck, &tok), tok)
}

/// The hand-written dev requests (llm/judge/handwritten-dev.tsv) as (label, prompt).
fn judge_requests(tok: &Tokenizer, vocab: usize) -> Vec<(String, Vec<u16>)> {
    const AMOUNTS: [&str; 4] = ["1-2x", "2-5x", "5-20x", "20x+"];
    let text = String::from_utf8(read_program("llm/judge/handwritten-dev.tsv")).unwrap();
    text.lines()
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            let amount = judge::AMOUNT_UP_TO_2X + AMOUNTS.iter().position(|a| *a == f[1]).unwrap() as u16;
            let category = judge::CATEGORIES.iter().position(|c| *c == f[3]).unwrap() as u8;
            let words: Vec<u16> = tok.encode(&normalize(f[5]), false).into_iter().map(|t| t as u16).collect();
            let mut out = [0u16; judge::MAX_PROMPT];
            let n = judge::prompt(amount, f[2] == "known", category, &words, vocab, &mut out).unwrap();
            (f[0].to_string(), out[..n].to_vec())
        })
        .collect()
}

fn judge_on_chain(so: &str, label: &str) {
    let (blob, tok) = judge_model();
    let vocab = Model::parse(&blob).unwrap().cfg.vocab;
    let (mut e, n_writes) = setup(so, &blob);
    let reqs = judge_requests(&tok, vocab);
    assert!(reqs.len() < 150, "session keypairs are numbered from 100");
    let (mut txs, mut cu, mut max_txs, mut right) = (0usize, 0u64, 0usize, 0usize);
    for (i, (want, prompt)) in reqs.iter().enumerate() {
        // Room for the verdict and one more position (the model writes BOS after it).
        let max_seq = prompt.len() + 2;
        let r = generate_with(&mut e, &blob, max_seq, Sampling::GREEDY, prompt, &[], &keypair(100 + i as u8));
        let host = generate_int(&blob, prompt, max_seq, Sampling::GREEDY, &mut Reference);
        assert_eq!(r.tokens, host.tokens, "request {i}: the on-chain answer differs from the host's");
        let verdict = r.tokens.first().map_or(Verdict::Ask, |&t| Verdict::from_token(t));
        right += (verdict.name() == want) as usize;
        txs += r.step_txs;
        cu += r.total_cu;
        max_txs = max_txs.max(r.step_txs);
    }
    let n = reqs.len() as f64;
    println!(
        "\n[judge, {label}] model {} bytes in {n_writes} write txs; {} requests, every verdict identical to the host\n  \
         {:.1} step txs per decision (at most {max_txs}), {:.0} CU per decision, {right} of {} verdicts right\n",
        blob.len(),
        reqs.len(),
        txs as f64 / n,
        cu as f64 / n,
        reqs.len()
    );
}

#[test]
fn judge_in_plain_bytecode_matches_the_host() {
    judge_on_chain("rollup/target/deploy/neuron_llm.so", "plain bytecode (Solana)");
}

#[test]
fn judge_on_the_rollup_matches_the_host() {
    judge_on_chain("rollup/target/deploy/neuron_llm_rollup.so", "rollup, sol_infer");
}

// ---- a big model: SmolLM2-360M-Instruct -------------------------------------------------

/// A story session: the head account and its cache parts at their seeded addresses, started
/// with StartSessionWith.
fn start_story(e: &mut Env, session: &Keypair, cfg: &neuron_llm_core::layout::Config, max_seq: usize, part_layers: usize, max_new: usize, sampling: Sampling, repeat: (u32, u16), prompt: &[u16]) -> Vec<Pubkey> {
    let lay = SessionLayout::new(cfg, max_seq).unwrap();
    let head = SESSION_PREFIX + lay.head_len(part_layers);
    let keys: Vec<Pubkey> = (0..lay.n_kv_parts(cfg, part_layers)).map(|j| Pubkey::create_with_seed(&session.pubkey(), &format!("kv{j}"), &e.program).unwrap()).collect();
    let mut ixs = vec![create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(head), head as u64, &e.program)];
    for (j, k) in keys.iter().enumerate() {
        let len = KV_PART_HEADER + lay.kv_part(cfg, part_layers, j).1;
        ixs.push(solana_system_interface::instruction::create_account_with_seed(&e.payer.pubkey(), k, &session.pubkey(), &format!("kv{j}"), Rent::default().minimum_balance(len), len as u64, &e.program));
    }
    let body = start_with_body(max_seq, part_layers, max_new, sampling, repeat, prompt);
    let mut accts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)];
    accts.extend(keys.iter().map(|k| AccountMeta::new(*k, false)));
    ixs.push(ix(e.program, 9, &body, accts));
    assert_ok(&one(&ixs, &[session], e), 0);
    keys
}

/// StartSessionWith's instruction data, past its tag.
fn start_with_body(max_seq: usize, part_layers: usize, max_new: usize, sampling: Sampling, repeat: (u32, u16), prompt: &[u16]) -> Vec<u8> {
    let mut body: Vec<u8> = [max_seq as u16, part_layers as u16, max_new as u16].iter().flat_map(|v| v.to_le_bytes()).collect();
    body.extend_from_slice(&sampling.temp_q16.to_le_bytes());
    body.extend_from_slice(&sampling.min_p_q16.to_le_bytes());
    body.extend_from_slice(&sampling.seed.to_le_bytes());
    body.extend_from_slice(&repeat.0.to_le_bytes());
    body.extend_from_slice(&repeat.1.to_le_bytes());
    body.extend(prompt.iter().flat_map(|t| t.to_le_bytes()));
    body
}

/// Steps a story session (bringing every cache part) until its turn is over; returns the
/// tokens it holds after `from`.
fn story_turn(e: &mut Env, session: &Pubkey, kv: &[Pubkey], cfg: &neuron_llm_core::layout::Config, from: usize) -> Vec<u32> {
    let mut accts = vec![AccountMeta::new(*session, false), AccountMeta::new_readonly(e.model.pubkey(), false)];
    accts.extend(kv.iter().map(|k| AccountMeta::new(*k, false)));
    for i in 0u32.. {
        let body = e.rollup.get_account(session).unwrap().data()[SESSION_PREFIX..SESSION_PREFIX + 96].to_vec();
        if u32::from_le_bytes(body[24..28].try_into().unwrap()) != 0 {
            break;
        }
        assert!(i < 500, "runaway");
        let step = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(e.program, 4, &[&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes(), &i.to_le_bytes()].concat(), accts.clone())];
        assert_ok(&one(&step, &[], e), 0);
    }
    let acct = e.rollup.get_account(session).unwrap();
    let body = &acct.data()[SESSION_PREFIX..];
    let lay = SessionLayout::new(cfg, u32::from_le_bytes(body[4..8].try_into().unwrap()) as usize).unwrap();
    let n = u32::from_le_bytes(body[16..20].try_into().unwrap()) as usize;
    (from..n).map(|i| u16::from_le_bytes([body[lay.tokens + 2 * i], body[lay.tokens + 2 * i + 1]]) as u32).collect()
}

/// A story session on the rollup: the cache in parts at seeded addresses, a turn limit, turns
/// appended and one rewound and written again, each matching the host doing the same. Only the
/// session's authority may append or rewind, and a cache part must be the session's own.
#[test]
fn llm_story_session_append_and_rewind() {
    use neuron_llm_core::{
        forward::{step, Scratch, Step},
        layout::{Session, SessionShape},
    };
    const WRONG_AUTHORITY: u32 = 0x4c03;
    const WRONG_KV_PART: u32 = 0x4c0e;
    const NOT_APPENDABLE: u32 = 0x4c0f;
    let blob = model_blob();
    let (mut e, _) = setup("rollup/target/deploy/neuron_llm_rollup.so", &blob);
    let model = Model::parse(&blob).unwrap();
    let cfg = model.cfg;
    let (max_seq, part_layers, max_new) = (128usize, 2usize, 10usize);
    let sampling = Sampling { temp_q16: 52429, min_p_q16: 6554, seed: 5 };
    let prompt: Vec<u16> = vec![1, 403, 407, 261];
    let session = keypair(11);
    // A repetition penalty of 1.3 over the last 32 positions.
    let repeat = (85197u32, 32u16);
    let kv = start_story(&mut e, &session, &cfg, max_seq, part_layers, max_new, sampling, repeat, &prompt);
    assert_eq!(kv.len(), 3);

    let lay = SessionLayout::new(&cfg, max_seq).unwrap();
    let mut host = vec![0u8; lay.len];
    let mut hs = Session::init_with(cfg, &mut host, SessionShape { max_seq, part_layers: 0, max_new, repeat_q16: repeat.0, repeat_window: repeat.1 as usize }, &prompt, sampling, &e.model.pubkey().to_bytes()).unwrap();
    let (ni, nb) = Scratch::sizes(&cfg, max_seq);
    let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
    let mut scratch = Scratch::new(&cfg, max_seq, &mut i32s, &mut i8s);
    let mut host_turn = |hs: &mut Session| -> Vec<u32> {
        let mut out = vec![];
        loop {
            match step(&model, hs, &mut scratch, &mut Reference) {
                Step::Done => return out,
                Step::Token(t) => out.push(t),
                _ => {}
            }
        }
    };
    let own = |e: &Env, tag: u8, body: Vec<u8>, who: &Pubkey| ix(e.program, tag, &body, vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(*who, true)]);
    let append_body = |tokens: &[u16]| -> Vec<u8> { [&(max_new as u16).to_le_bytes()[..], &tokens.iter().flat_map(|t| t.to_le_bytes()).collect::<Vec<u8>>()].concat() };

    // Turn one, up to the limit.
    let t1 = story_turn(&mut e, &session.pubkey(), &kv, &cfg, prompt.len());
    assert_eq!(t1, host_turn(&mut hs));
    assert_eq!(t1.len(), max_new);
    let mut n = prompt.len() + t1.len();

    // Turn two, appended.
    let more: Vec<u16> = vec![400, 261];
    let stranger = keypair(40);
    e.rollup.airdrop(&stranger.pubkey(), SOL);
    let wrong = own(&e, 8, append_body(&more), &stranger.pubkey());
    assert!(failed_with(&one(&[wrong], &[&stranger], &mut e), WRONG_AUTHORITY));
    assert_ok(&one(&[own(&e, 8, append_body(&more), &e.payer.pubkey())], &[], &mut e), 0);
    assert!(failed_with(&one(&[own(&e, 8, append_body(&more), &e.payer.pubkey())], &[], &mut e), NOT_APPENDABLE), "not while a turn runs");
    hs.append(&more, max_new).unwrap();
    n += more.len();
    let t2 = story_turn(&mut e, &session.pubkey(), &kv, &cfg, n);
    assert_eq!(t2, host_turn(&mut hs));

    // Rewound to before turn two and written again: a different draw from the same place.
    let back = (prompt.len() + t1.len()) as u32;
    let wrong = own(&e, 10, back.to_le_bytes().to_vec(), &stranger.pubkey());
    assert!(failed_with(&one(&[wrong], &[&stranger], &mut e), WRONG_AUTHORITY));
    assert_ok(&one(&[own(&e, 10, back.to_le_bytes().to_vec(), &e.payer.pubkey())], &[], &mut e), 0);
    assert_ok(&one(&[own(&e, 8, append_body(&more), &e.payer.pubkey())], &[], &mut e), 0);
    hs.rewind(back as usize).unwrap();
    hs.append(&more, max_new).unwrap();
    let t2b = story_turn(&mut e, &session.pubkey(), &kv, &cfg, n);
    assert_eq!(t2b, host_turn(&mut hs));
    assert_ne!(t2b, t2, "the generator moved on");

    // Another session's cache part can't stand in for this one's.
    let other = keypair(12);
    assert_ok(&one(&[own(&e, 10, (prompt.len() as u32).to_le_bytes().to_vec(), &e.payer.pubkey())], &[], &mut e), 0);
    assert_ok(&one(&[own(&e, 8, append_body(&more), &e.payer.pubkey())], &[], &mut e), 0);
    let other_kv = start_story(&mut e, &other, &cfg, max_seq, part_layers, max_new, sampling, repeat, &prompt);
    let mut accts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false)];
    accts.extend([AccountMeta::new(other_kv[0], false), AccountMeta::new(kv[1], false), AccountMeta::new(kv[2], false)]);
    let step = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(e.program, 4, &[&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), accts)];
    assert!(failed_with(&one(&step, &[], &mut e), WRONG_KV_PART));

    // Closing the session closes its cache parts too.
    let close = ix(e.program, 6, &[], [vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true), AccountMeta::new(stranger.pubkey(), false)], kv.iter().map(|k| AccountMeta::new(*k, false)).collect()].concat());
    assert_ok(&one(&[close], &[], &mut e), 0);
    assert!(is_gone(&e, &session.pubkey()) && kv.iter().all(|k| is_gone(&e, k)));
}

/// StartSession and StartSessionWith take only a new account or the signer's own session, and
/// cache parts that are new or already the session's. A model, or someone else's session, is
/// never taken over, even when its size fits.
fn session_start_takes_only_new_or_own_accounts(so: &str) {
    const WRONG_AUTHORITY: u32 = 0x4c03;
    const ALREADY_INITIALIZED: u32 = 0x4c05;
    const WRONG_KV_PART: u32 = 0x4c0e;
    let blob = model_blob();
    let (mut e, _) = setup(so, &blob);
    let (payer, program, model) = (e.payer.pubkey(), e.program, e.model.pubkey());
    let cfg = Model::parse(&blob).unwrap().cfg;
    let rent = |space: usize| Rent::default().minimum_balance(space);
    let stranger = keypair(13);
    e.rollup.airdrop(&stranger.pubkey(), 10 * SOL);
    let max_seq = 16;
    let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let start = |acct: Pubkey, who: Pubkey| {
        ix(program, 3, &start_body(max_seq as u16, Sampling::GREEDY, &[1]), vec![AccountMeta::new(acct, false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(who, true)])
    };
    let data = |e: &Env, k: &Pubkey| e.rollup.get_account(k).unwrap().data().to_vec();

    // A model still loading, exactly a session's size: neither a stranger nor the model's own
    // authority can start a session in it, and it's left as it was.
    let loading = keypair(12);
    let init = [
        create_account(&payer, &loading.pubkey(), rent(space), space as u64, &program),
        ix(program, 0, &((space - MODEL_HEADER) as u32).to_le_bytes(), vec![AccountMeta::new(loading.pubkey(), false), AccountMeta::new_readonly(payer, true)]),
    ];
    assert_ok(&one(&init, &[&loading], &mut e), 0);
    let before = data(&e, &loading.pubkey());
    let b = one(&[start(loading.pubkey(), stranger.pubkey())], &[&stranger], &mut e);
    assert!(failed_with(&b, ALREADY_INITIALIZED), "a stranger takes a loading model: {:?}", b.transactions[0].status);
    let b = one(&[start(loading.pubkey(), payer)], &[], &mut e);
    assert!(failed_with(&b, ALREADY_INITIALIZED), "its authority turns it into a session: {:?}", b.transactions[0].status);
    assert_eq!(data(&e, &loading.pubkey()), before);

    // A finalized model's header in an account of a session's size. No real model is that
    // small, so the account is placed directly; the program reads only the header.
    let finalized = keypair(61);
    let mut header = data(&e, &model)[..MODEL_HEADER].to_vec();
    header.resize(space, 0);
    let acct = solana_account::Account { lamports: rent(space), data: header.clone(), owner: program, executable: false, rent_epoch: 0 };
    e.rollup.set_account(finalized.pubkey(), acct.into());
    let b = one(&[start(finalized.pubkey(), stranger.pubkey())], &[&stranger], &mut e);
    assert!(failed_with(&b, ALREADY_INITIALIZED), "a stranger takes a finalized model: {:?}", b.transactions[0].status);
    assert_eq!(data(&e, &finalized.pubkey()), header);

    // A new account works, and only the session's authority can restart it.
    let session = keypair(14);
    let create = create_account(&payer, &session.pubkey(), rent(space), space as u64, &program);
    assert_ok(&one(&[create, start(session.pubkey(), payer)], &[&session], &mut e), 0);
    let b = one(&[start(session.pubkey(), stranger.pubkey())], &[&stranger], &mut e);
    assert!(failed_with(&b, WRONG_AUTHORITY), "a stranger restarts someone's session: {:?}", b.transactions[0].status);
    assert_ok(&one(&[start(session.pubkey(), payer)], &[], &mut e), 0);

    // A cache part's address holding a model. Whoever holds the session's key can put one
    // there, but starting the session must not reset it into a cache part.
    let story = keypair(15);
    let (story_seq, part_layers) = (32usize, 2usize);
    let lay = SessionLayout::new(&cfg, story_seq).unwrap();
    let head = SESSION_PREFIX + lay.head_len(part_layers);
    let seed = |j: usize| format!("kv{j}");
    let keys: Vec<Pubkey> = (0..lay.n_kv_parts(&cfg, part_layers)).map(|j| Pubkey::create_with_seed(&story.pubkey(), &seed(j), &program).unwrap()).collect();
    let lens: Vec<usize> = (0..keys.len()).map(|j| KV_PART_HEADER + lay.kv_part(&cfg, part_layers, j).1).collect();
    let create_part = |j: usize| solana_system_interface::instruction::create_account_with_seed(&payer, &keys[j], &story.pubkey(), &seed(j), rent(lens[j]), lens[j] as u64, &program);
    let mut ixs = vec![create_account(&payer, &story.pubkey(), rent(head), head as u64, &program)];
    ixs.extend((0..keys.len()).map(create_part));
    ixs.push(ix(program, 0, &((lens[0] - MODEL_HEADER) as u32).to_le_bytes(), vec![AccountMeta::new(keys[0], false), AccountMeta::new_readonly(payer, true)]));
    assert_ok(&one(&ixs, &[&story], &mut e), 0);
    let mut accts = vec![AccountMeta::new(story.pubkey(), false), AccountMeta::new_readonly(model, false), AccountMeta::new_readonly(payer, true)];
    accts.extend(keys.iter().map(|k| AccountMeta::new(*k, false)));
    let start_story = ix(program, 9, &start_with_body(story_seq, part_layers, 0, Sampling::GREEDY, (0, 0), &[1]), accts);
    let before = data(&e, &keys[0]);
    let b = one(&[start_story.clone()], &[], &mut e);
    assert!(failed_with(&b, WRONG_KV_PART), "a model reset into a cache part: {:?}", b.transactions[0].status);
    assert_eq!(data(&e, &keys[0]), before);

    // With the model gone and a new account in its place, the session starts, and its
    // authority can restart it with the same cache parts.
    let close = ix(program, 5, &[], vec![AccountMeta::new(keys[0], false), AccountMeta::new_readonly(payer, true), AccountMeta::new(payer, false)]);
    assert_ok(&one(&[close], &[], &mut e), 0);
    assert_ok(&one(&[create_part(0)], &[&story], &mut e), 0);
    assert_ok(&one(&[start_story.clone()], &[], &mut e), 0);
    let step = [ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT), ix(program, 4, &[&8u16.to_le_bytes()[..], &0u32.to_le_bytes()].concat(), [vec![AccountMeta::new(story.pubkey(), false), AccountMeta::new_readonly(model, false)], keys.iter().map(|k| AccountMeta::new(*k, false)).collect()].concat())];
    assert_ok(&one(&step, &[], &mut e), 0);
    assert_ok(&one(&[start_story], &[], &mut e), 0);
}

#[test]
fn llm_session_start_takes_only_new_or_own_accounts_in_bytecode() {
    session_start_takes_only_new_or_own_accounts("rollup/target/deploy/neuron_llm.so");
}

#[test]
fn llm_session_start_takes_only_new_or_own_accounts_on_the_rollup() {
    session_start_takes_only_new_or_own_accounts("rollup/target/deploy/neuron_llm_rollup.so");
}

/// Puts a finalized model straight into the chain's state, the way a model is set at genesis
/// (`neuron_sequencer::models`). Returns the part accounts' keys.
fn place_model(e: &mut Env, blob: &[u8], lens: &[usize]) -> Vec<Pubkey> {
    let accounts = neuron_sequencer::models::model_accounts(&e.program, &e.model.pubkey(), &e.payer.pubkey(), blob, lens, false).unwrap();
    let parts = accounts[1..].iter().map(|(k, _)| *k).collect();
    for (k, a) in accounts {
        e.rollup.set_account(k, a);
    }
    parts
}

/// A model placed at genesis in parts runs like an uploaded one: the same accounts, byte for
/// byte, as uploading, sealing and finalizing would leave, and the same tokens as the host.
#[test]
fn llm_genesis_model_in_parts_matches_the_host() {
    let blob = model_blob();
    let lens = part_lens_by_region(&blob, 60_000).unwrap();
    assert!(lens.len() >= 5, "{lens:?}");
    // Uploaded the usual way, for comparison.
    let mut parted = upload_parts_lens("rollup/target/deploy/neuron_llm_rollup.so", &blob, &lens, CHUNK);
    seal_and_finalize(&mut parted, &blob);
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 10_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program("rollup/target/deploy/neuron_llm_rollup.so"));
    let mut e = Env { rollup, payer, program, model: keypair(10) };
    let parts = place_model(&mut e, &blob, &lens);
    let model = e.rollup.get_account(&e.model.pubkey()).unwrap();
    let uploaded = parted.env.rollup.get_account(&parted.env.model.pubkey()).unwrap();
    // Same header (state, length, parts, authority, fingerprint, sealing count) and first part;
    // the part table differs only in the parts' addresses.
    assert_eq!(model.data()[..MODEL_HEADER], uploaded.data()[..MODEL_HEADER]);
    let ds = MODEL_HEADER + 32 * (lens.len() - 1);
    assert_eq!(model.data()[ds..], uploaded.data()[ds..]);
    for (i, k) in parts.iter().enumerate() {
        assert_eq!(*k, neuron_sequencer::models::part_address(&e.model.pubkey(), i + 1, &program));
        let (ours, theirs) = (e.rollup.get_account(k).unwrap(), parted.env.rollup.get_account(&parted.parts[i].pubkey()).unwrap());
        assert_eq!(ours.data()[PART_HEADER..], theirs.data()[PART_HEADER..]);
        assert_eq!(ours.data()[..16], theirs.data()[..16]);
    }
    let run = generate_with(&mut e, &blob, 64, Sampling::GREEDY, &[1], &parts, &keypair(11));
    assert_eq!(run.tokens, generate_int(&blob, &[1], 64, Sampling::GREEDY, &mut Reference).tokens);
}

// ---- big models -------------------------------------------------------------------
//
// A chain with room for big models reads a layer's weights where they are: the layer's part is
// in the transaction without being handed to the program (StepInPlace, instruction 11). The
// tests use the small model, whose parts would fit anywhere; what they check doesn't depend on
// a part's size. SmolLM2-1.7B itself, whose layers are 67 MB each, is checked end to end by
// `node llm/story-check.cjs --model smollm2-1.7b-instruct`.

const WRONG_PART: u32 = 0x4c0c;

/// The small model placed the way genesis places one, each layer in a part of its own, on a
/// chain with or without room for big models.
struct Placed {
    e: Env,
    blob: Vec<u8>,
    /// Part accounts 1.. (`parts[i - 1]` is part i).
    parts: Vec<Pubkey>,
    /// The parts that hold a layer, and every other part (indexes from 1).
    layers: Vec<usize>,
    others: Vec<usize>,
}

fn placed(so: &str, big_models: bool) -> Placed {
    let blob = model_blob();
    let lens = part_lens_by_region(&blob, 60_000).unwrap();
    let mut rollup = Rollup::with_config(GENESIS, RollupConfig { big_models, ..RollupConfig::default() });
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 10_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program(so));
    let mut e = Env { rollup, payer, program, model: keypair(10) };
    let parts = place_model(&mut e, &blob, &lens);
    let m = Model::parse(&blob).unwrap();
    let mut starts = vec![0usize];
    for l in &lens {
        starts.push(starts.last().unwrap() + l);
    }
    let layers: Vec<usize> = (0..m.cfg.n_layers).map(|l| (1..lens.len()).find(|&i| starts[i] == m.lay.layer_base(l)).expect("each layer starts a part")).collect();
    let others = (1..lens.len()).filter(|i| !layers.contains(i)).collect();
    Placed { e, blob, parts, layers, others }
}

impl Placed {
    /// A session of `max_seq` positions from the BOS token, greedy.
    fn start(&mut self, session: &Keypair, max_seq: usize) {
        let cfg = Model::parse(&self.blob).unwrap().cfg;
        let space = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
        let e = &mut self.e;
        let accounts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)];
        let start = [
            create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
            ix(e.program, 3, &start_body(max_seq as u16, Sampling::GREEDY, &[1]), accounts),
        ];
        let b = one(&start, &[session], e);
        assert_ok(&b, 0);
    }

    /// A StepInPlace on `session`. `listed` are the parts the instruction says to read in
    /// place, `named` the ones the transaction carries without handing them to the program
    /// (on the compute-budget instruction, which the chain never runs with accounts), and
    /// `passed` the ones the program is handed. A well-formed Step lists what it names.
    fn step_in_place(&self, session: &Pubkey, listed: &[usize], named: &[usize], passed: &[usize]) -> Vec<Instruction> {
        let read_only = |i: &usize| AccountMeta::new_readonly(self.parts[*i - 1], false);
        let mut limit = ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT);
        limit.accounts.extend(named.iter().map(read_only));
        let mut accounts = vec![AccountMeta::new(*session, false), AccountMeta::new_readonly(self.e.model.pubkey(), false)];
        accounts.extend(passed.iter().map(read_only));
        let mut body = [&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes(), &[listed.len() as u8]].concat();
        body.extend(listed.iter().map(|&i| i as u8));
        vec![limit, ix(self.e.program, 11, &body, accounts)]
    }

    fn session_at(&self, session: &Pubkey) -> (u32, u32) {
        let acct = self.e.rollup.get_account(session).unwrap();
        let body = &acct.data()[SESSION_PREFIX..];
        (u32::from_le_bytes(body[8..12].try_into().unwrap()), u32::from_le_bytes(body[12..16].try_into().unwrap()))
    }
}

/// Every layer read in place, the rest handed to the program as always: the same tokens as
/// the host, and as the ordinary Step on the same chain.
#[test]
fn llm_layers_read_in_place_match_the_host() {
    let mut p = placed("rollup/target/deploy/neuron_llm_rollup.so", true);
    assert!(p.layers.len() >= 2 && !p.others.is_empty(), "{:?} {:?}", p.layers, p.others);
    let host = generate_int(&p.blob, &[1], 64, Sampling::GREEDY, &mut Reference).tokens;
    let session = keypair(11);
    p.start(&session, 64);
    let step = p.step_in_place(&session.pubkey(), &p.layers, &p.layers, &p.others);
    let blob = p.blob.clone();
    let run = step_until_done(&mut p.e, &blob, 64, &[1], &session.pubkey(), &step);
    assert_eq!(run.tokens, host);
    assert!(run.tokens.len() > 10, "{:?}", run.tokens);
    // The ordinary Step still works where big models are on, with every part handed over.
    let parts = p.parts.clone();
    let plain = generate_with(&mut p.e, &blob, 64, Sampling::GREEDY, &[1], &parts, &keypair(12));
    assert_eq!(plain.tokens, host);
    // One layer in place and the others handed over works too.
    let session = keypair(13);
    p.start(&session, 64);
    let handed: Vec<usize> = p.others.iter().chain(&p.layers[1..]).copied().collect();
    let step = p.step_in_place(&session.pubkey(), &p.layers[..1], &p.layers[..1], &handed);
    assert_eq!(step_until_done(&mut p.e, &blob, 64, &[1], &session.pubkey(), &step).tokens, host);
}

/// What a StepInPlace refuses, and where there's no such thing.
#[test]
fn llm_in_place_parts_are_checked() {
    let mut p = placed("rollup/target/deploy/neuron_llm_rollup.so", true);
    let session = keypair(11);
    p.start(&session, 64);
    let s = session.pubkey();
    let (layers, others) = (p.layers.clone(), p.others.clone());
    let n_parts = p.parts.len() + 1;
    let refused = |p: &mut Placed, step: Vec<Instruction>, why: &str| {
        let b = one(&step, &[], &mut p.e);
        assert!(failed_with(&b, WRONG_PART), "{why}: {:?}", b.transactions[0].status);
        assert_eq!(p.session_at(&s), (0, 0), "{why}: the session moved");
    };
    // Listed, but not in the transaction.
    let step = p.step_in_place(&s, &layers, &layers[1..], &others);
    refused(&mut p, step, "a listed part that isn't in the transaction");
    // Not a part of this model: the header (part 0) and one past the last.
    for bad in [0, n_parts] {
        let mut step = p.step_in_place(&s, &layers, &layers, &others);
        let at = step[1].data.len() - layers.len();
        step[1].data[at] = bad as u8;
        refused(&mut p, step, "an index that is no part");
    }
    // Listed twice, and listed while also handed over.
    let twice = [&layers[..1], &layers[..]].concat();
    let step = p.step_in_place(&s, &twice, &layers, &others);
    refused(&mut p, step, "a part listed twice");
    let handed: Vec<usize> = others.iter().chain(&layers[..1]).copied().collect();
    let step = p.step_in_place(&s, &layers, &layers[1..], &handed);
    refused(&mut p, step, "a part both listed and handed over");
    // A list cut short.
    let mut step = p.step_in_place(&s, &layers, &layers, &others);
    step[1].data.pop();
    let b = one(&step, &[], &mut p.e);
    assert!(format!("{:?}", b.transactions[0].status).contains("InvalidInstructionData"), "{:?}", b.transactions[0].status);
    // Only a layer's own weights are read in place. The classifier's part listed that way is
    // as good as missing: its weights are read as bytes, and so is a token's embedding, which
    // is in that part too. So the Step is taken and waits at the first layer.
    let classifier = *others.iter().find(|&&i| i > *layers.last().unwrap()).unwrap();
    let listed: Vec<usize> = layers.iter().chain([&classifier]).copied().collect();
    let handed: Vec<usize> = others.iter().copied().filter(|&i| i != classifier).collect();
    let step = p.step_in_place(&s, &listed, &listed, &handed);
    let b = one(&step, &[], &mut p.e);
    assert_ok(&b, 0);
    assert_eq!(p.session_at(&s), (0, 0), "nothing ran without the embedding");
    // A layer that is neither listed nor handed over waits the same way.
    let session = keypair(12);
    p.start(&session, 64);
    let step = p.step_in_place(&session.pubkey(), &layers[..1], &layers[..1], &others);
    let b = one(&step, &[], &mut p.e);
    assert_ok(&b, 0);
    assert_eq!(p.session_at(&session.pubkey()), (0, 1), "one layer ran");

    // A chain without big models has no reading in place: the Step fails and changes nothing,
    // and the ordinary Step is what it always was.
    let mut p = placed("rollup/target/deploy/neuron_llm_rollup.so", false);
    let session = keypair(11);
    p.start(&session, 64);
    let step = p.step_in_place(&session.pubkey(), &p.layers, &p.layers, &p.others);
    let b = one(&step, &[], &mut p.e);
    assert!(b.transactions[0].status.is_err(), "{:?}", b.transactions[0].logs);
    assert_eq!(p.session_at(&session.pubkey()), (0, 0));
    let (blob, parts) = (p.blob.clone(), p.parts.clone());
    let plain = generate_with(&mut p.e, &blob, 64, Sampling::GREEDY, &[1], &parts, &keypair(12));
    assert_eq!(plain.tokens, generate_int(&blob, &[1], 64, Sampling::GREEDY, &mut Reference).tokens);

    // The plain-bytecode build (Solana) has no StepInPlace at all, wherever it runs.
    let mut p = placed("rollup/target/deploy/neuron_llm.so", true);
    let session = keypair(11);
    p.start(&session, 64);
    let step = p.step_in_place(&session.pubkey(), &p.layers, &p.layers, &p.others);
    let b = one(&step, &[], &mut p.e);
    assert!(format!("{:?}", b.transactions[0].status).contains("InvalidInstructionData"), "{:?}", b.transactions[0].status);
}

/// SmolLM2-360M-Instruct with a context of `context` positions, placed on a fresh chain.
/// Needs llm/weights/smollm2-360m-instruct (config.json, model.safetensors, tokenizer.json).
struct Big {
    e: Env,
    blob: Vec<u8>,
    lens: Vec<usize>,
    /// Where each part starts in the blob.
    starts: Vec<usize>,
    parts: Vec<Pubkey>,
    tok: Bpe,
    model_lay: neuron_llm_core::layout::Layout,
    cfg: neuron_llm_core::layout::Config,
}

fn smollm2_360m(context: usize) -> Big {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../llm/weights/smollm2-360m-instruct");
    let m = hf::load(&dir, context).expect("smollm2-360m-instruct in llm/weights");
    let tok = Bpe::parse(&std::fs::read(dir.join("tokenizer.json")).unwrap(), m.ck.bos).unwrap();
    let blob = convert(&m.ck, &tok);
    let lens = part_lens_by_region(&blob, MAX_ACCOUNT - PART_HEADER).unwrap();
    let model = Model::parse(&blob).unwrap();
    let (cfg, model_lay) = (model.cfg, model.lay);
    println!("\n[smollm2-360m-instruct] {} bytes in {} accounts; classifier in {} blocks of {} columns; context {}", blob.len(), lens.len(), model_lay.n_emb, model_lay.emb_cols, cfg.seq_len);
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 100_000 * SOL);
    let program = Pubkey::new_from_array([77; 32]);
    rollup.deploy_program(program, &read_program("rollup/target/deploy/neuron_llm_rollup.so"));
    let mut e = Env { rollup, payer, program, model: keypair(10) };
    let parts = place_model(&mut e, &blob, &lens);
    let mut starts = vec![0usize];
    for l in &lens[..lens.len() - 1] {
        starts.push(starts.last().unwrap() + l);
    }
    Big { e, blob, lens, starts, parts, tok, model_lay, cfg }
}

/// A session's cache parts on the chain: their addresses, and how many layers each holds.
struct KvParts {
    keys: Vec<Pubkey>,
    part_layers: usize,
    len: usize,
}

#[derive(Default)]
struct BigRun {
    txs: usize,
    cu: u64,
    loaded: usize,
    positions: usize,
}

impl Big {
    fn part_of(&self, at: usize) -> usize {
        self.starts.iter().rposition(|&st| st <= at).unwrap()
    }

    /// Steps `session` until its turn is over. Each transaction brings only the model parts
    /// and cache parts its next units read, at most 60 MB of accounts (a transaction may load
    /// 64 MiB).
    fn step_until_done(&mut self, session: &Pubkey, kv: Option<&KvParts>, run: &mut BigRun) {
        let (cfg, lay) = (self.cfg, self.model_lay);
        let budget = 60 << 20;
        let start_pos = {
            let acct = self.e.rollup.get_account(session).unwrap();
            u32::from_le_bytes(acct.data()[SESSION_PREFIX + 8..SESSION_PREFIX + 12].try_into().unwrap()) as usize
        };
        loop {
            let acct = self.e.rollup.get_account(session).unwrap();
            let head_len = acct.data().len();
            let body = &acct.data()[SESSION_PREFIX..];
            let rd = |o: usize| u32::from_le_bytes(body[o..o + 4].try_into().unwrap()) as usize;
            let (mut pos, mut layer, n_prompt, done, max_seq) = (rd(8), rd(12), rd(20), rd(24), rd(4));
            if done != 0 {
                run.positions += pos - start_pos;
                return;
            }
            let lay_s = SessionLayout::new(&cfg, max_seq).unwrap();
            let token_at = |p: usize| u16::from_le_bytes([body[lay_s.tokens + 2 * p], body[lay_s.tokens + 2 * p + 1]]) as u32;
            // Plan this transaction's units and bring their parts.
            let (mut want, mut want_kv): (Vec<usize>, Vec<usize>) = (vec![], vec![]);
            let size = |w: &[usize], k: &[usize]| head_len + w.iter().map(|&i| self.lens[i]).sum::<usize>() + k.len() * kv.map_or(0, |k| k.len);
            for _ in 0..8 {
                let (mut next, mut next_kv) = (want.clone(), want_kv.clone());
                for (at, _) in lay.unit_regions(&cfg, layer, pos + 1 >= n_prompt, token_at(pos)) {
                    let i = self.part_of(at);
                    if i != 0 && !next.contains(&i) {
                        next.push(i);
                    }
                }
                if let (Some(k), true) = (kv, layer < cfg.n_layers) {
                    if !next_kv.contains(&(layer / k.part_layers)) {
                        next_kv.push(layer / k.part_layers);
                    }
                }
                if size(&next, &next_kv) > budget {
                    break;
                }
                (want, want_kv) = (next, next_kv);
                if layer < cfg.n_layers {
                    layer += 1;
                } else if pos + 1 < n_prompt {
                    pos += 1;
                    layer = 0;
                } else {
                    break; // the next position's token isn't known until this one is picked
                }
            }
            let mut accts = vec![AccountMeta::new(*session, false), AccountMeta::new_readonly(self.e.model.pubkey(), false)];
            accts.extend(want.iter().map(|&i| AccountMeta::new_readonly(self.parts[i - 1], false)));
            if let Some(k) = kv {
                accts.extend(want_kv.iter().map(|&j| AccountMeta::new(k.keys[j], false)));
            }
            let ixs = [
                ComputeBudgetInstruction::set_compute_unit_limit(TX_CU_LIMIT),
                ComputeBudgetInstruction::request_heap_frame(256 * 1024),
                ix(self.e.program, 4, &[&u16::MAX.to_le_bytes()[..], &0u32.to_le_bytes(), &(run.txs as u32).to_le_bytes()].concat(), accts),
            ];
            let b = one(&ixs, &[], &mut self.e);
            assert_ok(&b, 0);
            run.txs += 1;
            run.cu += b.transactions[0].compute_units;
            run.loaded += size(&want, &want_kv);
            if run.txs % 500 == 0 {
                eprintln!("  … {} Step transactions, at position {}", run.txs, rd(8));
            }
            assert!(run.txs < 40_000, "runaway");
        }
    }

    /// The tokens a session holds after `from`.
    fn tokens(&self, session: &Pubkey, from: usize) -> Vec<u32> {
        let acct = self.e.rollup.get_account(session).unwrap();
        let body = &acct.data()[SESSION_PREFIX..];
        let rd = |o: usize| u32::from_le_bytes(body[o..o + 4].try_into().unwrap()) as usize;
        let lay_s = SessionLayout::new(&self.cfg, rd(4)).unwrap();
        (from..rd(16)).map(|i| u16::from_le_bytes([body[lay_s.tokens + 2 * i], body[lay_s.tokens + 2 * i + 1]]) as u32).collect()
    }

    fn text(&self, tokens: &[u32]) -> String {
        tokens.iter().map(|&t| String::from_utf8_lossy(&self.tok.decoded_piece(t)).into_owned()).collect()
    }
}

/// SmolLM2-360M-Instruct (362M parameters, 365 MB in 40 accounts) answers a character prompt
/// on the rollup, and every token matches the host. Each Step brings the parts its next units
/// need and no more.
#[test]
#[ignore]
fn llm_smollm2_360m_on_the_rollup() {
    let mut big = smollm2_360m(512);
    let cfg = big.cfg;
    // The largest session that fits one account.
    let max_seq = (1..=cfg.seq_len).rev().find(|&ms| SESSION_PREFIX + SessionLayout::new(&cfg, ms).unwrap().len <= MAX_ACCOUNT).unwrap();
    let session_len = SESSION_PREFIX + SessionLayout::new(&cfg, max_seq).unwrap().len;
    let chat = "system\nYou are Lily, a curious girl who loves the stars. You are playing with your friends Ben, a brave boy who likes to build things, and Max, a funny dog. Answer with one short line of what Lily says next, nothing else.<|im_end|>\n<|im_start|>user\nOne snowy morning, Ben said, \"Let's build a snowman as tall as a tree!\" What does Lily say?<|im_end|>\n<|im_start|>assistant\n";
    let prompt: Vec<u16> = big.tok.encode(chat, true).into_iter().map(|t| t as u16).collect();
    let sampling = Sampling { temp_q16: 45875, min_p_q16: 6554, seed: 3 };
    println!("  session: {max_seq} positions, {session_len} bytes; prompt {} tokens", prompt.len());

    let session = keypair(11);
    let e = &mut big.e;
    let start = [
        create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(session_len), session_len as u64, &e.program),
        ix(e.program, 3, &start_body(max_seq as u16, sampling, &prompt), vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)]),
    ];
    assert_ok(&one(&start, &[&session], e), 0);
    let mut run = BigRun::default();
    big.step_until_done(&session.pubkey(), None, &mut run);
    let got = big.tokens(&session.pubkey(), prompt.len());
    let want = generate_int(&big.blob, &prompt, max_seq, sampling, &mut Reference);
    println!("  Lily: {}", big.text(&got).trim());
    let positions = prompt.len() + got.len();
    println!("  {} tokens after a {}-token prompt in {} Step transactions: {:.0} CU and {:.1} transactions per position, {:.0} MB loaded per transaction", got.len(), prompt.len(), run.txs, run.cu as f64 / positions as f64, run.txs as f64 / positions as f64, run.loaded as f64 / run.txs as f64 / 1e6);
    assert_eq!(got, want.tokens);
}

/// A story session with a long context: SmolLM2-360M-Instruct with 2,048 positions, its
/// key/value cache in 8 parts of 4 layers (5.7 MB each), a first prompt longer than one
/// account could hold (467 positions), then two more turns appended to the same session, each
/// computing only its new tokens. Every token matches the host doing the same.
#[test]
#[ignore]
fn llm_smollm2_long_story_session() {
    use neuron_llm_core::{
        forward::{step, Scratch, Step},
        layout::{Session, SessionShape},
    };
    let mut big = smollm2_360m(2048);
    let cfg = big.cfg;
    let (max_seq, part_layers, max_new) = (2048usize, 4usize, 40usize);
    let lay = SessionLayout::new(&cfg, max_seq).unwrap();
    let n_kv = lay.n_kv_parts(&cfg, part_layers);
    let kv_len = KV_PART_HEADER + lay.kv_part(&cfg, part_layers, 0).1;
    let head_len = SESSION_PREFIX + lay.head_len(part_layers);
    println!("  session: {max_seq} positions; head {head_len} bytes, cache in {n_kv} parts of {kv_len} bytes");

    // The opening turn: a few short stories (about 600 tokens), then a question for Lily.
    let stories = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../llm/weights/TinyStories-valid.txt")).expect("llm/weights/TinyStories-valid.txt");
    let stories: String = stories.split("<|endoftext|>").skip(1).take(4).map(str::trim).collect::<Vec<_>>().join("\n\n");
    let turn1 = format!("system\nYou are Lily, a curious girl who loves the stars. Answer in one short line, as Lily.<|im_end|>\n<|im_start|>user\nHere are the stories you read today:\n\n{stories}\n\nWhich one did you like best, and why?<|im_end|>\n<|im_start|>assistant\n");
    let turns = [
        "<|im_end|>\n<|im_start|>user\nBen says he liked the one about Roxy and the icy hill best. What do you say to Ben?<|im_end|>\n<|im_start|>assistant\n",
        "<|im_end|>\n<|im_start|>user\nMax the dog barks at the window. It is getting dark outside. What do you say?<|im_end|>\n<|im_start|>assistant\n",
    ];
    let prompt: Vec<u16> = big.tok.encode(&turn1, true).into_iter().map(|t| t as u16).collect();
    assert!(prompt.len() > 467, "the first prompt alone is longer than a one-account session: {}", prompt.len());
    let sampling = Sampling { temp_q16: 45875, min_p_q16: 6554, seed: 3 };
    let repeat = (75366u32, 64u16); // a repetition penalty of 1.15 over the last 64 positions

    // The session's head, and its cache parts at their seeded addresses.
    let session = keypair(11);
    let e = &mut big.e;
    let kv = KvParts {
        keys: (0..n_kv).map(|j| Pubkey::create_with_seed(&session.pubkey(), &format!("kv{j}"), &e.program).unwrap()).collect(),
        part_layers,
        len: kv_len,
    };
    let create = [create_account(&e.payer.pubkey(), &session.pubkey(), Rent::default().minimum_balance(head_len), head_len as u64, &e.program)];
    assert_ok(&one(&create, &[&session], e), 0);
    for (j, k) in kv.keys.iter().enumerate() {
        let ixs = [solana_system_interface::instruction::create_account_with_seed(&e.payer.pubkey(), k, &session.pubkey(), &format!("kv{j}"), Rent::default().minimum_balance(kv_len), kv_len as u64, &e.program)];
        assert_ok(&one(&ixs, &[&session], e), 0);
    }
    let mut body = [max_seq as u16, part_layers as u16, max_new as u16].iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>();
    body.extend_from_slice(&sampling.temp_q16.to_le_bytes());
    body.extend_from_slice(&sampling.min_p_q16.to_le_bytes());
    body.extend_from_slice(&sampling.seed.to_le_bytes());
    body.extend_from_slice(&repeat.0.to_le_bytes());
    body.extend_from_slice(&repeat.1.to_le_bytes());
    body.extend(prompt.iter().flat_map(|t| t.to_le_bytes()));
    let mut accts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)];
    accts.extend(kv.keys.iter().map(|k| AccountMeta::new(*k, false)));
    assert_ok(&one(&[ix(e.program, 9, &body, accts)], &[], e), 0);

    // The host does the same in one buffer: start, run, append, run, ...
    let blob = big.blob.clone();
    let model = Model::parse(&blob).unwrap();
    let mut host = vec![0u8; lay.len];
    let mut hs = Session::init_with(cfg, &mut host, SessionShape { max_seq, part_layers: 0, max_new, repeat_q16: repeat.0, repeat_window: repeat.1 as usize }, &prompt, sampling, &big.e.model.pubkey().to_bytes()).unwrap();
    let (ni, nb) = Scratch::sizes(&cfg, max_seq);
    let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
    let mut scratch = Scratch::new(&cfg, max_seq, &mut i32s, &mut i8s);
    let mut host_turn = |hs: &mut Session| -> Vec<u32> {
        let mut out = vec![];
        loop {
            match step(&model, hs, &mut scratch, &mut Reference) {
                Step::Done => return out,
                Step::Token(t) => out.push(t),
                _ => {}
            }
        }
    };

    let mut run = BigRun::default();
    let t0 = std::time::Instant::now();
    let mut from = prompt.len();
    for i in 0..=turns.len() {
        if i > 0 {
            let add: Vec<u16> = big.tok.encode(turns[i - 1], false).into_iter().map(|t| t as u16).collect();
            let mut body = (max_new as u16).to_le_bytes().to_vec();
            body.extend(add.iter().flat_map(|t| t.to_le_bytes()));
            let e = &mut big.e;
            let accts = vec![AccountMeta::new(session.pubkey(), false), AccountMeta::new_readonly(e.model.pubkey(), false), AccountMeta::new_readonly(e.payer.pubkey(), true)];
            assert_ok(&one(&[ix(e.program, 8, &body, accts)], &[], e), 0);
            hs.append(&add, max_new).unwrap();
            println!("  user: {}", turns[i - 1].split("user\n").nth(1).unwrap().split("<|im_end|>").next().unwrap());
            from += add.len();
        }
        let before = run.txs;
        big.step_until_done(&session.pubkey(), Some(&kv), &mut run);
        let got = big.tokens(&session.pubkey(), from);
        let want = host_turn(&mut hs);
        println!("  Lily: {}   [{} transactions]", big.text(&got).trim(), run.txs - before);
        assert_eq!(got, want, "turn {i}");
        from += got.len();
    }
    let secs = t0.elapsed().as_secs_f64();
    println!(
        "  {} positions in {} Step transactions ({:.1} per position, {:.0} MB loaded each), {:.0} CU per position; {:.0} s on this machine, host reference included",
        run.positions, run.txs, run.txs as f64 / run.positions as f64, run.loaded as f64 / run.txs as f64 / 1e6, run.cu as f64 / run.positions as f64, secs
    );
}

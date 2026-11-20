//! `sol_infer_matmul_i8` from a real SBF program, and what the same matmul costs in
//! plain bytecode (i.e. on stock Solana today). Run with `--nocapture` to see the numbers.

mod common;

use {
    common::*,
    neuron_sequencer::{infer, Block, Rollup},
    solana_account::ReadableAccount,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_signer::Signer,
    solana_system_interface::instruction::create_account,
};

const SYSCALL: u8 = 0;
const BYTECODE: u8 = 1;

struct Env {
    rollup: Rollup,
    payer: Keypair,
    program: Pubkey,
}

fn env() -> Env {
    let mut rollup = Rollup::new(GENESIS);
    let payer = keypair(9);
    let program = Pubkey::new_from_array([42; 32]);
    rollup.airdrop(&payer.pubkey(), 100 * SOL);
    rollup.deploy_program(program, &read_program("rollup/target/deploy/infer_demo.so"));
    Env { rollup, payer, program }
}

/// One transaction: create an output account, then run the matmul into it.
fn matmul(e: &mut Env, mode: u8, (m, k, n): (usize, usize, usize), a: &[i8], b: &[i8]) -> (Block, Vec<i32>) {
    let out = Keypair::new();
    let space = m * n * 4;
    let mut data = vec![mode];
    for d in [m, k, n] {
        data.extend_from_slice(&(d as u32).to_le_bytes());
    }
    data.extend(a.iter().map(|&x| x as u8));
    data.extend(b.iter().map(|&x| x as u8));

    let ixs = [
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        create_account(&e.payer.pubkey(), &out.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        Instruction::new_with_bytes(e.program, &data, vec![AccountMeta::new(out.pubkey(), false)]),
    ];
    let t = tx(&e.rollup, &e.payer, &ixs, &[&out]);
    let block = e.rollup.produce_block(vec![t]);
    let result = e
        .rollup
        .get_account(&out.pubkey())
        .map(|acc| acc.data().chunks(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
        .unwrap_or_default();
    (block, result)
}

#[test]
fn syscall_result_matches_the_reference() {
    let mut e = env();
    let (m, k, n) = (8, 16, 4);
    let (a, b) = (int8s(1, m * k), int8s(2, k * n));

    let (block, out) = matmul(&mut e, SYSCALL, (m, k, n), &a, &b);
    assert_ok(&block, 0);
    assert_eq!(out, infer::matmul_i8(&a, &b, m, k, n));
    assert!(block.transactions[0].logs.iter().any(|l| l.contains("via sol_infer")));
}

#[test]
fn syscall_vs_bytecode_cost() {
    let mut e = env();
    let dims @ (m, k, n) = (16, 32, 16);
    let macs = (m * k * n) as u64;
    let (a, b) = (int8s(3, m * k), int8s(4, k * n));

    let (bc_block, bc_out) = matmul(&mut e, BYTECODE, dims, &a, &b);
    let (sc_block, sc_out) = matmul(&mut e, SYSCALL, dims, &a, &b);
    assert_ok(&bc_block, 0);
    assert_ok(&sc_block, 0);
    assert_eq!(bc_out, sc_out, "bytecode and syscall must produce identical bytes");
    assert_eq!(sc_out, infer::matmul_i8(&a, &b, m, k, n));

    let bc = bc_block.transactions[0].compute_units;
    let sc = sc_block.transactions[0].compute_units;
    eprintln!(
        "\n{m}x{k}x{n} int8 matmul ({macs} multiply-adds), whole transaction incl. account creation:\n  \
         plain SBF bytecode: {bc:>9} CU  (~{:.2} CU per multiply-add)\n  \
         sol_infer syscall:  {sc:>9} CU  ({:.0}x cheaper)\n",
        bc as f64 / macs as f64,
        bc as f64 / sc as f64
    );
    assert!(sc * 5 < bc, "syscall ({sc} CU) should be far cheaper than bytecode ({bc} CU)");
}

#[test]
fn a_matmul_too_big_for_solana_fits_in_one_syscall() {
    let mut e = env();
    let dims @ (m, k, n) = (64, 256, 64); // ~1M multiply-adds, a 64KB-sized transaction
    let (a, b) = (int8s(5, m * k), int8s(6, k * n));

    let (sc_block, sc_out) = matmul(&mut e, SYSCALL, dims, &a, &b);
    assert_ok(&sc_block, 0);
    assert_eq!(sc_out, infer::matmul_i8(&a, &b, m, k, n));
    let sc = sc_block.transactions[0].compute_units;

    // The same work in bytecode blows through Solana's 1.4M CU transaction limit.
    let (bc_block, _) = matmul(&mut e, BYTECODE, dims, &a, &b);
    assert!(bc_block.transactions[0].status.is_err(), "bytecode should exceed the compute limit");
    eprintln!(
        "\n{m}x{k}x{n} ({} multiply-adds): sol_infer {sc} CU; bytecode exceeds the 1.4M CU limit\n",
        m * k * n
    );
}

#[test]
fn invalid_dimensions_fail_the_transaction() {
    let mut e = env();
    let (block, _) = matmul(&mut e, SYSCALL, (0, 4, 4), &[], &int8s(7, 16));
    assert!(block.transactions[0].status.is_err());
    assert!(block.transactions[0].fee > 0, "a failed transaction still pays its fee");
}

#[test]
fn inference_is_deterministic_across_sequencers() {
    let run = || {
        let mut e = env();
        let dims @ (m, k, n) = (12, 24, 12);
        let (block, _) = matmul_fixed(&mut e, dims, &int8s(8, m * k), &int8s(9, k * n));
        (block.blockhash, block.state_root)
    };
    assert_eq!(run(), run());
}

/// Like `matmul`, but with a deterministic output account so two runs are byte-identical.
fn matmul_fixed(e: &mut Env, (m, k, n): (usize, usize, usize), a: &[i8], b: &[i8]) -> (Block, ()) {
    let out = keypair(77);
    let space = m * n * 4;
    let mut data = vec![SYSCALL];
    for d in [m, k, n] {
        data.extend_from_slice(&(d as u32).to_le_bytes());
    }
    data.extend(a.iter().map(|&x| x as u8));
    data.extend(b.iter().map(|&x| x as u8));
    let ixs = [
        create_account(&e.payer.pubkey(), &out.pubkey(), Rent::default().minimum_balance(space), space as u64, &e.program),
        Instruction::new_with_bytes(e.program, &data, vec![AccountMeta::new(out.pubkey(), false)]),
    ];
    let t = tx(&e.rollup, &e.payer, &ixs, &[&out]);
    let block = e.rollup.produce_block(vec![t]);
    assert_ok(&block, 0);
    (block, ())
}

//! A chain with room for big models (`RollupConfig::big_models`): what one transaction may
//! compute and load there. A chain without it is what it always was, whatever a transaction
//! asks for. Reading a layer in place is tested with the model program, in `llm.rs`.

mod common;

use {
    common::*,
    neuron_sequencer::{Rollup, RollupConfig, BIG_MODELS_MAX_COMPUTE_UNITS, BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES},
    solana_account::AccountSharedData,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
};

const MIB: usize = 1024 * 1024;
/// Solana's limits, which a chain without big models keeps.
const SOLANA_MAX_COMPUTE_UNITS: u64 = 1_400_000;
const SOLANA_MAX_LOADED_BYTES: usize = 64 * MIB;

fn chain(big_models: bool) -> (Rollup, Keypair) {
    let mut rollup = Rollup::with_config(GENESIS, RollupConfig { big_models, ..RollupConfig::default() });
    let payer = keypair(9);
    rollup.airdrop(&payer.pubkey(), 100 * SOL);
    (rollup, payer)
}

#[test]
fn the_limits_are_what_the_docs_say() {
    assert_eq!(BIG_MODELS_MAX_COMPUTE_UNITS, 3_000_000);
    assert_eq!(BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES as usize, 256 * MIB);
    assert!(!RollupConfig::default().big_models, "off unless a chain's genesis says so");
}

/// What a transaction is counted as asking for: more than Solana's 1.4M only with big models,
/// and never more than the chain's own limit.
#[test]
fn a_transaction_may_ask_for_more_compute_only_with_big_models() {
    for (big_models, asked, counted) in [
        (false, 1_000_000, 1_000_000),
        (false, 3_000_000, SOLANA_MAX_COMPUTE_UNITS),
        (false, u32::MAX, SOLANA_MAX_COMPUTE_UNITS),
        (true, 1_000_000, 1_000_000),
        (true, 1_400_001, 1_400_001),
        (true, 3_000_000, 3_000_000),
        (true, 3_000_001, 3_000_000),
        (true, u32::MAX, 3_000_000),
    ] {
        let (rollup, payer) = chain(big_models);
        let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(asked), transfer(&payer.pubkey(), &keypair(1).pubkey(), SOL)];
        let checked = rollup.check_transaction(&tx(&rollup, &payer, &ixs, &[]), true).unwrap();
        assert_eq!(checked.compute_unit_limit, counted, "big models {big_models}, asked for {asked}");
    }
    // A transaction that doesn't say is counted the same on both.
    let counted = |big_models| {
        let (rollup, payer) = chain(big_models);
        rollup.check_transaction(&tx(&rollup, &payer, &[transfer(&payer.pubkey(), &keypair(1).pubkey(), SOL)], &[]), true).unwrap().compute_unit_limit
    };
    assert_eq!(counted(true), counted(false));
}

/// A transaction that needs about 2.2M compute units (a matmul in plain bytecode) runs with
/// big models and runs out without, asking for 3M both times.
#[test]
fn work_over_solanas_limit_runs_only_with_big_models() {
    let (m, k, n) = (32usize, 96usize, 32usize);
    let (a, b) = (int8s(5, m * k), int8s(6, k * n));
    let run = |big_models: bool| {
        let (mut rollup, payer) = chain(big_models);
        let program = Pubkey::new_from_array([42; 32]);
        rollup.deploy_program(program, &read_program("rollup/target/deploy/infer_demo.so"));
        let out = keypair(7);
        let space = m * n * 4;
        // Mode 1: the matmul in bytecode (`infer_demo`).
        let mut data = vec![1u8];
        for d in [m, k, n] {
            data.extend_from_slice(&(d as u32).to_le_bytes());
        }
        data.extend(a.iter().map(|&x| x as u8));
        data.extend(b.iter().map(|&x| x as u8));
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(3_000_000),
            create_account(&payer.pubkey(), &out.pubkey(), Rent::default().minimum_balance(space), space as u64, &program),
            Instruction::new_with_bytes(program, &data, vec![AccountMeta::new(out.pubkey(), false)]),
        ];
        let t = tx(&rollup, &payer, &ixs, &[&out]);
        let block = rollup.produce_block(vec![t]);
        (block.transactions[0].status.clone(), block.transactions[0].compute_units)
    };
    let (status, used) = run(true);
    assert!(status.is_ok(), "{status:?}");
    assert!(used > SOLANA_MAX_COMPUTE_UNITS && used < BIG_MODELS_MAX_COMPUTE_UNITS as u64, "{used}");
    let (status, used) = run(false);
    assert!(status.is_err(), "it ran in {used} units");
    assert_eq!(used, SOLANA_MAX_COMPUTE_UNITS, "it had Solana's limit and used it up");
}

/// One transfer that also names `n` accounts of 10 MiB each (on its compute-budget
/// instruction, the way a Step names a layer it reads in place), optionally saying how much
/// it loads. Returns whether it ran.
fn loads(big_models: bool, n: usize, says: Option<u32>) -> Result<(), String> {
    let (mut rollup, payer) = chain(big_models);
    let owner = Pubkey::new_from_array([42; 32]);
    let mut limit = ComputeBudgetInstruction::set_compute_unit_limit(200_000);
    for i in 0..n {
        let key = Pubkey::new_from_array([100 + i as u8; 32]);
        rollup.set_account(key, AccountSharedData::new(Rent::default().minimum_balance(10 * MIB), 10 * MIB, &owner));
        limit.accounts.push(AccountMeta::new_readonly(key, false));
    }
    let mut ixs = vec![limit];
    ixs.extend(says.map(ComputeBudgetInstruction::set_loaded_accounts_data_size_limit));
    ixs.push(transfer(&payer.pubkey(), &keypair(1).pubkey(), SOL));
    let t = tx(&rollup, &payer, &ixs, &[]);
    let block = rollup.produce_block(vec![t]);
    let paid = rollup.get_account(&keypair(1).pubkey()).is_some();
    match block.transactions.first().map(|t| t.status.clone()) {
        Some(Ok(())) if paid => Ok(()),
        other => {
            assert!(!paid, "the transfer went through: {other:?}");
            Err(format!("{other:?}"))
        }
    }
}

/// How much account data one transaction may load: Solana's 64 MiB without big models, 256 MiB
/// with, and less if the transaction says so itself.
#[test]
fn a_transaction_may_load_more_only_with_big_models() {
    let (under, over) = (SOLANA_MAX_LOADED_BYTES / (10 * MIB), SOLANA_MAX_LOADED_BYTES / (10 * MIB) + 1);
    assert_eq!(loads(false, under, None), Ok(()));
    let refused = loads(false, over, None).unwrap_err();
    assert!(refused.contains("MaxLoadedAccountsDataSizeExceeded"), "{refused}");
    // Asking for more doesn't get it there.
    let refused = loads(false, over, Some(BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES)).unwrap_err();
    assert!(refused.contains("MaxLoadedAccountsDataSizeExceeded"), "{refused}");

    // With big models: without asking, and up to the chain's limit.
    assert_eq!(loads(true, over, None), Ok(()));
    let most = BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES as usize / (10 * MIB);
    assert_eq!(loads(true, most, None), Ok(()));
    let refused = loads(true, most + 1, None).unwrap_err();
    assert!(refused.contains("MaxLoadedAccountsDataSizeExceeded"), "{refused}");
    let refused = loads(true, most + 1, Some(u32::MAX)).unwrap_err();
    assert!(refused.contains("MaxLoadedAccountsDataSizeExceeded"), "{refused}");
    // A transaction that sets itself a lower limit is held to it.
    let refused = loads(true, 2, Some(15 * MIB as u32)).unwrap_err();
    assert!(refused.contains("MaxLoadedAccountsDataSizeExceeded"), "{refused}");
    assert_eq!(loads(true, 2, Some(25 * MIB as u32)), Ok(()));
}

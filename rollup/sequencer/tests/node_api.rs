//! The API the node builds on: simulation, per-transaction balances, inner
//! instructions, fees and account scans.

mod common;

use {
    common::*,
    neuron_sequencer::{Rollup, LAMPORTS_PER_SIGNATURE},
    solana_account::ReadableAccount,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_hash::Hash,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_sdk_ids::system_program,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
};

const TOKEN: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

#[test]
fn simulation_matches_execution_and_commits_nothing() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (keypair(1), Pubkey::new_unique());
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let root = r.state_root();

    let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob, SOL)], &[]);
    let sim = r.simulate(&t, true);
    assert_eq!(sim.outcome.status, Ok(()));
    assert!(sim.outcome.processed);
    assert_eq!(sim.outcome.fee, LAMPORTS_PER_SIGNATURE);
    assert_eq!(sim.post_accounts[1], (bob, sim.post_accounts[1].1.clone()));
    assert_eq!(sim.post_accounts[1].1.as_ref().unwrap().lamports(), SOL);
    assert_eq!(r.state_root(), root, "simulation must not commit");
    assert_eq!(r.balance(&bob), 0);

    let block = r.produce_block(vec![t.clone()]);
    let executed = &block.transactions[0];
    assert_eq!((executed.status.clone(), executed.compute_units, executed.logs.clone()), (sim.outcome.status, sim.outcome.compute_units, sim.outcome.logs));

    // Same checks as a block: now a duplicate, and a stale blockhash is rejected.
    assert_eq!(r.simulate(&t, true).outcome.status, Err(TransactionError::AlreadyProcessed));
    let stale = sign(Hash::new_unique(), &alice, &[transfer(&alice.pubkey(), &bob, 1)], &[]);
    let sim = r.simulate(&stale, false);
    assert_eq!(sim.outcome.status, Err(TransactionError::BlockhashNotFound));
    assert!(!sim.outcome.processed);

    // Without signature verification an unsigned transaction simulates; with it, it fails.
    let unsigned = Transaction::new_unsigned(Message::new_with_blockhash(
        &[transfer(&alice.pubkey(), &bob, 1)],
        Some(&alice.pubkey()),
        &r.latest_blockhash(),
    ));
    assert_eq!(r.simulate(&unsigned, false).outcome.status, Ok(()));
    assert_eq!(r.simulate(&unsigned, true).outcome.status, Err(TransactionError::SignatureFailure));
}

#[test]
fn balances_are_recorded_per_transaction_within_a_block() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (keypair(1), Pubkey::new_unique());
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let t1 = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob, SOL)], &[]);
    let t2 = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob, 2 * SOL)], &[]);
    let t3 = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob, 100 * SOL)], &[]); // fails: fee only
    let block = r.produce_block(vec![t1, t2, t3]);

    let fee = LAMPORTS_PER_SIGNATURE;
    let [a, b, c] = &block.transactions[..] else { panic!() };
    assert_eq!(a.pre_balances, vec![10 * SOL, 0, 1]);
    assert_eq!(a.post_balances, vec![9 * SOL - fee, SOL, 1]);
    assert_eq!(b.pre_balances, a.post_balances, "the second transfer sees the first");
    assert_eq!(b.post_balances, vec![7 * SOL - 2 * fee, 3 * SOL, 1]);
    assert!(c.status.is_err() && c.processed);
    assert_eq!(c.post_balances, vec![7 * SOL - 3 * fee, 3 * SOL, 1]);
    assert!(a.inner_instructions.iter().all(Vec::is_empty), "a plain transfer makes no CPI");
}

#[test]
fn fees_inner_instructions_and_account_scans() {
    let mut r = Rollup::new(GENESIS);
    r.deploy_program(TOKEN, &read_program("rollup/fixtures/spl_token.so"));
    r.deploy_program(ATA, &read_program("rollup/fixtures/spl_associated_token_account.so"));
    let (alice, mint) = (Keypair::new(), Keypair::new());
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);

    let ixs = [ComputeBudgetInstruction::set_compute_unit_price(2_000_000), ComputeBudgetInstruction::set_compute_unit_limit(50_000)];
    let message = Message::new_with_blockhash(&ixs, Some(&alice.pubkey()), &r.latest_blockhash());
    assert_eq!(r.fee_for_message(&message), Ok(LAMPORTS_PER_SIGNATURE + 100_000));

    let ata = Pubkey::find_program_address(&[alice.pubkey().as_ref(), TOKEN.as_ref(), mint.pubkey().as_ref()], &ATA).0;
    let mut init = vec![20u8, 6];
    init.extend_from_slice(alice.pubkey().as_ref());
    init.push(0);
    let t = tx(
        &r,
        &alice,
        &[
            create_account(&alice.pubkey(), &mint.pubkey(), Rent::default().minimum_balance(82), 82, &TOKEN),
            Instruction::new_with_bytes(TOKEN, &init, vec![AccountMeta::new(mint.pubkey(), false)]),
            Instruction::new_with_bytes(
                ATA,
                &[1],
                vec![
                    AccountMeta::new(alice.pubkey(), true),
                    AccountMeta::new(ata, false),
                    AccountMeta::new_readonly(alice.pubkey(), false),
                    AccountMeta::new_readonly(mint.pubkey(), false),
                    AccountMeta::new_readonly(system_program::id(), false),
                    AccountMeta::new_readonly(TOKEN, false),
                ],
            ),
        ],
        &[&mint],
    );
    let block = r.produce_block(vec![t]);
    assert_ok(&block, 0);
    let inner = &block.transactions[0].inner_instructions;
    assert_eq!(inner.len(), 3, "one list per top-level instruction");
    assert!(inner[0].is_empty() && inner[1].is_empty());
    assert!(inner[2].len() >= 3, "ATA create CPIs into Token and System: {:?}", inner[2]);
    assert!(inner[2].iter().all(|i| i.stack_height == 2));

    let mut owned = Vec::new();
    r.scan_accounts(|k, a| {
        if a.owner() == &TOKEN {
            owned.push(*k)
        }
    });
    owned.sort();
    let mut expected = vec![mint.pubkey(), ata];
    expected.sort();
    assert_eq!(owned, expected);
    assert!(r.is_blockhash_valid(&r.latest_blockhash()));
    assert!(!r.is_blockhash_valid(&Hash::new_unique()));
}

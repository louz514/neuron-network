//! Regression tests for the security review. Each one reproduced its finding
//! against the code before the fix (C1-C3 are the critical ones).

mod common;

use {
    common::*,
    neuron_sequencer::{Block, Rollup, LAMPORTS_PER_SIGNATURE},
    solana_account::{AccountSharedData, ReadableAccount},
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_loader_v3_interface::{instruction as lv3, state::UpgradeableLoaderState},
    solana_message::{compiled_instruction::CompiledInstruction, Message, MessageHeader},
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_sdk_ids::{compute_budget, system_program, sysvar},
    solana_signer::Signer,
    solana_system_interface::instruction::transfer,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
};

fn total_lamports(r: &Rollup) -> u128 {
    let mut total = 0u128;
    r.scan_accounts(|_, a| total += a.lamports() as u128);
    total
}

fn infer_demo() -> Vec<u8> {
    read_program("rollup/target/deploy/infer_demo.so")
}

fn spl_token() -> Vec<u8> {
    read_program("rollup/fixtures/spl_token.so")
}

/// A hand-built message: `keys[0]` signs and pays, the last `readonly` keys are read-only.
fn raw_tx(r: &Rollup, signer: &Keypair, keys: Vec<Pubkey>, readonly: u8, ixs: Vec<CompiledInstruction>) -> Transaction {
    let message = Message {
        header: MessageHeader { num_required_signatures: 1, num_readonly_signed_accounts: 0, num_readonly_unsigned_accounts: readonly },
        account_keys: keys,
        recent_blockhash: r.latest_blockhash(),
        instructions: ixs,
    };
    let mut tx = Transaction::new_unsigned(message);
    tx.sign(&[signer], r.latest_blockhash());
    tx
}

#[track_caller]
fn assert_rejected(block: &Block, i: usize, error: TransactionError) {
    let t = &block.transactions[i];
    assert_eq!(t.status, Err(error), "tx {i}: logs {:?}", t.logs);
    assert!(!t.processed, "tx {i} must be rejected before execution");
    assert_eq!(t.fee, 0);
}

// ---------- C1: duplicate account keys ----------

/// The same pubkey at two writable indices: the commit loop stored every writable
/// index, so the later, undebited copy of alice won and lamports were minted.
#[test]
fn duplicate_account_keys_are_rejected() {
    let mut r = Rollup::new(GENESIS);
    let alice = keypair(1);
    let bob = Pubkey::new_from_array([2; 32]);
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let supply = total_lamports(&r);

    let data = transfer(&alice.pubkey(), &bob, 5 * SOL).data;
    // alice (signer, writable), bob (writable), alice again (writable), system (read-only)
    let t = raw_tx(
        &r,
        &alice,
        vec![alice.pubkey(), bob, alice.pubkey(), system_program::id()],
        1,
        vec![CompiledInstruction { program_id_index: 3, accounts: vec![0, 1], data }],
    );
    assert_eq!(r.simulate(&t, true).outcome.status, Err(TransactionError::AccountLoadedTwice));
    let block = r.produce_block(vec![t]);
    assert_rejected(&block, 0, TransactionError::AccountLoadedTwice);
    assert_eq!(r.balance(&bob), 0);
    assert_eq!(r.balance(&alice.pubkey()), 10 * SOL);
    assert_eq!(total_lamports(&r), supply, "no lamports created");
}

// ---------- C2: too many account keys ----------

/// A program id index >= 38 made `process_compute_budget_instructions` panic (its
/// filters are sized for 1,232-byte packets) while the node held the chain lock.
#[test]
fn too_many_account_keys_are_rejected_without_panicking() {
    let mut r = Rollup::new(GENESIS);
    r.produce_block(vec![]);
    let attacker = Keypair::new(); // unfunded: costs nothing to send
    let mut keys = vec![attacker.pubkey()];
    keys.extend((0..38).map(|_| Pubkey::new_unique()));
    keys.push(system_program::id()); // index 39
    let t = raw_tx(&r, &attacker, keys, 39, vec![CompiledInstruction { program_id_index: 39, accounts: vec![], data: vec![] }]);

    assert_eq!(r.fee_for_message(&t.message), Err(TransactionError::TooManyAccountLocks));
    assert_eq!(r.simulate(&t, true).outcome.status, Err(TransactionError::TooManyAccountLocks));
    let block = r.produce_block(vec![t]);
    assert_rejected(&block, 0, TransactionError::TooManyAccountLocks);
}

/// 38 static keys (what fits in a Solana packet) still execute.
#[test]
fn thirty_eight_account_keys_still_work() {
    let mut r = Rollup::new(GENESIS);
    let payer = keypair(1);
    r.airdrop(&payer.pubkey(), SOL);
    r.produce_block(vec![]);
    let mut keys = vec![payer.pubkey()];
    keys.extend((0..36).map(|_| Pubkey::new_unique()));
    keys.push(compute_budget::id()); // index 37, the last one the filters allow
    let mut data = vec![2u8]; // SetComputeUnitLimit
    data.extend_from_slice(&10_000u32.to_le_bytes());
    let t = raw_tx(&r, &payer, keys, 37, vec![CompiledInstruction { program_id_index: 37, accounts: vec![], data }]);
    assert_eq!(r.fee_for_message(&t.message), Ok(LAMPORTS_PER_SIGNATURE));
    let block = r.produce_block(vec![t]);
    assert_ok(&block, 0);
}

// ---------- H1: stateless checks, also in the block path ----------

/// More signatures than the header requires (Solana drops these at sigverify).
#[test]
fn extra_signatures_are_rejected() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (keypair(1), keypair(2));
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let mut t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], &[]);
    t.signatures.push(bob.sign_message(&t.message_data()));
    assert!(t.verify().is_ok(), "every signature is valid");
    let block = r.produce_block(vec![t]);
    assert_rejected(&block, 0, TransactionError::SanitizeFailure);
    assert_eq!(r.balance(&bob.pubkey()), 0);
}

// ---------- C3: program cache ----------

/// infer_demo, bytecode mode, 1x1x1: out[0] = a * b.
fn matmul_1x1(r: &Rollup, payer: &Keypair, program: &Pubkey, out: &Pubkey, a: u8, b: u8) -> Transaction {
    let mut data = vec![1u8];
    for d in [1u32, 1, 1] {
        data.extend_from_slice(&d.to_le_bytes());
    }
    data.extend_from_slice(&[a, b]);
    tx(r, payer, &[Instruction::new_with_bytes(*program, &data, vec![AccountMeta::new(*out, false)])], &[])
}

fn out_value(r: &Rollup, out: &Pubkey) -> i32 {
    i32::from_le_bytes(r.get_account(out).unwrap().data()[..4].try_into().unwrap())
}

/// Before the fix the program cache kept serving the old code forever
/// (`check_program_modification_slot` was off and modified programs were never
/// merged into the global cache).
#[test]
fn a_redeployed_program_runs_its_new_code_from_the_next_block() {
    let mut r = Rollup::new(GENESIS);
    let payer = keypair(1);
    let (program, out) = (Pubkey::new_from_array([3; 32]), Pubkey::new_from_array([6; 32]));
    r.airdrop(&payer.pubkey(), 10 * SOL);
    r.deploy_program(program, &infer_demo());
    r.set_account(out, AccountSharedData::new(Rent::default().minimum_balance(64), 64, &program));
    let block = r.produce_block(vec![matmul_1x1(&r, &payer, &program, &out, 7, 7)]);
    assert_ok(&block, 0);
    assert_eq!(out_value(&r, &out), 49);

    // Replace the code with SPL Token, which rejects infer_demo's instruction.
    r.deploy_program(program, &spl_token());
    let block = r.produce_block(vec![matmul_1x1(&r, &payer, &program, &out, 2, 3)]);
    let o = &block.transactions[0];
    assert!(o.status.is_err() && o.processed, "the old code ran: {:?} {:?}", o.status, o.logs);
    // SPL Token's own error (tag 1 is InitializeAccount, which needs four accounts).
    let spl_token_ran = |logs: &[String]| logs.iter().any(|l| l == "Program log: Error: NotEnoughAccountKeys");
    assert!(spl_token_ran(&o.logs), "{:?}", o.logs);
    assert_eq!(out_value(&r, &out), 49, "out was not written by the old code");
    // Simulation shares the program cache and sees the new code too.
    let sim = r.simulate(&matmul_1x1(&r, &payer, &program, &out, 4, 5), true);
    assert!(spl_token_ran(&sim.outcome.logs), "{:?}", sim.outcome.logs);
}

/// In-rollup deploys are not supported yet (programs are deployed at genesis), so
/// every top-level loader-v3 instruction is refused before it can touch anything.
#[test]
fn loader_v3_instructions_are_rejected_before_execution() {
    let mut r = Rollup::new(GENESIS);
    let payer = keypair(1);
    let program = Pubkey::new_from_array([3; 32]);
    r.airdrop(&payer.pubkey(), 10 * SOL);
    r.deploy_program(program, &infer_demo());
    r.produce_block(vec![]);

    let elf = infer_demo();
    let buffer = keypair(4);
    let rent = Rent::default().minimum_balance(UpgradeableLoaderState::size_of_buffer(elf.len()));
    let create = lv3::create_buffer(&payer.pubkey(), &buffer.pubkey(), &payer.pubkey(), rent, elf.len()).unwrap();
    let txs = vec![
        tx(&r, &payer, &create, &[&buffer]),
        tx(&r, &payer, &[lv3::write(&buffer.pubkey(), &payer.pubkey(), 0, elf[..512].to_vec())], &[]),
        tx(&r, &payer, &[lv3::upgrade(&program, &buffer.pubkey(), &payer.pubkey(), &payer.pubkey())], &[]),
        tx(&r, &payer, &[lv3::set_upgrade_authority(&program, &payer.pubkey(), None)], &[]),
        tx(&r, &payer, &[lv3::close_any(&buffer.pubkey(), &payer.pubkey(), Some(&payer.pubkey()), Some(&program))], &[]),
        tx(&r, &payer, &[lv3::extend_program(&program, Some(&payer.pubkey()), 1024)], &[]),
    ];
    for t in &txs {
        assert_eq!(r.simulate(t, true).outcome.status, Err(TransactionError::InvalidProgramForExecution));
    }
    let block = r.produce_block(txs);
    for i in 0..block.transactions.len() {
        assert_rejected(&block, i, TransactionError::InvalidProgramForExecution);
    }
    assert!(r.get_account(&buffer.pubkey()).is_none());
    assert_eq!(r.balance(&payer.pubkey()), 10 * SOL, "nothing was charged");
}

/// Identical inputs on fresh rollups must give identical state. With more than 460
/// programs loaded, the SVM evicts cache entries at random (`thread_rng`); before
/// the fix a stale entry survived or not depending on that draw, so the same block
/// ran the old or the new code (the reviewer's PoC: 7 runs one way, 1 the other).
#[test]
fn program_cache_eviction_cannot_change_results() {
    const PROGRAMS: u16 = 600;
    const RUNS: usize = 3;
    let (v1, v2) = (infer_demo(), spl_token());
    let program_key = |i: u16| {
        let mut seed = [7u8; 32];
        seed[..2].copy_from_slice(&i.to_le_bytes());
        Pubkey::new_from_array(seed)
    };
    let run = || {
        let mut r = Rollup::new(GENESIS);
        let payer = keypair(1);
        let (p, out) = (Pubkey::new_from_array([3; 32]), Pubkey::new_from_array([6; 32]));
        r.airdrop(&payer.pubkey(), 1_000 * SOL);
        let others: Vec<Pubkey> = (0..PROGRAMS).map(program_key).collect();
        r.deploy_programs(std::iter::once((p, v1.as_slice())).chain(others.iter().map(|k| (*k, v1.as_slice()))));
        r.set_account(out, AccountSharedData::new(Rent::default().minimum_balance(64), 64, &p));
        let block = r.produce_block(vec![matmul_1x1(&r, &payer, &p, &out, 7, 7)]);
        assert_ok(&block, 0);

        r.deploy_program(p, &v2);
        // Load every other program (36 per transaction) so the cache overflows and evicts.
        for round in 0..2u32 {
            let txs: Vec<Transaction> = others
                .chunks(36)
                .enumerate()
                .map(|(c, keys)| {
                    let mut account_keys = vec![payer.pubkey()];
                    account_keys.extend_from_slice(keys);
                    account_keys.push(compute_budget::id());
                    let mut data = vec![2u8];
                    data.extend_from_slice(&(200_000 + round * 100 + c as u32).to_le_bytes());
                    let program_id_index = (account_keys.len() - 1) as u8;
                    raw_tx(&r, &payer, account_keys, keys.len() as u8 + 1, vec![CompiledInstruction { program_id_index, accounts: vec![], data }])
                })
                .collect();
            let block = r.produce_block(txs);
            for i in 0..block.transactions.len() {
                assert_ok(&block, i);
            }
        }
        let block = r.produce_block(vec![matmul_1x1(&r, &payer, &p, &out, 2, 3)]);
        (block.transactions[0].status.is_ok(), out_value(&r, &out), block.state_root, block.blockhash)
    };
    let runs: Vec<_> = (0..RUNS).map(|_| run()).collect();
    for (i, (old_code_ran, out, ..)) in runs.iter().enumerate() {
        assert!(!old_code_ran, "run {i}: the stale program ran (out = {out})");
    }
    assert!(runs.iter().all(|r| r == &runs[0]), "identical inputs diverged: {runs:?}");
}

// ---------- L1: reserved accounts ----------

/// Sysvars and builtins are demoted to read-only, as on Solana: a transfer to the
/// instructions sysvar can't create it as a stored account.
#[test]
fn reserved_accounts_cannot_be_write_locked() {
    let mut r = Rollup::new(GENESIS);
    let alice = keypair(1);
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let clock_lamports = r.balance(&sysvar::clock::id());
    let block = r.produce_block(vec![
        tx(&r, &alice, &[transfer(&alice.pubkey(), &sysvar::instructions::id(), SOL)], &[]),
        tx(&r, &alice, &[transfer(&alice.pubkey(), &sysvar::clock::id(), SOL)], &[]),
    ]);
    for o in &block.transactions {
        assert!(o.processed && o.status.is_err(), "{:?} {:?}", o.status, o.logs);
    }
    assert!(r.get_account(&sysvar::instructions::id()).is_none());
    assert_eq!(r.balance(&sysvar::clock::id()), clock_lamports);
    assert_eq!(r.balance(&alice.pubkey()), 10 * SOL - 2 * LAMPORTS_PER_SIGNATURE);
}

// ---------- L4: what the blockhash commits to ----------

/// Two blocks with the same resulting state but different transactions (a 0-lamport
/// transfer that succeeds vs. an overdraft that fails, both paying the same fee)
/// must not share a blockhash.
#[test]
fn the_blockhash_commits_to_the_transactions() {
    let block_with = |lamports: u64| {
        let mut r = Rollup::new(GENESIS);
        let (alice, bob) = (keypair(1), Pubkey::new_from_array([2; 32]));
        r.airdrop(&alice.pubkey(), 10 * SOL);
        let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob, lamports)], &[]);
        r.produce_block_at(vec![t], GENESIS + 1)
    };
    let (ok, failed) = (block_with(0), block_with(1_000 * SOL));
    assert!(ok.transactions[0].status.is_ok() && failed.transactions[0].status.is_err());
    assert_eq!(ok.state_root, failed.state_root, "same state either way");
    assert_ne!(ok.blockhash, failed.blockhash);
}

/// The genesis hash commits to the genesis state, not just the genesis time.
#[test]
fn the_genesis_hash_commits_to_the_genesis_state() {
    let genesis_with = |lamports: u64| {
        let mut r = Rollup::new(GENESIS);
        r.airdrop(&keypair(1).pubkey(), lamports);
        r.latest_blockhash()
    };
    assert_ne!(genesis_with(SOL), genesis_with(2 * SOL));
    assert_eq!(genesis_with(SOL), genesis_with(SOL));
}

// ---------- M1: block compute budget ----------

/// Blocks are capped by the compute units their transactions request (48M): 34
/// transactions asking for 1.4M fit, the rest are left for the next block.
#[test]
fn a_block_is_capped_by_requested_compute_units() {
    let mut r = Rollup::new(GENESIS);
    let (payer, bob) = (keypair(1), Pubkey::new_unique());
    r.airdrop(&payer.pubkey(), 10 * SOL);
    r.airdrop(&bob, SOL);
    r.produce_block(vec![]);
    let txs: Vec<Transaction> = (1..=40)
        .map(|lamports| {
            tx(
                &r,
                &payer,
                &[ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), transfer(&payer.pubkey(), &bob, lamports)],
                &[],
            )
        })
        .collect();
    let block = r.produce_block(txs);
    for i in 0..34 {
        assert_ok(&block, i);
    }
    for i in 34..40 {
        assert_rejected(&block, i, TransactionError::WouldExceedMaxBlockCostLimit);
    }
}

// ---------- M4: bounded memory ----------

/// Landed signatures are forgotten once their blockhash leaves the 150-block window:
/// the transaction still can't land again (its blockhash is gone).
#[test]
fn seen_signatures_expire_with_their_blockhash() {
    let mut r = Rollup::new(GENESIS);
    let alice = keypair(1);
    r.airdrop(&alice.pubkey(), 10 * SOL);
    r.produce_block(vec![]);
    let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &Pubkey::new_unique(), SOL)], &[]);
    assert_ok(&r.produce_block(vec![t.clone()]), 0);
    assert_eq!(r.seen_signature_count(), 1);
    assert_rejected(&r.produce_block(vec![t.clone()]), 0, TransactionError::AlreadyProcessed);

    for _ in 0..149 {
        r.produce_block(vec![]);
    }
    assert_eq!(r.seen_signature_count(), 0, "expired with its blockhash");
    assert_rejected(&r.produce_block(vec![t]), 0, TransactionError::BlockhashNotFound);
}

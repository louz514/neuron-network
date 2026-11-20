mod common;

use {
    common::*,
    neuron_sequencer::{Rollup, LAMPORTS_PER_SIGNATURE},
    solana_clock::Clock,
    solana_hash::Hash,
    solana_keypair::Keypair,
    solana_signature::Signature,
    solana_signer::Signer,
    solana_system_interface::instruction::transfer,
    solana_sysvar_id::SysvarId,
    solana_transaction_error::TransactionError,
};

#[test]
fn transfers_lamports_and_charges_fees() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (Keypair::new(), Keypair::new());
    r.airdrop(&alice.pubkey(), 10 * SOL);
    let root_before = r.state_root();

    let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], &[]);
    let block = r.produce_block(vec![t]);

    assert_ok(&block, 0);
    assert_eq!(block.slot, 1);
    assert_eq!(block.transactions[0].fee, LAMPORTS_PER_SIGNATURE);
    assert_eq!(r.balance(&bob.pubkey()), SOL);
    assert_eq!(r.balance(&alice.pubkey()), 9 * SOL - LAMPORTS_PER_SIGNATURE);
    assert_ne!(block.state_root, root_before);
    assert_ne!(block.blockhash, block.parent_blockhash);
}

#[test]
fn rejects_replays_stale_blockhashes_and_forged_signatures() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (Keypair::new(), Keypair::new());
    r.airdrop(&alice.pubkey(), 10 * SOL);

    let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], &[]);
    // The same transaction twice in one block: the second is a duplicate.
    let block = r.produce_block(vec![t.clone(), t.clone()]);
    assert_ok(&block, 0);
    assert_eq!(block.transactions[1].status, Err(TransactionError::AlreadyProcessed));
    // And again in a later block.
    let block = r.produce_block(vec![t]);
    assert_eq!(block.transactions[0].status, Err(TransactionError::AlreadyProcessed));

    let stale = sign(Hash::new_unique(), &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], &[]);
    let mut forged = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), 2 * SOL)], &[]);
    forged.signatures[0] = Signature::from([7u8; 64]);
    let block = r.produce_block(vec![stale, forged]);
    assert_eq!(block.transactions[0].status, Err(TransactionError::BlockhashNotFound));
    assert_eq!(block.transactions[1].status, Err(TransactionError::SignatureFailure));

    // Only the one good transfer happened, and rejected transactions paid nothing.
    assert_eq!(r.balance(&bob.pubkey()), SOL);
    assert_eq!(r.balance(&alice.pubkey()), 9 * SOL - LAMPORTS_PER_SIGNATURE);
}

#[test]
fn failed_transactions_only_pay_the_fee() {
    let mut r = Rollup::new(GENESIS);
    let (alice, bob) = (Keypair::new(), Keypair::new());
    r.airdrop(&alice.pubkey(), SOL);

    let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), 5 * SOL)], &[]);
    let block = r.produce_block(vec![t]);

    assert!(block.transactions[0].status.is_err());
    assert_eq!(block.transactions[0].fee, LAMPORTS_PER_SIGNATURE);
    assert_eq!(r.balance(&alice.pubkey()), SOL - LAMPORTS_PER_SIGNATURE);
    assert_eq!(r.balance(&bob.pubkey()), 0);
}

#[test]
fn the_clock_follows_block_time_and_never_goes_backwards() {
    let mut r = Rollup::new(GENESIS);
    let clock = |r: &Rollup| -> Clock { bincode::deserialize(r.get_account(&Clock::id()).unwrap().data()).unwrap() };

    r.produce_block_at(vec![], GENESIS + 100);
    assert_eq!(clock(&r).unix_timestamp, GENESIS + 100);
    assert_eq!(clock(&r).slot, 1);

    r.produce_block_at(vec![], GENESIS + 50);
    assert_eq!(clock(&r).unix_timestamp, GENESIS + 100);
    assert_eq!(clock(&r).slot, 2);
}

#[test]
fn identical_inputs_give_identical_chains() {
    let run = || {
        let mut r = Rollup::new(GENESIS);
        let (alice, bob) = (keypair(1), keypair(2));
        r.airdrop(&alice.pubkey(), 10 * SOL);
        let mut heads = vec![];
        for i in 1..=3u64 {
            let t = tx(&r, &alice, &[transfer(&alice.pubkey(), &bob.pubkey(), i * 1_000)], &[]);
            let b = r.produce_block(vec![t]);
            heads.push((b.slot, b.blockhash, b.state_root));
        }
        heads
    };
    assert_eq!(run(), run(), "two sequencers fed the same inputs must agree on every block");
}

use solana_account::ReadableAccount;

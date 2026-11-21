//! The bridge's rollup half on the real SVM: the `neuron_bridge` ELF from
//! `anchor build`, deployed at genesis with an upgrade authority marker, plus
//! mainnet's SPL Token and ATA programs.
//!
//! Covers: only the genesis upgrade authority can initialize; deposits relay in
//! order, only from the relayer, only with the Solana chain value; withdrawals burn
//! and write a permanent record; and that record's account is provable against the
//! rollup's real state root by rebuilding its leaf from the withdrawal's fields,
//! exactly as `finalize_withdrawal` does on Solana.

mod common;

use {
    common::*,
    neuron_sequencer::{state_root, Block, Rollup},
    sha2::{Digest, Sha256},
    solana_account::ReadableAccount,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_loader_v3_interface::get_program_data_address,
    solana_pubkey::Pubkey,
    solana_sdk_ids::system_program,
    solana_signer::Signer,
};

const TOKEN: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const BRIDGE: Pubkey = Pubkey::from_str_const("3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji");
const CHAIN_ID: u64 = 7;

fn ix(name: &str, args: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = Sha256::digest(format!("global:{name}").as_bytes())[..8].to_vec();
    data.extend_from_slice(args);
    Instruction { program_id: BRIDGE, accounts, data }
}

fn pda(seeds: &[&[u8]]) -> (Pubkey, u8) {
    Pubkey::find_program_address(seeds, &BRIDGE)
}

fn rollup_bridge() -> Pubkey {
    pda(&[b"rollup-bridge", &CHAIN_ID.to_le_bytes()]).0
}

fn wrapped_mint(mint: &Pubkey) -> Pubkey {
    pda(&[b"wrapped", rollup_bridge().as_ref(), mint.as_ref()]).0
}

fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA).0
}

fn token_amount(r: &Rollup, account: &Pubkey) -> u64 {
    u64::from_le_bytes(r.get_account(account).expect("token account").data()[64..72].try_into().unwrap())
}

/// Mirrors `next_deposit_chain` in programs/neuron_bridge.
fn next_chain(prev: &[u8; 32], index: u64, depositor: &Pubkey, recipient: &Pubkey, mint: &Pubkey, amount: u64, decimals: u8) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"neuron-bridge-deposit-v1");
    h.update(prev);
    h.update(index.to_le_bytes());
    h.update(depositor);
    h.update(recipient);
    h.update(mint);
    h.update(amount.to_le_bytes());
    h.update([decimals]);
    h.finalize().into()
}

struct Deposit {
    index: u64,
    depositor: Pubkey,
    recipient: Pubkey,
    mint: Pubkey,
    amount: u64,
    decimals: u8,
    chain: [u8; 32],
}

fn relay(relayer: &Pubkey, d: &Deposit) -> Instruction {
    let mut args = d.index.to_le_bytes().to_vec();
    args.extend_from_slice(d.depositor.as_ref());
    args.extend_from_slice(d.recipient.as_ref());
    args.extend_from_slice(d.mint.as_ref());
    args.extend_from_slice(&d.amount.to_le_bytes());
    args.push(d.decimals);
    args.extend_from_slice(&d.chain);
    let wrapped = wrapped_mint(&d.mint);
    ix(
        "rollup_relay_deposit",
        &args,
        vec![
            AccountMeta::new(*relayer, true),
            AccountMeta::new(rollup_bridge(), false),
            AccountMeta::new(wrapped, false),
            AccountMeta::new_readonly(d.recipient, false),
            AccountMeta::new(ata(&d.recipient, &wrapped), false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(ATA, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    )
}

#[track_caller]
fn assert_custom_error(block: &Block, i: usize, code: u32) {
    let t = &block.transactions[i];
    let logs = t.logs.join("\n");
    assert!(t.status.is_err(), "tx {i} should fail with {code}");
    assert!(
        logs.contains(&format!("Error Number: {code}")) || format!("{:?}", t.status).contains(&format!("Custom({code})")),
        "tx {i}: expected error {code}, got {:?}\n{logs}",
        t.status
    );
}

#[test]
fn rollup_side_relays_in_order_and_withdrawals_prove_against_the_state_root() {
    let admin = Keypair::new();
    let relayer = Keypair::new();
    let intruder = Keypair::new();
    let alice = Keypair::new();
    let usdc = Pubkey::new_unique(); // the Solana mint; it doesn't exist on the rollup
    let solana_recipient = Pubkey::new_unique();

    let mut r = Rollup::new(GENESIS);
    let token_elf = read_program("rollup/fixtures/spl_token.so");
    let ata_elf = read_program("rollup/fixtures/spl_associated_token_account.so");
    let bridge_elf = read_program("target/deploy/neuron_bridge.so");
    r.deploy_programs_with_authority([
        (TOKEN, token_elf.as_slice(), None),
        (ATA, ata_elf.as_slice(), None),
        (BRIDGE, bridge_elf.as_slice(), Some(admin.pubkey())),
    ]);
    for kp in [&admin, &relayer, &intruder, &alice] {
        r.airdrop(&kp.pubkey(), 10 * SOL);
    }
    r.produce_block(vec![]); // programs are usable from the next slot

    // 1. Only the genesis upgrade authority can create the rollup bridge.
    let init = |signer: &Keypair| {
        let mut args = CHAIN_ID.to_le_bytes().to_vec();
        args.extend_from_slice(relayer.pubkey().as_ref());
        ix(
            "rollup_initialize",
            &args,
            vec![
                AccountMeta::new(signer.pubkey(), true),
                AccountMeta::new(rollup_bridge(), false),
                AccountMeta::new_readonly(BRIDGE, false),
                AccountMeta::new_readonly(get_program_data_address(&BRIDGE), false),
                AccountMeta::new_readonly(system_program::id(), false),
            ],
        )
    };
    let block = r.produce_block(vec![tx(&r, &intruder, &[init(&intruder)], &[])]);
    assert_custom_error(&block, 0, 6003); // NotUpgradeAuthority
    let block = r.produce_block(vec![tx(&r, &admin, &[init(&admin)], &[])]);
    assert_ok(&block, 0);

    // 2. Relay deposit 0: alice gets wrapped USDC (6 decimals) in her ATA.
    let d0 = Deposit {
        index: 0,
        depositor: Pubkey::new_unique(),
        recipient: alice.pubkey(),
        mint: usdc,
        amount: 25_000_000,
        decimals: 6,
        chain: [0; 32],
    };
    let d0 = Deposit { chain: next_chain(&[0; 32], 0, &d0.depositor, &d0.recipient, &d0.mint, d0.amount, 6), ..d0 };
    let block = r.produce_block(vec![
        tx(&r, &intruder, &[relay(&intruder.pubkey(), &d0)], &[]),
        tx(&r, &relayer, &[relay(&relayer.pubkey(), &d0)], &[]),
    ]);
    assert_custom_error(&block, 0, 6009); // NotRelayer
    assert_ok(&block, 1);
    let wrapped = wrapped_mint(&usdc);
    let alice_token = ata(&alice.pubkey(), &wrapped);
    assert_eq!(token_amount(&r, &alice_token), 25_000_000);
    let mint_account = r.get_account(&wrapped).unwrap();
    assert_eq!(mint_account.data()[44], 6, "wrapped mint has the Solana mint's decimals");

    // 3. Replays, gaps and a chain value that doesn't match are refused.
    let d1 = Deposit { index: 1, amount: 5_000_000, ..d0 };
    let wrong_chain = Deposit { chain: [9; 32], ..Deposit { ..d1 } };
    let block = r.produce_block(vec![
        tx(&r, &relayer, &[relay(&relayer.pubkey(), &d0)], &[]),
        tx(&r, &relayer, &[relay(&relayer.pubkey(), &Deposit { index: 2, ..Deposit { ..d1 } })], &[]),
        tx(&r, &relayer, &[relay(&relayer.pubkey(), &wrong_chain)], &[]),
    ]);
    assert_custom_error(&block, 0, 6010); // DepositOutOfOrder (index 0 again)
    assert_custom_error(&block, 1, 6010); // index 2 before 1
    assert_custom_error(&block, 2, 6011); // DepositChainMismatch
    let c1 = next_chain(&d0.chain, 1, &d1.depositor, &d1.recipient, &d1.mint, d1.amount, 6);
    let block = r.produce_block(vec![tx(&r, &relayer, &[relay(&relayer.pubkey(), &Deposit { chain: c1, ..d1 })], &[])]);
    assert_ok(&block, 0);
    assert_eq!(token_amount(&r, &alice_token), 30_000_000);
    let rb = r.get_account(&rollup_bridge()).unwrap();
    assert_eq!(u64::from_le_bytes(rb.data()[80..88].try_into().unwrap()), 2, "next_deposit");
    assert_eq!(&rb.data()[88..120], &c1, "deposit chain matches Solana's");

    // 4. Withdraw 12 USDC to a Solana address: burned here, recorded forever.
    let (withdrawal, bump) = pda(&[b"withdrawal", &CHAIN_ID.to_le_bytes(), &0u64.to_le_bytes()]);
    let mut args = usdc.to_bytes().to_vec();
    args.extend_from_slice(&12_000_000u64.to_le_bytes());
    args.extend_from_slice(solana_recipient.as_ref());
    let withdraw = ix(
        "rollup_withdraw",
        &args,
        vec![
            AccountMeta::new(alice.pubkey(), true),
            AccountMeta::new(rollup_bridge(), false),
            AccountMeta::new(wrapped, false),
            AccountMeta::new(alice_token, false),
            AccountMeta::new(withdrawal, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    );
    let block = r.produce_block(vec![tx(&r, &alice, &[withdraw], &[])]);
    assert_ok(&block, 0);
    let withdraw_slot = block.slot;
    assert_eq!(token_amount(&r, &alice_token), 18_000_000);
    let supply = u64::from_le_bytes(r.get_account(&wrapped).unwrap().data()[36..44].try_into().unwrap());
    assert_eq!(supply, 18_000_000, "burned, not moved");

    // 5. The record, rebuilt from its fields the way Solana does, is a leaf of the
    //    rollup's real state root.
    let account = r.get_account(&withdrawal).unwrap();
    assert_eq!(account.owner(), &BRIDGE);
    let mut expected = Sha256::digest(b"account:Withdrawal")[..8].to_vec();
    expected.extend_from_slice(&0u64.to_le_bytes());
    expected.extend_from_slice(alice.pubkey().as_ref());
    expected.extend_from_slice(solana_recipient.as_ref());
    expected.extend_from_slice(usdc.as_ref());
    expected.extend_from_slice(&12_000_000u64.to_le_bytes());
    expected.extend_from_slice(&withdraw_slot.to_le_bytes());
    expected.push(bump);
    assert_eq!(account.data(), expected.as_slice(), "the withdrawal record's bytes");

    let mut leaf = Sha256::new();
    leaf.update(b"neuron-account-v1");
    leaf.update(withdrawal);
    leaf.update(account.lamports().to_le_bytes());
    leaf.update(BRIDGE);
    leaf.update([0u8]);
    leaf.update((expected.len() as u64).to_le_bytes());
    leaf.update(&expected);
    let leaf: [u8; 32] = leaf.finalize().into();

    let leaves = r.state_leaves();
    let index = leaves.iter().position(|(k, _)| *k == withdrawal).unwrap();
    assert_eq!(leaves[index].1, leaf, "the rollup's leaf for the record");
    let hashes: Vec<[u8; 32]> = leaves.iter().map(|(_, l)| *l).collect();
    let proof = state_root::merkle_proof(&hashes, index);
    let root = r.state_root();
    assert!(state_root::verify_proof(&leaf, index as u32, hashes.len() as u32, &proof, &root));
    println!(
        "withdrawal {withdrawal} proven against state root {} ({} accounts, {}-hash proof)",
        hex::encode(root),
        hashes.len(),
        proof.len()
    );

    // 6. Not enough wrapped tokens: nothing is written.
    let (next, _) = pda(&[b"withdrawal", &CHAIN_ID.to_le_bytes(), &1u64.to_le_bytes()]);
    let mut args = usdc.to_bytes().to_vec();
    args.extend_from_slice(&99_000_000u64.to_le_bytes());
    args.extend_from_slice(solana_recipient.as_ref());
    let too_much = ix(
        "rollup_withdraw",
        &args,
        vec![
            AccountMeta::new(alice.pubkey(), true),
            AccountMeta::new(rollup_bridge(), false),
            AccountMeta::new(wrapped, false),
            AccountMeta::new(alice_token, false),
            AccountMeta::new(next, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    );
    let block = r.produce_block(vec![tx(&r, &alice, &[too_much], &[])]);
    assert!(block.transactions[0].status.is_err());
    assert!(r.get_account(&next).is_none());
}

/// Deposits relay strictly in order, so one that can't be relayed would stall every
/// deposit after it. Nothing a recipient does to their token account may cause that:
/// reassigning its owner, or emptying and closing it.
#[test]
fn a_recipient_cant_stall_the_relay() {
    let admin = Keypair::new();
    let relayer = Keypair::new();
    let bob = Keypair::new();
    let carol = Keypair::new();
    let thief = Pubkey::new_unique();
    let usdc = Pubkey::new_unique();

    let mut r = Rollup::new(GENESIS);
    let token_elf = read_program("rollup/fixtures/spl_token.so");
    let ata_elf = read_program("rollup/fixtures/spl_associated_token_account.so");
    let bridge_elf = read_program("target/deploy/neuron_bridge.so");
    r.deploy_programs_with_authority([
        (TOKEN, token_elf.as_slice(), None),
        (ATA, ata_elf.as_slice(), None),
        (BRIDGE, bridge_elf.as_slice(), Some(admin.pubkey())),
    ]);
    for kp in [&admin, &relayer, &bob, &carol] {
        r.airdrop(&kp.pubkey(), 10 * SOL);
    }
    r.produce_block(vec![]);
    let mut args = CHAIN_ID.to_le_bytes().to_vec();
    args.extend_from_slice(relayer.pubkey().as_ref());
    let init = ix(
        "rollup_initialize",
        &args,
        vec![
            AccountMeta::new(admin.pubkey(), true),
            AccountMeta::new(rollup_bridge(), false),
            AccountMeta::new_readonly(BRIDGE, false),
            AccountMeta::new_readonly(get_program_data_address(&BRIDGE), false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    );
    assert_ok(&r.produce_block(vec![tx(&r, &admin, &[init], &[])]), 0);

    let mut chain = [0u8; 32];
    let mut index = 0u64;
    let mut deposit_to = |r: &mut Rollup, recipient: &Pubkey, amount: u64| {
        let depositor = Pubkey::new_unique();
        chain = next_chain(&chain, index, &depositor, recipient, &usdc, amount, 6);
        let d = Deposit { index, depositor, recipient: *recipient, mint: usdc, amount, decimals: 6, chain };
        index += 1;
        let block = r.produce_block(vec![tx(r, &relayer, &[relay(&relayer.pubkey(), &d)], &[])]);
        assert_ok(&block, 0);
    };
    let wrapped = wrapped_mint(&usdc);
    let bob_token = ata(&bob.pubkey(), &wrapped);
    let carol_token = ata(&carol.pubkey(), &wrapped);

    // Bob hands his token account to someone else (SetAuthority, AccountOwner).
    deposit_to(&mut r, &bob.pubkey(), 10);
    let mut data = vec![6u8, 2, 1];
    data.extend_from_slice(thief.as_ref());
    let set_owner = Instruction::new_with_bytes(
        TOKEN,
        &data,
        vec![AccountMeta::new(bob_token, false), AccountMeta::new_readonly(bob.pubkey(), true)],
    );
    assert_ok(&r.produce_block(vec![tx(&r, &bob, &[set_owner], &[])]), 0);
    // His next deposit still relays (to the same account: his choice), and so do later ones.
    deposit_to(&mut r, &bob.pubkey(), 5);
    assert_eq!(token_amount(&r, &bob_token), 15);

    // Carol empties and closes hers: the relay recreates it.
    deposit_to(&mut r, &carol.pubkey(), 7);
    let mut burn = vec![8u8];
    burn.extend_from_slice(&7u64.to_le_bytes());
    let burn = Instruction::new_with_bytes(
        TOKEN,
        &burn,
        vec![AccountMeta::new(carol_token, false), AccountMeta::new(wrapped, false), AccountMeta::new_readonly(carol.pubkey(), true)],
    );
    let close = Instruction::new_with_bytes(
        TOKEN,
        &[9u8],
        vec![
            AccountMeta::new(carol_token, false),
            AccountMeta::new(carol.pubkey(), false),
            AccountMeta::new_readonly(carol.pubkey(), true),
        ],
    );
    assert_ok(&r.produce_block(vec![tx(&r, &carol, &[burn, close], &[])]), 0);
    assert!(r.get_account(&carol_token).is_none(), "closed");
    deposit_to(&mut r, &carol.pubkey(), 3);
    assert_eq!(token_amount(&r, &carol_token), 3);
    deposit_to(&mut r, &bob.pubkey(), 1);
    assert_eq!(token_amount(&r, &bob_token), 16);
}

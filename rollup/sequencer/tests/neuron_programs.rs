//! The roadmap's claim that Phase 1 programs "move onto the rollup with no rewrite":
//! the exact neuron_allowance ELF built by `anchor build`, plus mainnet's SPL Token and
//! Associated Token Account programs, running on the Neuron rollup.

mod common;

use {
    common::*,
    neuron_sequencer::Rollup,
    sha2::{Digest, Sha256},
    solana_account::ReadableAccount,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_sdk_ids::system_program,
    solana_signer::Signer,
    solana_system_interface::instruction::create_account,
};

const TOKEN: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ALLOWANCE: Pubkey = Pubkey::from_str_const("2ijbmFkxMRdwUYygdGfRwWW82zn3jjVbmZPHHsQbgKuh");
const USDC: u64 = 1_000_000;
const WEEK: i64 = 7 * 24 * 60 * 60;

fn ata(wallet: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[wallet.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA).0
}

fn token_amount(r: &Rollup, account: &Pubkey) -> u64 {
    let acc = r.get_account(account).expect("token account exists");
    u64::from_le_bytes(acc.data()[64..72].try_into().unwrap())
}

fn anchor_ix(name: &str, args: &[u8], mut accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = Sha256::digest(format!("global:{name}").as_bytes())[..8].to_vec();
    data.extend_from_slice(args);
    // Every instruction emits its event with `emit_cpi!`, which appends the event
    // authority PDA and the program itself to the accounts.
    let event_authority = Pubkey::find_program_address(&[b"__event_authority"], &ALLOWANCE).0;
    accounts.push(AccountMeta::new_readonly(event_authority, false));
    accounts.push(AccountMeta::new_readonly(ALLOWANCE, false));
    Instruction { program_id: ALLOWANCE, accounts, data }
}

#[test]
fn neuron_allowance_runs_unchanged_with_spl_token() {
    let mut r = Rollup::new(GENESIS);
    r.deploy_program(TOKEN, &read_program("rollup/fixtures/spl_token.so"));
    r.deploy_program(ATA, &read_program("rollup/fixtures/spl_associated_token_account.so"));
    r.deploy_program(ALLOWANCE, &read_program("target/deploy/neuron_allowance.so"));

    let owner = Keypair::new();
    let agent = Keypair::new(); // the assistant's session key: never holds SOL
    let mint = Keypair::new();
    let merchant = Pubkey::new_unique();
    r.airdrop(&owner.pubkey(), 10 * SOL);

    // 1. A USDC-like mint (6 decimals).
    let mut init_mint = vec![20u8, 6];
    init_mint.extend_from_slice(owner.pubkey().as_ref());
    init_mint.push(0); // no freeze authority
    let block = r.produce_block(vec![tx(
        &r,
        &owner,
        &[
            create_account(&owner.pubkey(), &mint.pubkey(), Rent::default().minimum_balance(82), 82, &TOKEN),
            Instruction::new_with_bytes(TOKEN, &init_mint, vec![AccountMeta::new(mint.pubkey(), false)]),
        ],
        &[&mint],
    )]);
    assert_ok(&block, 0);

    // 2. create_allowance: "$20 a week, ask me before anything over $10". Anchor CPIs into
    //    the ATA program (which CPIs into System and Token) to create the vault.
    let agent_id: [u8; 32] = Sha256::digest(b"openhermit:rollup-assistant").into();
    let allowance = Pubkey::find_program_address(&[b"allowance", owner.pubkey().as_ref(), &agent_id], &ALLOWANCE).0;
    let vault = ata(&allowance, &mint.pubkey());
    let mut args = agent_id.to_vec();
    args.extend_from_slice(agent.pubkey().as_ref());
    args.extend_from_slice(&(20 * USDC).to_le_bytes());
    args.extend_from_slice(&WEEK.to_le_bytes());
    args.extend_from_slice(&(10 * USDC).to_le_bytes());
    args.push(0); // restrict_payees = false
    let create = anchor_ix(
        "create_allowance",
        &args,
        vec![
            AccountMeta::new(owner.pubkey(), true),
            AccountMeta::new(allowance, false),
            AccountMeta::new_readonly(mint.pubkey(), false),
            AccountMeta::new(vault, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(ATA, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    );
    let block = r.produce_block(vec![tx(&r, &owner, &[create], &[])]);
    assert_ok(&block, 0);

    // 3. Fund the vault with 50 USDC and open the merchant's token account.
    let mut mint_to = vec![7u8];
    mint_to.extend_from_slice(&(50 * USDC).to_le_bytes());
    let merchant_ata = ata(&merchant, &mint.pubkey());
    let block = r.produce_block(vec![tx(
        &r,
        &owner,
        &[
            Instruction::new_with_bytes(
                TOKEN,
                &mint_to,
                vec![
                    AccountMeta::new(mint.pubkey(), false),
                    AccountMeta::new(vault, false),
                    AccountMeta::new_readonly(owner.pubkey(), true),
                ],
            ),
            Instruction::new_with_bytes(
                ATA,
                &[1], // CreateIdempotent
                vec![
                    AccountMeta::new(owner.pubkey(), true),
                    AccountMeta::new(merchant_ata, false),
                    AccountMeta::new_readonly(merchant, false),
                    AccountMeta::new_readonly(mint.pubkey(), false),
                    AccountMeta::new_readonly(system_program::id(), false),
                    AccountMeta::new_readonly(TOKEN, false),
                ],
            ),
        ],
        &[],
    )]);
    assert_ok(&block, 0);
    assert_eq!(token_amount(&r, &vault), 50 * USDC);

    // 4. The assistant pays $3 within its rules (owner relays the fee).
    let spend = |amount: u64| {
        let mut args = amount.to_le_bytes().to_vec();
        args.extend_from_slice(&[9u8; 32]); // memo: receipt hash
        anchor_ix(
            "spend",
            &args,
            vec![
                AccountMeta::new_readonly(agent.pubkey(), true),
                AccountMeta::new(allowance, false),
                AccountMeta::new_readonly(mint.pubkey(), false),
                AccountMeta::new(vault, false),
                AccountMeta::new(merchant_ata, false),
                AccountMeta::new_readonly(ALLOWANCE, false), // payee_entry: None
                AccountMeta::new_readonly(TOKEN, false),
            ],
        )
    };
    let t = tx(&r, &owner, &[spend(3 * USDC)], &[&agent]);
    let block = r.produce_block(vec![t.clone()]);
    assert_ok(&block, 0);
    assert_eq!(token_amount(&r, &merchant_ata), 3 * USDC);
    // Its `Spent` event is a self-CPI (emit_cpi!), recorded as an inner instruction
    // that starts with Anchor's event tag.
    let event_tag = 0x1d9a_cb51_2ea5_45e4u64.to_le_bytes();
    let keys = &t.message.account_keys;
    assert!(
        block.transactions[0].inner_instructions[0].iter().any(|inner| {
            keys[inner.instruction.program_id_index as usize] == ALLOWANCE && inner.instruction.data.starts_with(&event_tag)
        }),
        "no emit_cpi! event in {:?}",
        block.transactions[0].inner_instructions
    );
    assert_eq!(token_amount(&r, &vault), 47 * USDC);
    let state = r.get_account(&allowance).unwrap();
    let spent = u64::from_le_bytes(state.data()[192..200].try_into().unwrap());
    assert_eq!(spent, 3 * USDC, "spent_in_period");
    assert_eq!(r.balance(&agent.pubkey()), 0, "the session key never needed SOL");

    // 5. $12 is over the ask-first threshold: the program says no, same as on Solana.
    let block = r.produce_block(vec![tx(&r, &owner, &[spend(12 * USDC)], &[&agent])]);
    let outcome = &block.transactions[0];
    assert!(outcome.status.is_err());
    assert!(
        outcome.logs.iter().any(|l| l.contains("NeedsApproval")),
        "expected NeedsApproval, logs:\n{}",
        outcome.logs.join("\n")
    );
    assert_eq!(token_amount(&r, &vault), 47 * USDC);
}

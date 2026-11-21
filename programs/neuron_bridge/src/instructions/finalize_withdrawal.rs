//! Pay out a rollup withdrawal on Solana.
//!
//! The caller shows that the rollup account holding the withdrawal record is in a
//! state root the settlement program has checkpointed, still considers valid, and
//! whose challenge window has passed (`verify_state_root`, by CPI). The record is
//! rebuilt here from the arguments, so what gets hashed is exactly what gets paid:
//! address = the program's withdrawal PDA, owner = this program, data = the
//! `Withdrawal` the rollup side wrote. A claim marker derived from the withdrawal's
//! hash makes each withdrawal payable once. Anyone may finalize; the tokens always
//! go to a token account owned by the withdrawal's recipient.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use neuron_settlement::{cpi::accounts::VerifyStateRoot, program::NeuronSettlement};

use crate::{
    constants::{BRIDGE_SEED, CLAIM_SEED, MAX_PROOF_LEN, WITHDRAWAL_SEED},
    error::BridgeError,
    events::WithdrawalFinalized,
    state::{account_leaf, verify_proof, withdrawal_hash, Asset, Bridge, Claim, Withdrawal},
};

/// Everything needed to rebuild the rollup's withdrawal account and prove it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct WithdrawalProof {
    /// The settled checkpoint (rollup slot) and its state root.
    pub checkpoint_slot: u64,
    pub state_root: [u8; 32],
    /// `withdrawal_hash(chain_id, withdrawal)`: seeds the claim marker.
    pub withdrawal_hash: [u8; 32],
    // The withdrawal record (recipient and mint come from the accounts).
    pub index: u64,
    pub sender: Pubkey,
    pub amount: u64,
    pub slot: u64,
    pub bump: u8,
    /// The record account's lamports at that checkpoint (part of its leaf).
    pub lamports: u64,
    /// Its position in the state root tree, and the sibling path.
    pub leaf_index: u32,
    pub leaf_count: u32,
    pub proof: Vec<[u8; 32]>,
}

#[derive(Accounts)]
#[instruction(args: WithdrawalProof)]
pub struct FinalizeWithdrawal<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(mut, has_one = rollup @ BridgeError::WrongRollup)]
    pub bridge: Account<'info, Bridge>,

    #[account(mut, has_one = bridge, has_one = vault)]
    pub asset: Account<'info, Asset>,

    #[account(mut)]
    pub vault: Account<'info, TokenAccount>,

    /// Paid out to; its owner must be the withdrawal's recipient (it's part of the
    /// rebuilt record, so any other owner fails the proof).
    #[account(mut, token::mint = asset.mint)]
    pub recipient_token: Account<'info, TokenAccount>,

    #[account(
        init,
        payer = payer,
        space = 8 + Claim::INIT_SPACE,
        seeds = [CLAIM_SEED, bridge.key().as_ref(), args.withdrawal_hash.as_ref()],
        bump
    )]
    pub claim: Account<'info, Claim>,

    /// CHECK: the bridge's pinned settlement RollupState (`has_one` above); the
    /// settlement program validates it again in `verify_state_root`.
    pub rollup: UncheckedAccount<'info>,

    pub settlement_program: Program<'info, NeuronSettlement>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<FinalizeWithdrawal>, args: WithdrawalProof) -> Result<()> {
    let bridge = &ctx.accounts.bridge;
    require!(!bridge.paused, BridgeError::Paused);
    require!(args.proof.len() <= MAX_PROOF_LEN, BridgeError::ProofTooLong);
    let chain_id = bridge.chain_id;

    // 1. Rebuild the record exactly as the rollup side wrote it.
    let withdrawal = Withdrawal {
        index: args.index,
        sender: args.sender,
        recipient: ctx.accounts.recipient_token.owner,
        mint: ctx.accounts.asset.mint,
        amount: args.amount,
        slot: args.slot,
        bump: args.bump,
    };
    require!(withdrawal_hash(chain_id, &withdrawal) == args.withdrawal_hash, BridgeError::WrongWithdrawalHash);
    let address = Pubkey::create_program_address(
        &[WITHDRAWAL_SEED, &chain_id.to_le_bytes(), &args.index.to_le_bytes(), &[args.bump]],
        &crate::ID,
    )
    .map_err(|_| BridgeError::InvalidProof)?;
    let mut data = Vec::with_capacity(8 + Withdrawal::INIT_SPACE);
    withdrawal.try_serialize(&mut data)?;

    // 2. That account is in the state root...
    let leaf = account_leaf(&address, args.lamports, &crate::ID, false, &data);
    require!(
        verify_proof(&leaf, args.leaf_index, args.leaf_count, &args.proof, &args.state_root),
        BridgeError::InvalidProof
    );

    // 3. ...and the state root is settled: checkpointed, not invalidated, past its
    //    challenge window, settlement not paused.
    neuron_settlement::cpi::verify_state_root(
        CpiContext::new(
            ctx.accounts.settlement_program.to_account_info(),
            VerifyStateRoot { rollup: ctx.accounts.rollup.to_account_info() },
        ),
        args.checkpoint_slot,
        args.state_root,
    )?;

    // 4. Pay.
    let bump = [bridge.bump];
    let chain_id_le = chain_id.to_le_bytes();
    let signer_seeds: &[&[&[u8]]] = &[&[BRIDGE_SEED, &chain_id_le, &bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.recipient_token.to_account_info(),
                authority: ctx.accounts.bridge.to_account_info(),
            },
            signer_seeds,
        ),
        args.amount,
    )?;

    let claim = &mut ctx.accounts.claim;
    claim.index = args.index;
    claim.recipient = withdrawal.recipient;
    claim.mint = withdrawal.mint;
    claim.amount = args.amount;
    claim.checkpoint_slot = args.checkpoint_slot;
    claim.claimed_at = Clock::get()?.unix_timestamp;
    claim.bump = ctx.bumps.claim;

    let asset = &mut ctx.accounts.asset;
    asset.withdrawn = asset.withdrawn.checked_add(args.amount).ok_or(BridgeError::MathOverflow)?;
    let bridge = &mut ctx.accounts.bridge;
    bridge.withdrawal_count = bridge.withdrawal_count.checked_add(1).ok_or(BridgeError::MathOverflow)?;

    emit!(WithdrawalFinalized {
        bridge: bridge.key(),
        index: args.index,
        withdrawal_hash: args.withdrawal_hash,
        recipient: withdrawal.recipient,
        mint: withdrawal.mint,
        amount: args.amount,
        checkpoint_slot: args.checkpoint_slot,
    });
    Ok(())
}

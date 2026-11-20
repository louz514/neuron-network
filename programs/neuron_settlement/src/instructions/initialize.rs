use anchor_lang::prelude::*;

use crate::{
    constants::ROLLUP_SEED, error::SettlementError, events::RollupInitialized, program::NeuronSettlement,
    state::RollupState,
};

/// Only the program's upgrade authority may create a rollup's settlement state.
/// Without this, anyone could front-run `initialize` for a chain id and own the
/// canonical PDA (and everything that trusts its state roots).
#[derive(Accounts)]
#[instruction(chain_id: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        init,
        payer = admin,
        space = 8 + RollupState::INIT_SPACE,
        seeds = [ROLLUP_SEED, chain_id.to_le_bytes().as_ref()],
        bump
    )]
    pub rollup: Account<'info, RollupState>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ SettlementError::NotUpgradeAuthority)]
    pub program: Program<'info, NeuronSettlement>,

    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ SettlementError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

pub fn handler(
    ctx: Context<Initialize>,
    chain_id: u64,
    sequencer: Pubkey,
    genesis_blockhash: [u8; 32],
    genesis_state_root: [u8; 32],
) -> Result<()> {
    let rollup = &mut ctx.accounts.rollup;
    rollup.admin = ctx.accounts.admin.key();
    rollup.sequencer = sequencer;
    rollup.chain_id = chain_id;
    rollup.genesis_blockhash = genesis_blockhash;
    rollup.latest_slot = 0;
    rollup.latest_blockhash = genesis_blockhash;
    rollup.latest_state_root = genesis_state_root;
    rollup.checkpoint_count = 0;
    rollup.chain = [0; 32];
    rollup.last_posted_at = 0;
    rollup.paused = false;
    rollup.recent = Default::default();
    rollup.bump = ctx.bumps.rollup;
    rollup.challenge_period = 0;
    rollup.pending_admin = Pubkey::default();

    emit!(RollupInitialized {
        rollup: rollup.key(),
        chain_id,
        admin: rollup.admin,
        sequencer,
        genesis_blockhash,
        genesis_state_root,
    });
    Ok(())
}

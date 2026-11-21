use anchor_lang::prelude::*;
use neuron_settlement::{RollupState, ROLLUP_SEED};

use crate::{constants::BRIDGE_SEED, error::BridgeError, events::BridgeInitialized, program::NeuronBridge, state::Bridge};

/// Only the program's upgrade authority may create a bridge, and only for a rollup
/// whose settlement state already exists: the bridge pins that RollupState, and
/// every withdrawal is proven against its state roots.
#[derive(Accounts)]
#[instruction(chain_id: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        init,
        payer = admin,
        space = 8 + Bridge::INIT_SPACE,
        seeds = [BRIDGE_SEED, chain_id.to_le_bytes().as_ref()],
        bump
    )]
    pub bridge: Account<'info, Bridge>,

    #[account(
        seeds = [ROLLUP_SEED, chain_id.to_le_bytes().as_ref()],
        bump = rollup.bump,
        seeds::program = neuron_settlement::ID
    )]
    pub rollup: Account<'info, RollupState>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program: Program<'info, NeuronBridge>,

    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ BridgeError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Initialize>, chain_id: u64) -> Result<()> {
    let bridge = &mut ctx.accounts.bridge;
    bridge.admin = ctx.accounts.admin.key();
    bridge.pending_admin = Pubkey::default();
    bridge.chain_id = chain_id;
    bridge.rollup = ctx.accounts.rollup.key();
    bridge.paused = false;
    bridge.deposit_count = 0;
    bridge.deposit_chain = [0; 32];
    bridge.withdrawal_count = 0;
    bridge.bump = ctx.bumps.bridge;

    emit!(BridgeInitialized {
        bridge: bridge.key(),
        chain_id,
        admin: bridge.admin,
        rollup: bridge.rollup,
    });
    Ok(())
}

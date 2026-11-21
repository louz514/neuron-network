//! On-chain check that a state root was checkpointed, is still valid, and is past
//! its challenge window. neuron_bridge proves withdrawals against these roots (CPI).
//! Callers (including CPI callers) must pin the RollupState address they trust:
//! derive it from the chain id and check `admin` / `chain_id` as needed.

use anchor_lang::prelude::*;

use crate::{error::SettlementError, state::RollupState};

#[derive(Accounts)]
pub struct VerifyStateRoot<'info> {
    pub rollup: Account<'info, RollupState>,
}

pub fn handler(ctx: Context<VerifyStateRoot>, slot: u64, state_root: [u8; 32]) -> Result<()> {
    let rollup = &ctx.accounts.rollup;
    require!(!rollup.paused, SettlementError::Paused);
    let checkpoint = rollup
        .recent_checkpoint(slot, &state_root)
        .ok_or(SettlementError::UnknownCheckpoint)?;
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= checkpoint.posted_at.saturating_add(rollup.challenge_period),
        SettlementError::ChallengeWindowOpen
    );
    Ok(())
}

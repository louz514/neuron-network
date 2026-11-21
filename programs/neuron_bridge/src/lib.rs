//! Neuron bridge: moves SPL tokens between Solana and the Neuron rollup.
//!
//! One program, deployed on both chains:
//! - **Solana:** per-asset vaults, `deposit` (a numbered record plus a hash chain the
//!   rollup mirrors), and `finalize_withdrawal`, which pays a rollup withdrawal once
//!   a Merkle proof shows it in a state root `neuron_settlement` has settled.
//! - **Rollup (`rollup_*`):** the relayer mints wrapped tokens for Solana deposits, in
//!   order; `rollup_withdraw` burns them and writes a permanent withdrawal record.
//!
//! Trust today: the rollup has one sequencer and no fraud proofs, so the state
//! roots (and which deposits get minted) are the sequencer's claims. Safety rails:
//! the settlement challenge window, admin invalidation, per-asset deposit caps and
//! a pause switch. See README.md.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji");

#[program]
pub mod neuron_bridge {
    use super::*;

    // ---------------- Solana side ----------------

    pub fn initialize(ctx: Context<Initialize>, chain_id: u64) -> Result<()> {
        initialize::handler(ctx, chain_id)
    }

    pub fn register_asset(ctx: Context<RegisterAsset>, deposit_cap: u64) -> Result<()> {
        register_asset::handler(ctx, deposit_cap)
    }

    pub fn set_deposit_cap(ctx: Context<SetDepositCap>, deposit_cap: u64) -> Result<()> {
        admin::set_deposit_cap_handler(ctx, deposit_cap)
    }

    pub fn set_paused(ctx: Context<BridgeAdmin>, paused: bool) -> Result<()> {
        admin::set_paused_handler(ctx, paused)
    }

    pub fn propose_admin(ctx: Context<BridgeAdmin>, new_admin: Pubkey) -> Result<()> {
        admin::propose_admin_handler(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        admin::accept_admin_handler(ctx)
    }

    pub fn deposit(ctx: Context<DepositTokens>, amount: u64, recipient: Pubkey) -> Result<()> {
        deposit::handler(ctx, amount, recipient)
    }

    pub fn finalize_withdrawal(ctx: Context<FinalizeWithdrawal>, args: WithdrawalProof) -> Result<()> {
        finalize_withdrawal::handler(ctx, args)
    }

    // ---------------- rollup side ----------------

    pub fn rollup_initialize(ctx: Context<RollupInitialize>, chain_id: u64, relayer: Pubkey) -> Result<()> {
        rollup::initialize_handler(ctx, chain_id, relayer)
    }

    pub fn rollup_set_relayer(ctx: Context<RollupAdmin>, relayer: Pubkey) -> Result<()> {
        rollup::set_relayer_handler(ctx, relayer)
    }

    pub fn rollup_relay_deposit(ctx: Context<RelayDeposit>, deposit: RelayedDeposit) -> Result<()> {
        rollup::relay_deposit_handler(ctx, deposit)
    }

    pub fn rollup_withdraw(ctx: Context<RollupWithdraw>, mint: Pubkey, amount: u64, recipient: Pubkey) -> Result<()> {
        rollup::withdraw_handler(ctx, mint, amount, recipient)
    }
}

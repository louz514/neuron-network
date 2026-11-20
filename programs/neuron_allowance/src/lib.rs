//! Neuron allowance: "give your AI an allowance".
//!
//! Each assistant gets a USDC vault it can spend from with its session key, but
//! only inside the owner's rules: a per-period limit, an ask-first threshold, an
//! optional payee allowlist and a Pause button. Anything outside the rules
//! becomes a spend request that the owner approves or cancels.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;
pub mod vault;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("2ijbmFkxMRdwUYygdGfRwWW82zn3jjVbmZPHHsQbgKuh");

#[program]
pub mod neuron_allowance {
    use super::*;

    /// Owner creates an allowance and its vault for one assistant.
    pub fn create_allowance(
        ctx: Context<CreateAllowance>,
        agent_id: [u8; 32],
        agent: Pubkey,
        rules: AllowanceRules,
    ) -> Result<()> {
        create_allowance::handler(ctx, agent_id, agent, rules)
    }

    pub fn update_rules(ctx: Context<OwnerOnly>, rules: AllowanceRules) -> Result<()> {
        owner::update_rules_handler(ctx, rules)
    }

    pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
        owner::set_agent_handler(ctx, agent)
    }

    /// The Pause button.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        owner::set_paused_handler(ctx, paused)
    }

    pub fn add_payee(ctx: Context<AddPayee>, payee: Pubkey) -> Result<()> {
        payees::add_payee_handler(ctx, payee)
    }

    pub fn remove_payee(ctx: Context<RemovePayee>) -> Result<()> {
        payees::remove_payee_handler(ctx)
    }

    /// Assistant pays within its rules.
    pub fn spend(ctx: Context<Spend>, amount: u64, memo: [u8; 32]) -> Result<()> {
        spend::handler(ctx, amount, memo)
    }

    /// Assistant asks the owner for a payment outside its rules.
    pub fn request_spend(ctx: Context<RequestSpend>, amount: u64, memo: [u8; 32]) -> Result<()> {
        request_spend::handler(ctx, amount, memo)
    }

    pub fn approve_request(ctx: Context<ApproveRequest>) -> Result<()> {
        approve_request::handler(ctx)
    }

    pub fn cancel_request(ctx: Context<CancelRequest>) -> Result<()> {
        cancel_request::handler(ctx)
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        withdraw::handler(ctx, amount)
    }

    /// Fire the assistant: return the balance and close everything.
    pub fn close_allowance(ctx: Context<CloseAllowance>) -> Result<()> {
        close_allowance::handler(ctx)
    }
}

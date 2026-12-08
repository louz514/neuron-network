//! Neuron allowance: "give your AI an allowance".
//!
//! Each assistant gets a USDC vault it can spend from with its session key, but
//! only inside the owner's rules: a per-period limit, an ask-first threshold, an
//! optional payee allowlist and a Pause button. Anything outside the rules
//! becomes a spend request that the owner approves or cancels.
//!
//! Two guards sit on top of the rules:
//! - An address made to look like a payee on the list is refused (`lookalike`).
//! - An owner can name a judge, a model on chain that reads each request outside the rules
//!   and answers approve, ask or block (`judge`). The program asks it and acts on the answer.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod judge;
pub mod lookalike;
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

    /// Owner names the judge (the default key: none) and the categories the assistant may
    /// ask it about.
    pub fn set_judge(ctx: Context<OwnerOnly>, judge: Pubkey, categories: u16) -> Result<()> {
        owner::set_judge_handler(ctx, judge, categories)
    }

    /// Assistant asks the judge about a payment outside its rules.
    pub fn ask_judge(
        ctx: Context<AskJudge>,
        amount: u64,
        memo: [u8; 32],
        category: u8,
        words: Vec<u16>,
    ) -> Result<()> {
        ask_judge::handler(ctx, amount, memo, category, words)
    }

    /// Anyone acts on the judge's answer once the model has written it.
    pub fn settle_judged(ctx: Context<SettleJudged>) -> Result<()> {
        settle_judged::handler(ctx)
    }

    /// Owner or assistant withdraws a request that is still with the judge.
    pub fn cancel_judged(ctx: Context<CancelJudged>) -> Result<()> {
        cancel_judged::handler(ctx)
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

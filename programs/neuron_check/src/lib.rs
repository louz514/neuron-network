//! Neuron check: a wallet's own rules, applied to the transactions it signs.
//!
//! Nothing can stand in front of an ordinary wallet's key. What a wallet app can do is put
//! this program's two instructions around every transaction before the owner signs it:
//! `begin` first, `end` last. `begin` writes down what the wallet holds. `end` compares, and
//! if the transaction broke one of the owner's rules (too much leaving, a token account
//! handed to someone else, a payment to a lookalike of a saved contact) it fails, and the
//! whole transaction fails with it. The money never moves into this program.
//!
//! It stops a transaction the owner was tricked into signing. It does not stop someone who
//! has the wallet's key: they can sign a transaction without the check. For that, the money
//! has to sit in a vault a program controls (`programs/neuron_allowance`).

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod marks;
pub mod state;
pub mod token;
pub mod txn;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("7ih4Mk7A2waGDDDCLMhBRVW3qv4pBqMybYzYiTfoXzsN");

#[program]
pub mod neuron_check {
    use super::*;

    /// Wallet makes its rules: who may change them, how long a period is, and how much SOL
    /// may leave in one.
    pub fn init_rules(
        ctx: Context<InitRules>,
        authority: Pubkey,
        period_seconds: i64,
        sol_limit: u64,
    ) -> Result<()> {
        rules::init_handler(ctx, authority, period_seconds, sol_limit)
    }

    /// Authority changes the period and the SOL limit.
    pub fn set_limits(
        ctx: Context<ChangeRules>,
        period_seconds: i64,
        sol_limit: u64,
    ) -> Result<()> {
        rules::set_limits_handler(ctx, period_seconds, sol_limit)
    }

    /// Authority sets how much of a token may leave in a period, or takes the token off the list.
    pub fn set_token_limit(
        ctx: Context<ChangeRules>,
        mint: Pubkey,
        limit: Option<u64>,
    ) -> Result<()> {
        rules::set_token_limit_handler(ctx, mint, limit)
    }

    /// Authority saves a contact. Addresses that look like it will be refused.
    pub fn add_contact(ctx: Context<ChangeRules>, contact: Pubkey) -> Result<()> {
        rules::add_contact_handler(ctx, contact)
    }

    /// Authority removes a contact.
    pub fn remove_contact(ctx: Context<ChangeRules>, contact: Pubkey) -> Result<()> {
        rules::remove_contact_handler(ctx, contact)
    }

    /// Authority hands the rules to another key.
    pub fn set_authority(ctx: Context<ChangeRules>, authority: Pubkey) -> Result<()> {
        rules::set_authority_handler(ctx, authority)
    }

    /// Authority closes the rules and gets the rent back.
    pub fn close_rules(ctx: Context<CloseRules>) -> Result<()> {
        rules::close_handler(ctx)
    }

    /// The check's first step, before everything else in the transaction.
    pub fn begin(ctx: Context<Begin>) -> Result<()> {
        begin::handler(ctx)
    }

    /// The check's last step. It fails, and the transaction with it, if a rule was broken.
    pub fn end(ctx: Context<End>) -> Result<()> {
        end::handler(ctx)
    }
}

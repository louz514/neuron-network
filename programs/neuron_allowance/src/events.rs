//! Events power the activity feed ("Booked flight, $274 · Verified").
//! They are emitted with `emit_cpi!` (self-CPI instruction data, authenticated by
//! the program's event-authority PDA), not logs: logs are capped per transaction,
//! so a log-padding transaction could otherwise hide a spend from indexers.
//! Read them from a transaction's inner instructions (sdk: `cpiEventsOf`).

use anchor_lang::prelude::*;

use crate::state::{Held, JudgeVerdict, Outcome};

#[event]
pub struct AllowanceCreated {
    pub allowance: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub agent_id: [u8; 32],
    pub mint: Pubkey,
    pub vault: Pubkey,
}

#[event]
pub struct RulesUpdated {
    pub allowance: Pubkey,
    pub period_limit: u64,
    pub period_seconds: i64,
    pub approval_threshold: u64,
    pub restrict_payees: bool,
}

#[event]
pub struct AgentChanged {
    pub allowance: Pubkey,
    pub old_agent: Pubkey,
    pub new_agent: Pubkey,
}

#[event]
pub struct PauseChanged {
    pub allowance: Pubkey,
    pub paused: bool,
}

#[event]
pub struct PayeeAdded {
    pub allowance: Pubkey,
    pub payee: Pubkey,
}

#[event]
pub struct PayeeRemoved {
    pub allowance: Pubkey,
    pub payee: Pubkey,
}

/// Emitted for every payment out of the vault, whether the assistant spent
/// within its rules (`request_id = None`) or the owner approved a request.
#[event]
pub struct Spent {
    pub allowance: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    /// Hash linking this payment to its off-chain receipt / purpose.
    pub memo: [u8; 32],
    pub request_id: Option<u64>,
    pub spent_in_period: u64,
    pub period_start: i64,
}

#[event]
pub struct SpendRequested {
    pub allowance: Pubkey,
    pub request_id: u64,
    pub destination: Pubkey,
    /// Wallet that owns `destination`: what the owner should be shown.
    pub destination_owner: Pubkey,
    pub amount: u64,
    pub memo: [u8; 32],
}

#[event]
pub struct RequestCancelled {
    pub allowance: Pubkey,
    pub request_id: u64,
    pub cancelled_by: Pubkey,
}

#[event]
pub struct Withdrawn {
    pub allowance: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
}

#[event]
pub struct AllowanceClosed {
    pub allowance: Pubkey,
    pub returned_amount: u64,
}

#[event]
pub struct JudgeChanged {
    pub allowance: Pubkey,
    /// The default key: no judge.
    pub judge: Pubkey,
    pub categories: u16,
}

/// The assistant asked the judge about a payment. `session` is where the judge works it
/// out, in the open: anyone can run its steps and read its answer.
#[event]
pub struct JudgeAsked {
    pub allowance: Pubkey,
    pub request_id: u64,
    pub session: Pubkey,
    pub judge: Pubkey,
    pub destination: Pubkey,
    pub destination_owner: Pubkey,
    pub amount: u64,
    pub memo: [u8; 32],
    /// The facts the judge was given: the amount piece (how the payment compares with the
    /// ask-first amount), whether the payee was on the list, and the category.
    pub amount_piece: u16,
    pub payee_known: bool,
    pub category: u8,
}

/// The judge answered and the request was settled.
#[event]
pub struct Judged {
    pub allowance: Pubkey,
    pub request_id: u64,
    pub session: Pubkey,
    pub verdict: JudgeVerdict,
    pub outcome: Outcome,
    pub held: Held,
}

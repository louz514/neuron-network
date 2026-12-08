use anchor_lang::prelude::*;

/// A wallet's rules were made or changed.
#[event]
pub struct RulesChanged {
    pub wallet: Pubkey,
    pub authority: Pubkey,
    pub period_seconds: i64,
    pub sol_limit: u64,
    pub tokens: u8,
    pub contacts: u8,
}

/// A transaction passed the check.
#[event]
pub struct Checked {
    pub wallet: Pubkey,
    /// Lamports that left the wallet in this transaction.
    pub sol_out: u64,
    /// How much has left this period, this transaction included.
    pub sol_spent: u64,
    /// Token accounts of the wallet the transaction could change.
    pub watched: u8,
    /// Tokens of which some left the wallet.
    pub tokens_out: u8,
}

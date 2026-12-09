use anchor_lang::prelude::*;

use crate::{
    constants::{MAX_CONTACTS, MAX_TOKENS, MAX_WATCHED},
    marks::MARK_LEN,
};

/// How much of one token may leave the wallet in a period.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenLimit {
    pub mint: Pubkey,
    /// In the token's smallest unit.
    pub limit: u64,
    pub spent: u64,
}

/// One of the wallet's token accounts as it was when the check began.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Watched {
    pub account: Pubkey,
    pub mint: Pubkey,
    /// Its tokens. For wrapped SOL, the lamports past its rent reserve.
    pub amount: u64,
    /// Who else could move tokens out (the default key: nobody), and how many.
    pub delegate: Pubkey,
    pub delegated: u64,
    /// Who else could close the account (the default key: nobody).
    pub close_authority: Pubkey,
}

/// A wallet's rules, and what one transaction looked like when its check began.
#[account]
#[derive(InitSpace)]
pub struct WalletRules {
    pub wallet: Pubkey,
    /// Who may change the rules: the wallet itself, or a second key kept apart from it.
    pub authority: Pubkey,
    pub period_seconds: i64,
    pub period_start: i64,
    /// Lamports that may leave the wallet in a period, and how many have.
    pub sol_limit: u64,
    pub sol_spent: u64,
    /// A token with no limit here can't leave the wallet in a checked transaction.
    #[max_len(MAX_TOKENS)]
    pub tokens: Vec<TokenLimit>,
    /// The marks of the wallet's saved contacts (see `marks`).
    #[max_len(MAX_CONTACTS)]
    pub contacts: Vec<[u8; MARK_LEN]>,
    /// True from `begin` to `end`, which are always in one transaction.
    pub open: bool,
    /// The SOL the wallet and its watched token accounts held when the check began.
    pub lamports_before: u64,
    #[max_len(MAX_WATCHED)]
    pub watched: Vec<Watched>,
    /// Transactions that have passed the check.
    pub passed: u64,
    pub bump: u8,
}

impl WalletRules {
    /// Starts a new period if the current one is over. A new period starts with nothing spent.
    pub fn roll_period(&mut self, now: i64) {
        if self.period_seconds <= 0 {
            return;
        }
        let elapsed = now.saturating_sub(self.period_start);
        if elapsed >= self.period_seconds {
            self.period_start = self.period_start.saturating_add(
                (elapsed / self.period_seconds).saturating_mul(self.period_seconds),
            );
            self.sol_spent = 0;
            for t in self.tokens.iter_mut() {
                t.spent = 0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> WalletRules {
        WalletRules {
            wallet: Pubkey::default(),
            authority: Pubkey::default(),
            period_seconds: 100,
            period_start: 1_000,
            sol_limit: 10,
            sol_spent: 7,
            tokens: vec![TokenLimit {
                mint: Pubkey::default(),
                limit: 50,
                spent: 20,
            }],
            contacts: vec![],
            open: false,
            lamports_before: 0,
            watched: vec![],
            passed: 0,
            bump: 0,
        }
    }

    #[test]
    fn a_period_keeps_what_was_spent_until_it_ends() {
        let mut r = rules();
        r.roll_period(1_099);
        assert_eq!(
            (r.period_start, r.sol_spent, r.tokens[0].spent),
            (1_000, 7, 20)
        );
        r.roll_period(1_100);
        assert_eq!(
            (r.period_start, r.sol_spent, r.tokens[0].spent),
            (1_100, 0, 0)
        );
    }

    #[test]
    fn a_long_gap_lands_on_the_period_now_is_in() {
        let mut r = rules();
        r.roll_period(1_350);
        assert_eq!(r.period_start, 1_300);
        // A clock that reads earlier than the start changes nothing.
        r.sol_spent = 3;
        r.roll_period(900);
        assert_eq!((r.period_start, r.sol_spent), (1_300, 3));
    }
}

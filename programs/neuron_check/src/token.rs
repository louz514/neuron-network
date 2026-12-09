//! Reading a token account's bytes, for the Token program and Token-2022.
//!
//! Only the part both programs share is read: who owns the tokens, how many there are, and
//! who else may move them or close the account.

use anchor_lang::prelude::*;

use crate::constants::{TOKEN_2022_PROGRAM, TOKEN_PROGRAM};

/// The length of a token account without extensions.
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// The length of a multisig account, which a Token-2022 token account never has.
const MULTISIG_LEN: usize = 355;
/// In a Token-2022 account with extensions, the byte after the base says what it is.
const ACCOUNT_TYPE_TOKEN: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenAccount {
    pub mint: Pubkey,
    /// The wallet the tokens belong to.
    pub owner: Pubkey,
    pub amount: u64,
    /// Wrapped SOL: the balance is the account's own lamports.
    pub native: bool,
    /// For wrapped SOL, the lamports kept for rent. The balance is the rest.
    pub native_reserve: u64,
    /// Who else may move tokens out, and how many.
    pub delegate: Option<Pubkey>,
    pub delegated_amount: u64,
    /// Who else may close the account.
    pub close_authority: Option<Pubkey>,
}

impl TokenAccount {
    /// Who can close the account, and so take all the SOL in it: its close authority, or else
    /// its owner.
    pub fn closer(&self) -> Pubkey {
        self.close_authority.unwrap_or(self.owner)
    }

    /// The tokens in the account, which holds `lamports`. For wrapped SOL that's every
    /// lamport past the rent reserve, synced or not: anyone can sync it.
    pub fn balance(&self, lamports: u64) -> u64 {
        if self.native {
            lamports.saturating_sub(self.native_reserve)
        } else {
            self.amount
        }
    }
}

fn key_at(data: &[u8], at: usize) -> Pubkey {
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&data[at..at + 32]);
    Pubkey::new_from_array(bytes)
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[at..at + 8]);
    u64::from_le_bytes(bytes)
}

/// An optional key: a four-byte flag, then the key.
fn optional_key_at(data: &[u8], at: usize) -> Option<Pubkey> {
    if data[at..at + 4] == [0, 0, 0, 0] {
        None
    } else {
        Some(key_at(data, at + 4))
    }
}

/// The token account in `data`, an account owned by `program`. `None` for anything else: an
/// account of another program, a mint, a multisig, or a token account that isn't set up.
pub fn read(program: &Pubkey, data: &[u8]) -> Option<TokenAccount> {
    let is_token_account = if *program == TOKEN_PROGRAM {
        data.len() == TOKEN_ACCOUNT_LEN
    } else if *program == TOKEN_2022_PROGRAM {
        data.len() == TOKEN_ACCOUNT_LEN
            || (data.len() > TOKEN_ACCOUNT_LEN
                && data.len() != MULTISIG_LEN
                && data[TOKEN_ACCOUNT_LEN] == ACCOUNT_TYPE_TOKEN)
    } else {
        false
    };
    // Byte 108 is the account's state: 0 until it is set up.
    if !is_token_account || data[108] == 0 {
        return None;
    }
    let native = data[109..113] != [0, 0, 0, 0];
    Some(TokenAccount {
        mint: key_at(data, 0),
        owner: key_at(data, 32),
        amount: u64_at(data, 64),
        native,
        native_reserve: if native { u64_at(data, 113) } else { 0 },
        delegate: optional_key_at(data, 72),
        delegated_amount: u64_at(data, 121),
        close_authority: optional_key_at(data, 129),
    })
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A token account's bytes.
    pub fn bytes(t: &TokenAccount) -> Vec<u8> {
        let mut d = vec![0u8; TOKEN_ACCOUNT_LEN];
        d[..32].copy_from_slice(t.mint.as_ref());
        d[32..64].copy_from_slice(t.owner.as_ref());
        d[64..72].copy_from_slice(&t.amount.to_le_bytes());
        if let Some(k) = t.delegate {
            d[72] = 1;
            d[76..108].copy_from_slice(k.as_ref());
        }
        d[108] = 1;
        if t.native {
            d[109] = 1;
            d[113..121].copy_from_slice(&t.native_reserve.to_le_bytes());
        }
        d[121..129].copy_from_slice(&t.delegated_amount.to_le_bytes());
        if let Some(k) = t.close_authority {
            d[129] = 1;
            d[133..165].copy_from_slice(k.as_ref());
        }
        d
    }

    fn sample() -> TokenAccount {
        TokenAccount {
            mint: Pubkey::new_from_array([1; 32]),
            owner: Pubkey::new_from_array([2; 32]),
            amount: 1_234_567,
            native: false,
            native_reserve: 0,
            delegate: Some(Pubkey::new_from_array([3; 32])),
            delegated_amount: 99,
            close_authority: Some(Pubkey::new_from_array([4; 32])),
        }
    }

    #[test]
    fn reads_what_was_written() {
        let t = sample();
        assert_eq!(read(&TOKEN_PROGRAM, &bytes(&t)), Some(t));
        let plain = TokenAccount {
            delegate: None,
            delegated_amount: 0,
            close_authority: None,
            ..t
        };
        assert_eq!(read(&TOKEN_2022_PROGRAM, &bytes(&plain)), Some(plain));
        let wrapped = TokenAccount {
            native: true,
            native_reserve: 2_039_280,
            ..plain
        };
        assert_eq!(read(&TOKEN_PROGRAM, &bytes(&wrapped)), Some(wrapped));
    }

    #[test]
    fn wrapped_sol_is_every_lamport_past_the_reserve() {
        let t = sample();
        assert_eq!(t.balance(9_999_999), t.amount);
        let wrapped = TokenAccount {
            native: true,
            amount: 5,
            native_reserve: 2_039_280,
            ..t
        };
        // Lamports sent in but not synced yet count too.
        assert_eq!(wrapped.balance(2_039_280 + 700), 700);
        assert_eq!(wrapped.balance(1_000), 0);
    }

    #[test]
    fn the_closer_is_the_close_authority_or_else_the_owner() {
        let t = sample();
        assert_eq!(t.closer(), Pubkey::new_from_array([4; 32]));
        let no_closer = TokenAccount {
            close_authority: None,
            ..t
        };
        assert_eq!(no_closer.closer(), t.owner);
    }

    #[test]
    fn only_token_accounts_are_read() {
        let d = bytes(&sample());
        // Another program's account, a mint (82 bytes), a multisig, an account not set up.
        assert_eq!(read(&Pubkey::new_from_array([9; 32]), &d), None);
        assert_eq!(read(&TOKEN_PROGRAM, &d[..82]), None);
        assert_eq!(read(&TOKEN_PROGRAM, &vec![1u8; MULTISIG_LEN]), None);
        let mut unset = d.clone();
        unset[108] = 0;
        assert_eq!(read(&TOKEN_PROGRAM, &unset), None);
        assert_eq!(read(&TOKEN_PROGRAM, &[]), None);

        // Token-2022 with extensions: a token account says so in the byte after the base.
        let mut extended = d.clone();
        extended.extend_from_slice(&[ACCOUNT_TYPE_TOKEN, 0, 0, 0, 0]);
        assert_eq!(read(&TOKEN_2022_PROGRAM, &extended), Some(sample()));
        assert_eq!(read(&TOKEN_PROGRAM, &extended), None);
        let mut mint = extended.clone();
        mint[TOKEN_ACCOUNT_LEN] = 1;
        assert_eq!(read(&TOKEN_2022_PROGRAM, &mint), None);
    }
}

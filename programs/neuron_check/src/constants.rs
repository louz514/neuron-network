use anchor_lang::prelude::*;

pub const RULES_SEED: &[u8] = b"rules";

/// Tokens a wallet can set a limit for.
pub const MAX_TOKENS: u32 = 8;
/// Contacts a wallet can save.
pub const MAX_CONTACTS: u32 = 32;
/// Token accounts of the wallet that one transaction can change.
pub const MAX_WATCHED: u32 = 12;

pub const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const COMPUTE_BUDGET_PROGRAM: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");
/// Wrapped SOL, in the Token program and in Token-2022.
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const NATIVE_MINT_2022: Pubkey = pubkey!("9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP");
pub const INSTRUCTIONS_SYSVAR: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

use anchor_lang::prelude::*;

/// PDA seed for an assistant's allowance: [ALLOWANCE_SEED, owner, agent_id].
#[constant]
pub const ALLOWANCE_SEED: &[u8] = b"allowance";

/// PDA seed for an allowlisted payee: [PAYEE_SEED, allowance, payee_wallet].
#[constant]
pub const PAYEE_SEED: &[u8] = b"payee";

/// PDA seed for a pending spend request: [REQUEST_SEED, allowance, request_id (u64 LE)].
#[constant]
pub const REQUEST_SEED: &[u8] = b"request";

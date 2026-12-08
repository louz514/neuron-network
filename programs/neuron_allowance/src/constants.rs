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

/// Cap on open spend requests, so a looping or compromised agent can't pile up
/// rent-locked accounts the owner has to cancel one by one.
#[constant]
pub const MAX_PENDING_REQUESTS: u32 = 16;

/// Cap on the payee list. Each payee has a mark in the allowance account, used to catch
/// addresses made to look like it (see `lookalike`).
#[constant]
pub const MAX_PAYEES: u32 = 32;

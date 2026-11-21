use anchor_lang::prelude::*;

// ---- Solana side ----

#[event]
pub struct BridgeInitialized {
    pub bridge: Pubkey,
    pub chain_id: u64,
    pub admin: Pubkey,
    pub rollup: Pubkey,
}

#[event]
pub struct AssetRegistered {
    pub bridge: Pubkey,
    pub asset: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub decimals: u8,
    pub deposit_cap: u64,
}

#[event]
pub struct DepositCapChanged {
    pub asset: Pubkey,
    pub deposit_cap: u64,
}

#[event]
pub struct PauseChanged {
    pub bridge: Pubkey,
    pub paused: bool,
}

#[event]
pub struct AdminProposed {
    pub bridge: Pubkey,
    pub proposed_admin: Pubkey,
}

#[event]
pub struct AdminChanged {
    pub bridge: Pubkey,
    pub old_admin: Pubkey,
    pub new_admin: Pubkey,
}

/// Tokens locked on Solana, to be minted on the rollup.
#[event]
pub struct Deposited {
    pub bridge: Pubkey,
    pub index: u64,
    pub depositor: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub chain: [u8; 32],
}

/// A rollup withdrawal, proven against a settled state root and paid on Solana.
#[event]
pub struct WithdrawalFinalized {
    pub bridge: Pubkey,
    pub index: u64,
    pub withdrawal_hash: [u8; 32],
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub checkpoint_slot: u64,
}

// ---- rollup side ----

#[event]
pub struct RollupBridgeInitialized {
    pub rollup_bridge: Pubkey,
    pub chain_id: u64,
    pub admin: Pubkey,
    pub relayer: Pubkey,
}

#[event]
pub struct RelayerChanged {
    pub rollup_bridge: Pubkey,
    pub old_relayer: Pubkey,
    pub new_relayer: Pubkey,
}

/// A Solana deposit, minted as wrapped tokens on the rollup.
#[event]
pub struct DepositRelayed {
    pub rollup_bridge: Pubkey,
    pub index: u64,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub wrapped_mint: Pubkey,
    pub amount: u64,
    pub chain: [u8; 32],
}

/// Wrapped tokens burned on the rollup, payable on Solana once a checkpoint
/// containing the withdrawal has settled.
#[event]
pub struct WithdrawalRequested {
    pub rollup_bridge: Pubkey,
    pub withdrawal: Pubkey,
    pub index: u64,
    pub sender: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub slot: u64,
}

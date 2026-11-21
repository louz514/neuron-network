use anchor_lang::prelude::*;

// Order matters: clients and the node match on these codes (6000, 6001, ...).
// Append new errors at the end.
#[error_code]
pub enum BridgeError {
    #[msg("The bridge is paused by the admin")]
    Paused,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("This deposit would take the vault past the asset's deposit cap")]
    DepositCapExceeded,
    #[msg("Only the program's upgrade authority can initialize a bridge")]
    NotUpgradeAuthority,
    #[msg("Signer is not the proposed admin")]
    NotPendingAdmin,
    #[msg("Recipient must not be the default address")]
    InvalidRecipient,
    #[msg("Merkle proof is longer than a state root tree can be")]
    ProofTooLong,
    #[msg("Proof does not show this withdrawal in that state root")]
    InvalidProof,
    #[msg("withdrawal_hash does not match the withdrawal")]
    WrongWithdrawalHash,
    #[msg("Only the relayer can relay deposits")]
    NotRelayer,
    #[msg("Deposits must be relayed in order")]
    DepositOutOfOrder,
    #[msg("The deposit's chain value does not match the rollup's deposit chain")]
    DepositChainMismatch,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("rollup is not the settlement state this bridge trusts")]
    WrongRollup,
}

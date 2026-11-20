use anchor_lang::prelude::*;

#[error_code]
pub enum NeuronError {
    #[msg("This assistant is paused")]
    Paused,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Amount is above the ask-first threshold; create a spend request instead")]
    NeedsApproval,
    #[msg("Spend would exceed this period's allowance; create a spend request instead")]
    OverPeriodLimit,
    #[msg("Payee is not on this allowance's allowlist")]
    PayeeNotAllowed,
    #[msg("Period length must be greater than zero seconds")]
    InvalidPeriod,
    #[msg("Token account mint does not match the allowance mint")]
    MintMismatch,
    #[msg("The vault cannot pay itself")]
    DestinationIsVault,
    #[msg("Only the owner or the assistant can cancel a spend request")]
    Unauthorized,
    #[msg("Resolve pending spend requests before closing the allowance")]
    PendingRequests,
    #[msg("Remove all allowlisted payees before closing the allowance")]
    PayeesRemaining,
    #[msg("Arithmetic overflow")]
    Overflow,
}

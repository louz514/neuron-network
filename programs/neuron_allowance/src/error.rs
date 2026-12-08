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
    // Appended (keep existing codes stable).
    #[msg(
        "Only classic SPL Token mints are supported (Token-2022 extensions could bypass the rules)"
    )]
    UnsupportedMint,
    #[msg("The destination token account changed owner since the request was made")]
    DestinationOwnerChanged,
    #[msg(
        "This request was made by a session key that has since been replaced; cancel it instead"
    )]
    StaleRequest,
    #[msg("Too many pending spend requests; approve or cancel some first")]
    TooManyPendingRequests,
    #[msg("This address begins or ends like a payee on the list but isn't that payee; the owner can add it to the list")]
    LookalikePayee,
    #[msg("The payee list is full")]
    TooManyPayees,
    #[msg("This allowance has no judge; create a spend request instead")]
    NoJudge,
    #[msg("This allowance has a judge; ask it instead of creating a spend request")]
    JudgeRequired,
    #[msg("This is not the allowance's judge")]
    WrongJudge,
    #[msg("The judge account is not a locked model that can read a payment request")]
    NotAJudge,
    #[msg("The owner hasn't allowed this category")]
    CategoryNotAllowed,
    #[msg("The reason is too long or has a piece that isn't a word")]
    BadReason,
    #[msg("This session was not started by this allowance for this request")]
    WrongSession,
    #[msg("The judge hasn't answered yet; run more steps")]
    VerdictNotReady,
    #[msg("This request is still with the judge; settle it or cancel it there")]
    StillJudging,
    #[msg("This request is not with the judge")]
    NotJudging,
}

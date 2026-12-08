use anchor_lang::prelude::*;

#[error_code]
pub enum CheckError {
    #[msg("The check has to come before everything else in the transaction")]
    NotFirst,
    #[msg("The transaction has to finish with the check's closing step for this wallet")]
    NoEnd,
    #[msg("The check's closing step has to be the last instruction")]
    NotLast,
    #[msg("The check can't be called by another program")]
    NotTopLevel,
    #[msg("This transaction is already being checked")]
    AlreadyBegun,
    #[msg("The check's closing step has nothing to close: the check never began")]
    NotBegun,
    #[msg("A checked transaction can't use this program for anything else, and rules can't change inside one")]
    RulesLocked,
    #[msg("An account this transaction can change wasn't shown to the check")]
    AccountNotListed,
    #[msg("This transaction can change more of the wallet's token accounts than one check covers")]
    TooManyAccounts,
    #[msg("This transaction would hand control of the wallet or one of its token accounts to someone else")]
    ControlHandedOver,
    #[msg("This transaction would let someone else spend from one of the wallet's token accounts")]
    DelegateAdded,
    #[msg("More would leave the wallet than its limit for this period allows")]
    OverLimit,
    #[msg("A token would leave the wallet that has no limit set")]
    NoLimitForToken,
    #[msg("An address in this transaction looks like one of the wallet's contacts and isn't that contact")]
    LookalikeContact,
    #[msg("The contact list is full")]
    TooManyContacts,
    #[msg("The token list is full")]
    TooManyTokens,
    #[msg("Period length must be greater than zero seconds")]
    InvalidPeriod,
    #[msg("Arithmetic overflow")]
    Overflow,
}

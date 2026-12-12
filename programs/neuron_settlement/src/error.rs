use anchor_lang::prelude::*;

// Order matters: the sequencer node matches on these codes (6000, 6001, ...).
// Append new errors at the end.
#[error_code]
pub enum SettlementError {
    #[msg("Checkpoints are paused by the admin")]
    Paused,
    #[msg("Checkpoint slot must be greater than the latest checkpoint's slot")]
    SlotNotIncreasing,
    #[msg("prev_blockhash does not match the latest checkpoint's blockhash")]
    WrongParent,
    #[msg("No valid recent checkpoint has that slot and state root")]
    UnknownCheckpoint,
    #[msg("Checkpoint slot is too far ahead of the latest checkpoint")]
    SlotGapTooLarge,
    #[msg("That checkpoint is still inside its challenge window")]
    ChallengeWindowOpen,
    #[msg("Only the program's upgrade authority can initialize a rollup")]
    NotUpgradeAuthority,
    #[msg("Signer is not the proposed admin")]
    NotPendingAdmin,
    #[msg("Challenge period must be zero or positive")]
    InvalidChallengePeriod,
    #[msg("Rewinding requires checkpoints to be paused first")]
    MustBePaused,
    #[msg("The latest checkpoint was invalidated: rewind before posting on top of it")]
    LatestInvalidated,
    #[msg("That checkpoint was invalidated: rewind to the one before it and post it again")]
    InvalidatedCheckpoint,
}

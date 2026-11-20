use anchor_lang::prelude::*;

#[error_code]
pub enum ReceiptsError {
    #[msg("A batch must contain at least one receipt")]
    EmptyBatch,
    #[msg("Batch time range is invalid (first_at must be <= last_at)")]
    InvalidTimeRange,
    #[msg("That batch is no longer among the recent on-chain roots; verify it off-chain against the hash chain")]
    BatchNotRecent,
    #[msg("Merkle proof does not match the batch root")]
    InvalidProof,
    #[msg("Arithmetic overflow")]
    Overflow,
}

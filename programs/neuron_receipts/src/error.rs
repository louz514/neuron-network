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
    // Appended (keep existing codes stable).
    #[msg("expected_batch_index does not match the log's next batch index (already posted, or another poster got there first)")]
    UnexpectedBatchIndex,
}

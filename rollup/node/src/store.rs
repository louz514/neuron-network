//! Append-only block log: `data_dir/blocks.jsonl`, one block per line.
//!
//! Each line holds everything needed to re-execute the block (slot, timestamp, the
//! transactions as base64 bincode) plus what it produced (blockhash, state root,
//! per-transaction outcomes), so `replay` can check every block. Only transactions
//! that landed are recorded: one rejected before execution changed nothing (and
//! paid nothing), so it isn't part of the block. Replay still re-checks every
//! recorded transaction's signatures and limits.

use {
    crate::util::{b64, unb64},
    anyhow::{anyhow, bail, Context, Result},
    neuron_sequencer::{Block, TxOutcome},
    serde::{Deserialize, Serialize},
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{
        fs::{File, OpenOptions},
        io::{BufRead, BufReader, Write},
        path::{Path, PathBuf},
    },
};

pub const BLOCKS_FILE: &str = "blocks.jsonl";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BlockRecord {
    pub slot: u64,
    pub unix_timestamp: i64,
    pub parent_blockhash: String,
    pub blockhash: String,
    /// Hex.
    pub state_root: String,
    /// The transactions that landed, in block order.
    pub transactions: Vec<TxRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TxRecord {
    pub signature: String,
    /// The transaction as submitted: bincode, base64.
    pub tx: String,
    /// Always true in logs written by this version (rejected transactions are not
    /// recorded); false would be a transaction rejected before execution.
    pub processed: bool,
    /// Solana's JSON form of the error, e.g. `{"InstructionError":[0,{"Custom":1}]}`.
    pub err: Option<TransactionError>,
    pub fee: u64,
    pub compute_units: u64,
    pub logs: Vec<String>,
    pub pre_balances: Vec<u64>,
    pub post_balances: Vec<u64>,
}

impl BlockRecord {
    /// The record of `block`, produced from `txs`: the transactions that landed.
    pub fn new(block: &Block, txs: &[Transaction]) -> Self {
        BlockRecord {
            slot: block.slot,
            unix_timestamp: block.unix_timestamp,
            parent_blockhash: block.parent_blockhash.to_string(),
            blockhash: block.blockhash.to_string(),
            state_root: hex::encode(block.state_root),
            transactions: txs
                .iter()
                .zip(&block.transactions)
                .filter(|(_, outcome)| outcome.processed)
                .map(|(tx, outcome)| TxRecord::new(tx, outcome))
                .collect(),
        }
    }

    pub fn decode_transactions(&self) -> Result<Vec<Transaction>> {
        self.transactions
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let bytes = unb64(&t.tx).map_err(|e| anyhow!("slot {} tx {i}: bad base64: {e}", self.slot))?;
                bincode::deserialize(&bytes).map_err(|e| anyhow!("slot {} tx {i}: bad transaction: {e}", self.slot))
            })
            .collect()
    }
}

impl TxRecord {
    pub fn new(tx: &Transaction, outcome: &TxOutcome) -> Self {
        TxRecord {
            signature: outcome.signature.to_string(),
            tx: b64(&bincode::serialize(tx).expect("transaction serializes")),
            processed: outcome.processed,
            err: outcome.status.clone().err(),
            fee: outcome.fee,
            compute_units: outcome.compute_units,
            logs: outcome.logs.clone(),
            pre_balances: outcome.pre_balances.clone(),
            post_balances: outcome.post_balances.clone(),
        }
    }
}

pub fn blocks_path(data_dir: &Path) -> PathBuf {
    data_dir.join(BLOCKS_FILE)
}

pub struct LoadedBlocks {
    pub blocks: Vec<BlockRecord>,
    /// Byte length of the well-formed prefix.
    pub valid_len: u64,
    /// An incomplete last line (a crash mid-append): its parse error.
    pub torn_tail: Option<String>,
}

/// What `for_each_block` found besides the blocks.
pub struct ScannedLog {
    /// Byte length of the well-formed prefix.
    pub valid_len: u64,
    /// An incomplete last line (a crash mid-append): its parse error.
    pub torn_tail: Option<String>,
    pub blocks: usize,
}

/// Read every block into memory (tests and tools; replay streams with `for_each_block`).
pub fn read_blocks(data_dir: &Path) -> Result<LoadedBlocks> {
    let mut blocks = Vec::new();
    let scanned = for_each_block(data_dir, |record| {
        blocks.push(record);
        Ok(())
    })?;
    Ok(LoadedBlocks { blocks, valid_len: scanned.valid_len, torn_tail: scanned.torn_tail })
}

/// Stream the log, one block at a time, in order. A malformed line is an error,
/// except an unterminated last line, which is what an interrupted append leaves
/// behind. An error from `f` stops the scan and is returned.
pub fn for_each_block(data_dir: &Path, mut f: impl FnMut(BlockRecord) -> Result<()>) -> Result<ScannedLog> {
    let path = blocks_path(data_dir);
    let mut scanned = ScannedLog { valid_len: 0, torn_tail: None, blocks: 0 };
    let file = match File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(scanned),
        Err(e) => return Err(e).with_context(|| format!("opening {}", path.display())),
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut line_no = 0;
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        line_no += 1;
        let terminated = line.last() == Some(&b'\n');
        match serde_json::from_slice::<BlockRecord>(&line) {
            Ok(record) if terminated => {
                f(record)?;
                scanned.valid_len += n as u64;
                scanned.blocks += 1;
            }
            Ok(_) => {
                scanned.torn_tail = Some("last line is not newline-terminated".into());
                break;
            }
            Err(e) if !terminated => {
                scanned.torn_tail = Some(e.to_string());
                break;
            }
            Err(e) => bail!("{} line {line_no}: {e}", path.display()),
        }
    }
    Ok(scanned)
}

pub struct BlockLog {
    file: File,
}

impl BlockLog {
    /// Open for appending, first cutting the file back to `valid_len` (drops a torn tail).
    pub fn open(data_dir: &Path, valid_len: u64) -> Result<Self> {
        let path = blocks_path(data_dir);
        let created = !path.exists();
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .with_context(|| format!("opening {}", path.display()))?;
        if file.metadata()?.len() != valid_len {
            file.set_len(valid_len)?;
            file.sync_all()?;
        }
        if created {
            // Make the new file's directory entry durable too.
            crate::genesis::sync_dir(data_dir)?;
        }
        Ok(BlockLog { file })
    }

    /// Append one block and fsync before returning.
    pub fn append(&mut self, record: &BlockRecord) -> Result<()> {
        let mut line = serde_json::to_vec(record)?;
        line.push(b'\n');
        self.file.write_all(&line)?;
        self.file.sync_data()?;
        Ok(())
    }
}

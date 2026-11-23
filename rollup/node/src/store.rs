//! The block log: `data_dir/blocks.jsonl`, one block per line, appended and fsynced as each
//! block is made.
//!
//! Each line holds everything needed to re-execute the block (slot, timestamp, the
//! transactions as base64 bincode) plus what it produced (blockhash, state root,
//! per-transaction outcomes), so `replay` can check every block. Only transactions
//! that landed are recorded: one rejected before execution changed nothing (and
//! paid nothing), so it isn't part of the block. Replay still re-checks every
//! recorded transaction's signatures and limits.
//!
//! With snapshots on (`StorageOptions`), the log rolls over at each snapshot: `blocks.jsonl`
//! moves to `data_dir/blocks/blocks-<first>-<last>.jsonl`, which is later gzipped in place
//! (`.jsonl.gz`), and a new `blocks.jsonl` starts. Together, the archives and the active log
//! are the chain's history in order; old archives can be deleted to bound the disk, once a
//! snapshot covers them.

use {
    crate::util::{b64, unb64},
    anyhow::{anyhow, bail, Context, Result},
    flate2::{read::GzDecoder, write::GzEncoder, Compression},
    neuron_sequencer::{Block, ReturnData, TxOutcome},
    serde::{Deserialize, Serialize},
    solana_clock::Slot,
    solana_message::{compiled_instruction::CompiledInstruction, inner_instruction::InnerInstruction},
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{
        fs::{File, OpenOptions},
        io::{BufRead, BufReader, Read, Write},
        path::{Path, PathBuf},
        str::FromStr,
    },
};

pub const BLOCKS_FILE: &str = "blocks.jsonl";
pub const ARCHIVE_DIR: &str = "blocks";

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
    /// What the transaction returned (absent: nothing, and in logs written before it was
    /// recorded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_data: Option<ReturnDataRecord>,
    /// The instructions it invoked by CPI, for each top-level instruction that made any
    /// (absent: none, and in logs written before they were recorded).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inner_instructions: Vec<InnerInstructionsRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReturnDataRecord {
    pub program_id: String,
    /// Base64.
    pub data: String,
}

/// The CPIs made by top-level instruction `index`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InnerInstructionsRecord {
    pub index: u8,
    pub instructions: Vec<InnerInstructionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InnerInstructionRecord {
    pub program_id_index: u8,
    pub accounts: Vec<u8>,
    /// Base64.
    pub data: String,
    pub stack_height: u8,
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
            return_data: outcome
                .return_data
                .as_ref()
                .map(|r| ReturnDataRecord { program_id: r.program_id.to_string(), data: b64(&r.data) }),
            inner_instructions: outcome
                .inner_instructions
                .iter()
                .enumerate()
                .filter(|(_, ixs)| !ixs.is_empty())
                .map(|(index, ixs)| InnerInstructionsRecord {
                    index: index as u8,
                    instructions: ixs
                        .iter()
                        .map(|inner| InnerInstructionRecord {
                            program_id_index: inner.instruction.program_id_index,
                            accounts: inner.instruction.accounts.clone(),
                            data: b64(&inner.instruction.data),
                            stack_height: inner.stack_height,
                        })
                        .collect(),
                })
                .collect(),
        }
    }

    /// The outcome this record was made from (for rebuilding history without re-executing).
    pub fn outcome(&self) -> Result<TxOutcome> {
        let signature = Signature::from_str(&self.signature).map_err(|e| anyhow!("signature {}: {e}", self.signature))?;
        let return_data = match &self.return_data {
            Some(r) => Some(ReturnData {
                program_id: Pubkey::from_str(&r.program_id).map_err(|e| anyhow!("return data program {}: {e}", r.program_id))?,
                data: unb64(&r.data)?,
            }),
            None => None,
        };
        let mut inner_instructions: Vec<Vec<InnerInstruction>> = Vec::new();
        for group in &self.inner_instructions {
            let at = group.index as usize;
            if inner_instructions.len() <= at {
                inner_instructions.resize(at + 1, Vec::new());
            }
            for ix in &group.instructions {
                inner_instructions[at].push(InnerInstruction {
                    instruction: CompiledInstruction {
                        program_id_index: ix.program_id_index,
                        accounts: ix.accounts.clone(),
                        data: unb64(&ix.data)?,
                    },
                    stack_height: ix.stack_height,
                });
            }
        }
        Ok(TxOutcome {
            signature,
            status: match &self.err {
                Some(e) => Err(e.clone()),
                None => Ok(()),
            },
            logs: self.logs.clone(),
            compute_units: self.compute_units,
            fee: self.fee,
            processed: self.processed,
            pre_balances: self.pre_balances.clone(),
            post_balances: self.post_balances.clone(),
            return_data,
            inner_instructions,
        })
    }
}

pub fn blocks_path(data_dir: &Path) -> PathBuf {
    data_dir.join(BLOCKS_FILE)
}

pub fn archive_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(ARCHIVE_DIR)
}

pub struct LoadedBlocks {
    pub blocks: Vec<BlockRecord>,
    /// Byte length of the active log's well-formed prefix.
    pub valid_len: u64,
    /// An incomplete last line (a crash mid-append): its parse error.
    pub torn_tail: Option<String>,
}

/// What a scan of the log found besides the blocks.
#[derive(Debug, Default)]
pub struct ScannedLog {
    /// Byte length of the active log's well-formed prefix.
    pub valid_len: u64,
    /// An incomplete last line of the active log (a crash mid-append): its parse error.
    pub torn_tail: Option<String>,
    /// Blocks handed to the callback.
    pub blocks: usize,
    /// The first and last slot in the active log (`blocks.jsonl`), if it has any blocks.
    pub active_first: Option<Slot>,
    pub active_last: Option<Slot>,
}

/// Read every block into memory, archives first (tests and tools; replay streams).
pub fn read_blocks(data_dir: &Path) -> Result<LoadedBlocks> {
    let mut blocks = Vec::new();
    let scanned = for_each_block(data_dir, |record| {
        blocks.push(record);
        Ok(())
    })?;
    Ok(LoadedBlocks { blocks, valid_len: scanned.valid_len, torn_tail: scanned.torn_tail })
}

/// Stream every block in order: the archives, then the active log. A malformed line is an
/// error, except an unterminated last line of the active log, which is what an interrupted
/// append leaves behind. An error from `f` stops the scan and is returned.
pub fn for_each_block(data_dir: &Path, f: impl FnMut(BlockRecord) -> Result<()>) -> Result<ScannedLog> {
    for_each_block_after(data_dir, 0, f)
}

/// `for_each_block`, only for blocks after `after`: archives that end at or before it aren't
/// read at all.
pub fn for_each_block_after(data_dir: &Path, after: Slot, mut f: impl FnMut(BlockRecord) -> Result<()>) -> Result<ScannedLog> {
    let mut scanned = ScannedLog::default();
    for archive in list_archives(data_dir)? {
        if archive.last <= after {
            continue;
        }
        archive.for_each(|record| {
            if record.slot > after {
                scanned.blocks += 1;
                f(record)?;
            }
            Ok(())
        })?;
    }
    let path = blocks_path(data_dir);
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(scanned),
        Err(e) => return Err(e).with_context(|| format!("opening {}", path.display())),
    };
    let lines = read_lines(BufReader::new(file), &path, true, |record| {
        scanned.active_first.get_or_insert(record.slot);
        scanned.active_last = Some(record.slot);
        if record.slot > after {
            scanned.blocks += 1;
            f(record)?;
        }
        Ok(())
    })?;
    scanned.valid_len = lines.valid_len;
    scanned.torn_tail = lines.torn_tail;
    Ok(scanned)
}

struct Lines {
    valid_len: u64,
    torn_tail: Option<String>,
}

/// Parse a log line by line. With `allow_torn`, an unterminated last line ends the scan
/// (reported, not an error); otherwise every line must be whole.
fn read_lines(mut reader: impl BufRead, path: &Path, allow_torn: bool, mut f: impl FnMut(BlockRecord) -> Result<()>) -> Result<Lines> {
    let mut out = Lines { valid_len: 0, torn_tail: None };
    let mut line = Vec::new();
    let mut line_no = 0;
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).with_context(|| format!("reading {}", path.display()))?;
        if n == 0 {
            break;
        }
        line_no += 1;
        let terminated = line.last() == Some(&b'\n');
        match serde_json::from_slice::<BlockRecord>(&line) {
            Ok(record) if terminated => {
                f(record)?;
                out.valid_len += n as u64;
            }
            Ok(_) if allow_torn => {
                out.torn_tail = Some("last line is not newline-terminated".into());
                break;
            }
            Err(e) if !terminated && allow_torn => {
                out.torn_tail = Some(e.to_string());
                break;
            }
            Ok(_) => bail!("{} line {line_no}: not newline-terminated", path.display()),
            Err(e) => bail!("{} line {line_no}: {e}", path.display()),
        }
    }
    Ok(out)
}

/// One rolled-over part of the log: blocks `first..=last`, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Archive {
    pub first: Slot,
    pub last: Slot,
    pub path: PathBuf,
    /// Gzipped (`.jsonl.gz`).
    pub compressed: bool,
}

impl Archive {
    fn name(first: Slot, last: Slot, compressed: bool) -> String {
        format!("blocks-{first:012}-{last:012}.jsonl{}", if compressed { ".gz" } else { "" })
    }

    fn parse(path: PathBuf) -> Option<Archive> {
        let name = path.file_name()?.to_str()?;
        let (stem, compressed) = match name.strip_suffix(".jsonl.gz") {
            Some(stem) => (stem, true),
            None => (name.strip_suffix(".jsonl")?, false),
        };
        let (first, last) = stem.strip_prefix("blocks-")?.split_once('-')?;
        let (first, last) = (first.parse().ok()?, last.parse().ok()?);
        (first <= last).then_some(Archive { first, last, path, compressed })
    }

    pub fn bytes(&self) -> u64 {
        std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0)
    }

    /// Stream its blocks. Every line must be whole: an archive was a finished log.
    pub fn for_each(&self, f: impl FnMut(BlockRecord) -> Result<()>) -> Result<()> {
        let file = File::open(&self.path).with_context(|| format!("opening {}", self.path.display()))?;
        if self.compressed {
            read_lines(BufReader::new(GzDecoder::new(file)), &self.path, false, f)?;
        } else {
            read_lines(BufReader::new(file), &self.path, false, f)?;
        }
        Ok(())
    }

    /// Gzip it in place: write `.jsonl.gz` beside it (through a `.tmp` file, fsynced, then
    /// renamed, so a `.jsonl.gz` is always whole), then remove the `.jsonl`.
    pub fn compress(&self) -> Result<Archive> {
        if self.compressed {
            return Ok(self.clone());
        }
        let dir = self.path.parent().context("an archive has a directory")?;
        let target = dir.join(Self::name(self.first, self.last, true));
        let tmp = target.with_extension("gz.tmp");
        {
            let mut input = File::open(&self.path).with_context(|| format!("opening {}", self.path.display()))?;
            let out = File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
            let mut gz = GzEncoder::new(out, Compression::new(3));
            let mut buf = vec![0u8; 1 << 20];
            loop {
                let n = input.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                gz.write_all(&buf[..n])?;
            }
            gz.finish()?.sync_all()?;
        }
        std::fs::rename(&tmp, &target)?;
        crate::genesis::sync_dir(dir)?;
        std::fs::remove_file(&self.path)?;
        Ok(Archive { first: self.first, last: self.last, path: target, compressed: true })
    }
}

/// The archives, oldest first. When a range is there twice (compressing was interrupted
/// after the `.jsonl.gz` was complete), the compressed one counts.
pub fn list_archives(data_dir: &Path) -> Result<Vec<Archive>> {
    let dir = archive_dir(data_dir);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("reading {}", dir.display())),
    };
    let mut archives: Vec<Archive> = Vec::new();
    for entry in entries {
        if let Some(a) = Archive::parse(entry?.path()) {
            archives.push(a);
        }
    }
    archives.sort_by_key(|a| (a.first, !a.compressed));
    archives.dedup_by_key(|a| (a.first, a.last));
    for pair in archives.windows(2) {
        if pair[1].first <= pair[0].last {
            bail!("block archives overlap: {} and {}", pair[0].path.display(), pair[1].path.display());
        }
    }
    Ok(archives)
}

/// Remove what an interrupted compression left behind: `.tmp` files, and a `.jsonl` whose
/// `.jsonl.gz` is complete. Only before the node starts compressing: a `.tmp` may be one
/// being written.
pub fn tidy_archives(data_dir: &Path) -> Result<()> {
    let dir = archive_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(()) };
    let mut plain = Vec::new();
    let mut gz = std::collections::HashSet::new();
    for entry in entries {
        let path = entry?.path();
        if path.extension().is_some_and(|e| e == "tmp") {
            std::fs::remove_file(&path)?;
        } else if let Some(a) = Archive::parse(path) {
            if a.compressed {
                gz.insert((a.first, a.last));
            } else {
                plain.push(a);
            }
        }
    }
    for a in plain {
        if gz.contains(&(a.first, a.last)) {
            std::fs::remove_file(&a.path)?;
        }
    }
    Ok(())
}

pub struct BlockLog {
    data_dir: PathBuf,
    file: File,
    /// The first and last slot in the active log.
    first: Option<Slot>,
    last: Option<Slot>,
}

impl BlockLog {
    /// Open for appending, first cutting the file back to `valid_len` (drops a torn tail).
    /// `first` and `last`: the slots the active log already holds (from the scan).
    pub fn open(data_dir: &Path, valid_len: u64, first: Option<Slot>, last: Option<Slot>) -> Result<Self> {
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
        Ok(BlockLog { data_dir: data_dir.to_path_buf(), file, first, last })
    }

    /// Append one block and fsync before returning.
    pub fn append(&mut self, record: &BlockRecord) -> Result<()> {
        let mut line = serde_json::to_vec(record)?;
        line.push(b'\n');
        self.file.write_all(&line)?;
        self.file.sync_data()?;
        self.first.get_or_insert(record.slot);
        self.last = Some(record.slot);
        Ok(())
    }

    /// Move the active log's blocks into an archive and start an empty log. `None` when
    /// the log is empty (nothing to move).
    pub fn rotate(&mut self) -> Result<Option<Archive>> {
        let (Some(first), Some(last)) = (self.first, self.last) else { return Ok(None) };
        let dir = archive_dir(&self.data_dir);
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join(Archive::name(first, last, false));
        self.file.sync_all()?;
        std::fs::rename(blocks_path(&self.data_dir), &path)
            .with_context(|| format!("moving {} to {}", BLOCKS_FILE, path.display()))?;
        crate::genesis::sync_dir(&dir)?;
        let data_dir = self.data_dir.clone();
        *self = BlockLog::open(&data_dir, 0, None, None)?;
        Ok(Some(Archive { first, last, path, compressed: false }))
    }
}

//! The rollup plus what the RPC needs to answer about it: block headers and a
//! signature index. Every state change goes through `produce`, which is also what
//! replay re-runs.
//!
//! Memory: headers are kept for every slot (112 bytes each, for getBlockTime and the
//! settlement poster); landed transactions are kept for `tx_history_slots` (all of
//! them by default); statuses of rejected transactions for 150 slots.

use {
    crate::{
        genesis::Genesis,
        store::{for_each_block, BlockRecord},
    },
    anyhow::Result,
    neuron_sequencer::{Block, Rollup, TxOutcome, MAX_RECENT_BLOCKHASHES},
    solana_clock::Slot,
    solana_hash::Hash,
    solana_signature::Signature,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{
        collections::{HashMap, VecDeque},
        fmt,
        path::Path,
        sync::Arc,
    },
};

/// A rejected transaction's status is reported for this many slots (after that its
/// blockhash has expired, so it can't land and nobody is waiting on it).
pub const REJECTED_RETENTION_SLOTS: u64 = MAX_RECENT_BLOCKHASHES as u64;
/// At most this many rejected statuses are kept, however recent.
pub const MAX_REJECTED: usize = 100_000;

#[derive(Debug, Clone)]
pub struct Header {
    pub slot: Slot,
    pub unix_timestamp: i64,
    pub parent_blockhash: Hash,
    pub blockhash: Hash,
    pub state_root: [u8; 32],
}

/// A transaction that landed in a block.
#[derive(Debug, Clone)]
pub struct IndexedTx {
    pub slot: Slot,
    pub block_time: i64,
    pub tx: Transaction,
    pub outcome: TxOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxStatus {
    pub slot: Slot,
    pub err: Option<TransactionError>,
}

pub struct Chain {
    pub rollup: Rollup,
    pub genesis: Genesis,
    /// headers[slot]; headers[0] is genesis.
    headers: Vec<Header>,
    landed: HashMap<Signature, Arc<IndexedTx>>,
    /// Landed signatures by slot, oldest first, for `tx_history_slots`.
    landed_by_slot: VecDeque<(Slot, Vec<Signature>)>,
    tx_history_slots: Option<u64>,
    /// Rejected before execution (never landed). Reported by getSignatureStatuses so
    /// clients that skipped preflight fail fast instead of waiting for expiry.
    rejected: HashMap<Signature, TxStatus>,
    rejected_order: VecDeque<(Slot, Signature)>,
    transaction_count: u64,
}

/// A block whose re-execution doesn't match what was recorded.
#[derive(Debug, Clone)]
pub struct Mismatch {
    pub slot: Slot,
    pub details: Vec<String>,
}

impl fmt::Display for Mismatch {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "mismatch at slot {}: {}", self.slot, self.details.join("; "))
    }
}

impl std::error::Error for Mismatch {}

impl Chain {
    pub fn new(genesis: Genesis, data_dir: &Path) -> Result<Chain> {
        let rollup = genesis.rollup(data_dir)?;
        let header = Header {
            slot: 0,
            unix_timestamp: genesis.genesis_time,
            parent_blockhash: Hash::default(),
            blockhash: rollup.latest_blockhash(),
            state_root: rollup.state_root(),
        };
        Ok(Chain {
            rollup,
            genesis,
            headers: vec![header],
            landed: HashMap::new(),
            landed_by_slot: VecDeque::new(),
            tx_history_slots: None,
            rejected: HashMap::new(),
            rejected_order: VecDeque::new(),
            transaction_count: 0,
        })
    }

    /// Keep landed transactions for only this many slots (`None`: all).
    pub fn set_tx_history_slots(&mut self, slots: Option<u64>) {
        self.tx_history_slots = slots;
        self.prune_landed();
    }

    pub fn slot(&self) -> Slot {
        self.rollup.slot()
    }

    pub fn genesis_hash(&self) -> Hash {
        self.headers[0].blockhash
    }

    pub fn header(&self, slot: Slot) -> Option<&Header> {
        self.headers.get(slot as usize)
    }

    pub fn tip(&self) -> &Header {
        self.headers.last().expect("genesis header")
    }

    pub fn transaction_count(&self) -> u64 {
        self.transaction_count
    }

    pub fn get_transaction(&self, signature: &Signature) -> Option<Arc<IndexedTx>> {
        self.landed.get(signature).cloned()
    }

    pub fn status(&self, signature: &Signature) -> Option<TxStatus> {
        if let Some(t) = self.landed.get(signature) {
            return Some(TxStatus { slot: t.slot, err: t.outcome.status.clone().err() });
        }
        self.rejected.get(signature).cloned()
    }

    /// Number of rejected statuses held (bounded; see `REJECTED_RETENTION_SLOTS`).
    pub fn rejected_count(&self) -> usize {
        self.rejected.len()
    }

    /// Execute the next block and index it. Returns the block and its log record.
    pub fn produce(&mut self, txs: Vec<Transaction>, unix_timestamp: i64) -> (Block, BlockRecord) {
        let block = self.rollup.produce_block_at(txs.clone(), unix_timestamp);
        let record = BlockRecord::new(&block, &txs);
        self.index(&block, txs);
        (block, record)
    }

    fn index(&mut self, block: &Block, txs: Vec<Transaction>) {
        self.headers.push(Header {
            slot: block.slot,
            unix_timestamp: block.unix_timestamp,
            parent_blockhash: block.parent_blockhash,
            blockhash: block.blockhash,
            state_root: block.state_root,
        });
        let mut landed = Vec::new();
        for (tx, outcome) in txs.into_iter().zip(&block.transactions) {
            let signature = outcome.signature;
            if outcome.processed {
                self.transaction_count += 1;
                self.rejected.remove(&signature);
                self.landed.insert(
                    signature,
                    Arc::new(IndexedTx { slot: block.slot, block_time: block.unix_timestamp, tx, outcome: outcome.clone() }),
                );
                landed.push(signature);
            } else if !self.landed.contains_key(&signature) {
                // A duplicate of a landed transaction must not shadow its real status.
                self.rejected
                    .insert(signature, TxStatus { slot: block.slot, err: outcome.status.clone().err() });
                self.rejected_order.push_back((block.slot, signature));
            }
        }
        if !landed.is_empty() {
            self.landed_by_slot.push_back((block.slot, landed));
        }
        self.prune_rejected(block.slot);
        self.prune_landed();
    }

    fn prune_rejected(&mut self, slot: Slot) {
        while let Some(&(at, signature)) = self.rejected_order.front() {
            let expired = at + REJECTED_RETENTION_SLOTS < slot;
            if !expired && self.rejected_order.len() <= MAX_REJECTED {
                break;
            }
            self.rejected_order.pop_front();
            // Only if it wasn't rejected again (or landed) later.
            if self.rejected.get(&signature).is_some_and(|s| s.slot == at) {
                self.rejected.remove(&signature);
            }
        }
    }

    fn prune_landed(&mut self) {
        let Some(keep) = self.tx_history_slots else { return };
        let oldest = self.slot().saturating_sub(keep);
        while let Some((slot, _)) = self.landed_by_slot.front() {
            if *slot >= oldest {
                break;
            }
            let (_, signatures) = self.landed_by_slot.pop_front().unwrap();
            for signature in signatures {
                self.landed.remove(&signature);
            }
        }
    }

    /// Re-execute a recorded block and compare it with the record.
    pub fn replay(&mut self, record: &BlockRecord) -> Result<Block, Mismatch> {
        let mismatch = |details: Vec<String>| Mismatch { slot: record.slot, details };
        let txs = record.decode_transactions().map_err(|e| mismatch(vec![e.to_string()]))?;
        if record.slot != self.slot() + 1 {
            return Err(mismatch(vec![format!("recorded slot {} follows slot {}", record.slot, self.slot())]));
        }
        let (block, _) = self.produce(txs, record.unix_timestamp);

        let mut details = Vec::new();
        let mut check = |field: &str, recorded: String, replayed: String| {
            if recorded != replayed {
                details.push(format!("{field}: recorded {recorded}, replayed {replayed}"));
            }
        };
        check("unix_timestamp", record.unix_timestamp.to_string(), block.unix_timestamp.to_string());
        check("parent_blockhash", record.parent_blockhash.clone(), block.parent_blockhash.to_string());
        check("state_root", record.state_root.clone(), hex::encode(block.state_root));
        check("blockhash", record.blockhash.clone(), block.blockhash.to_string());
        for (i, (rec, out)) in record.transactions.iter().zip(&block.transactions).enumerate() {
            let replayed_err = out.status.clone().err();
            if rec.err != replayed_err || rec.fee != out.fee || rec.processed != out.processed {
                details.push(format!(
                    "tx {i} ({}): recorded err {:?} fee {}, replayed err {:?} fee {}{}",
                    rec.signature,
                    rec.err,
                    rec.fee,
                    replayed_err,
                    out.fee,
                    if out.processed { "" } else { " (rejected before execution)" }
                ));
            }
        }
        if details.is_empty() {
            Ok(block)
        } else {
            Err(mismatch(details))
        }
    }
}

pub struct Replayed {
    pub chain: Chain,
    /// Byte length of the block log's well-formed prefix.
    pub valid_len: u64,
    pub torn_tail: Option<String>,
    pub blocks: usize,
}

/// Rebuild a data dir's chain from genesis by re-executing every recorded block,
/// stopping at the first block that doesn't match. The log is streamed, one block
/// in memory at a time.
pub fn replay_data_dir(data_dir: &Path, on_block: impl FnMut(&Block)) -> Result<Replayed> {
    replay_data_dir_with(data_dir, None, on_block)
}

/// `replay_data_dir`, keeping landed transactions for only `tx_history_slots`.
pub fn replay_data_dir_with(data_dir: &Path, tx_history_slots: Option<u64>, mut on_block: impl FnMut(&Block)) -> Result<Replayed> {
    let genesis = Genesis::load(data_dir)?
        .ok_or_else(|| anyhow::anyhow!("{} has no genesis.json", data_dir.display()))?;
    let mut chain = Chain::new(genesis, data_dir)?;
    chain.set_tx_history_slots(tx_history_slots);
    let scanned = for_each_block(data_dir, |record| {
        let block = chain.replay(&record)?;
        on_block(&block);
        Ok(())
    })?;
    Ok(Replayed { chain, valid_len: scanned.valid_len, torn_tail: scanned.torn_tail, blocks: scanned.blocks })
}

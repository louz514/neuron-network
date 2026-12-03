//! The rollup plus what the RPC needs to answer about it: block headers and a
//! signature index. Every state change goes through `produce`, which is also what
//! replay re-runs.
//!
//! Memory: block headers (144 bytes each, for getBlockTime, getBlocks and the settlement
//! poster), landed transactions and the address index over them (getSignaturesForAddress:
//! 16 bytes per account key of each landed transaction) are kept for `tx_history_slots`
//! (all of them by default); statuses of rejected transactions for 150 slots.
//!
//! A chain can also start from a snapshot (`Chain::restore`) instead of genesis; its recent
//! history then comes back from the block log (`index_history`), without re-executing.

use {
    crate::{
        genesis::Genesis,
        snapshot::Snapshot,
        store::{for_each_block_after, BlockRecord},
        util::parse_hex32,
    },
    anyhow::{anyhow, bail, Result},
    log::{info, warn},
    neuron_sequencer::{transactions_root, Block, Rollup, TxOutcome, MAX_RECENT_BLOCKHASHES},
    std::str::FromStr,
    solana_clock::Slot,
    solana_hash::Hash,
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{
        collections::{HashMap, HashSet, VecDeque},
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
    /// Merkle root over the block's landed transactions (all zeros when there are none).
    pub transactions_root: [u8; 32],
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

/// Keep the state root's leaves every `every` slots (the slots the settlement
/// poster checkpoints), the last `keep` of them, so accounts can be proven against
/// posted state roots (`getAccountProof`, the bridge's withdrawals).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProofSnapshotOptions {
    pub every: u64,
    pub keep: usize,
}

/// Every live account's leaf at one slot, in tree order (pubkey order).
#[derive(Debug)]
pub struct ProofSnapshot {
    pub slot: Slot,
    pub state_root: [u8; 32],
    pub leaves: Vec<(Pubkey, [u8; 32])>,
}

/// An account's place in a snapshot's state root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountProof {
    pub slot: Slot,
    pub state_root: [u8; 32],
    pub leaf: [u8; 32],
    pub leaf_index: u32,
    pub leaf_count: u32,
    pub proof: Vec<[u8; 32]>,
}

impl ProofSnapshot {
    /// `None` if the account wasn't live at this slot.
    pub fn prove(&self, pubkey: &Pubkey) -> Option<AccountProof> {
        let index = self.leaves.binary_search_by(|(k, _)| k.cmp(pubkey)).ok()?;
        let hashes: Vec<[u8; 32]> = self.leaves.iter().map(|(_, leaf)| *leaf).collect();
        Some(AccountProof {
            slot: self.slot,
            state_root: self.state_root,
            leaf: hashes[index],
            leaf_index: index as u32,
            leaf_count: hashes.len() as u32,
            proof: neuron_sequencer::state_root::merkle_proof(&hashes, index),
        })
    }
}

pub struct Chain {
    pub rollup: Rollup,
    pub genesis: Genesis,
    genesis_header: Header,
    /// Every slot's header from `headers_start` to the tip, in order (pruned with
    /// `tx_history_slots`, and after a restore only as far back as the log allowed).
    headers: VecDeque<Header>,
    headers_start: Slot,
    /// Each genesis account's state-root leaf: a snapshot holds only accounts that differ.
    genesis_leaves: HashMap<Pubkey, [u8; 32]>,
    landed: HashMap<Signature, Arc<IndexedTx>>,
    /// Landed signatures by slot, in block order, oldest slot first (slots without
    /// landed transactions have no entry). Pruned with `tx_history_slots`.
    landed_by_slot: VecDeque<(Slot, Vec<Signature>)>,
    /// Every account key of every landed transaction → where those transactions are,
    /// as (slot, position in the block's landed transactions), oldest first. Pruned
    /// with `landed_by_slot`.
    by_address: HashMap<Pubkey, VecDeque<(Slot, u32)>>,
    tx_history_slots: Option<u64>,
    /// Rejected before execution (never landed). Reported by getSignatureStatuses so
    /// clients that skipped preflight fail fast instead of waiting for expiry.
    rejected: HashMap<Signature, TxStatus>,
    rejected_order: VecDeque<(Slot, Signature)>,
    transaction_count: u64,
    proof_options: Option<ProofSnapshotOptions>,
    /// Oldest first.
    proof_snapshots: VecDeque<Arc<ProofSnapshot>>,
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
            transactions_root: [0; 32],
        };
        let genesis_leaves = rollup.state_leaves().into_iter().collect();
        Ok(Chain {
            rollup,
            genesis,
            genesis_header: header,
            headers: VecDeque::new(),
            headers_start: 1,
            genesis_leaves,
            landed: HashMap::new(),
            landed_by_slot: VecDeque::new(),
            by_address: HashMap::new(),
            tx_history_slots: None,
            rejected: HashMap::new(),
            rejected_order: VecDeque::new(),
            transaction_count: 0,
            proof_options: None,
            proof_snapshots: VecDeque::new(),
        })
    }

    /// Switch post-quantum keys on from this chain's next block, for a chain that has been
    /// running without them, and record that slot in the data dir's `genesis.json`: every
    /// later start, restore and replay then applies them from the same block. Returns the
    /// slot. Nothing about the blocks so far changes, the genesis hash included.
    ///
    /// The slot is on disk before this chain applies it, so no block is ever produced under
    /// a rule that isn't recorded. If the node stops in between, the next start finds the
    /// slot recorded and the tip still before it.
    pub fn start_post_quantum_keys(&mut self, data_dir: &Path) -> Result<Slot> {
        let slot = self.slot() + 1;
        let genesis = self.genesis.with_post_quantum_keys_from(data_dir, slot)?;
        self.rollup.schedule_post_quantum(slot).map_err(|e| anyhow!(e))?;
        self.genesis = genesis;
        Ok(slot)
    }

    /// Start keeping proof snapshots (from the next block; set it before replay).
    pub fn set_proof_snapshots(&mut self, options: Option<ProofSnapshotOptions>) {
        self.proof_options = options.filter(|o| o.every > 0 && o.keep > 0);
    }

    /// The snapshot at `slot`, if one is kept.
    pub fn proof_snapshot(&self, slot: Slot) -> Option<Arc<ProofSnapshot>> {
        self.proof_snapshots.iter().find(|s| s.slot == slot).cloned()
    }

    /// The newest snapshot.
    pub fn latest_proof_snapshot(&self) -> Option<Arc<ProofSnapshot>> {
        self.proof_snapshots.back().cloned()
    }

    /// Slots with a snapshot, oldest first.
    pub fn proof_snapshot_slots(&self) -> Vec<Slot> {
        self.proof_snapshots.iter().map(|s| s.slot).collect()
    }

    fn snapshot_if_due(&mut self, slot: Slot, state_root: [u8; 32]) {
        let Some(options) = self.proof_options else { return };
        if slot % options.every != 0 {
            return;
        }
        let leaves = self.rollup.state_leaves();
        debug_assert_eq!(
            neuron_sequencer::state_root::merkle_root(leaves.iter().map(|(_, l)| *l).collect()),
            state_root
        );
        self.proof_snapshots.push_back(Arc::new(ProofSnapshot { slot, state_root, leaves }));
        while self.proof_snapshots.len() > options.keep {
            self.proof_snapshots.pop_front();
        }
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
        self.genesis_header.blockhash
    }

    /// The header of `slot`, while it's held (genesis always is).
    pub fn header(&self, slot: Slot) -> Option<&Header> {
        if slot == 0 {
            return Some(&self.genesis_header);
        }
        self.headers.get(slot.checked_sub(self.headers_start)? as usize)
    }

    pub fn tip(&self) -> &Header {
        self.headers.back().unwrap_or(&self.genesis_header)
    }

    pub fn transaction_count(&self) -> u64 {
        self.transaction_count
    }

    pub fn get_transaction(&self, signature: &Signature) -> Option<Arc<IndexedTx>> {
        self.landed.get(signature).cloned()
    }

    /// The oldest slot whose block (header and transactions) is still held: 0 unless
    /// `tx_history_slots` prunes them or the chain was restored from a snapshot. Every slot
    /// from here to the tip has a block.
    pub fn first_available_slot(&self) -> Slot {
        let held = if self.headers_start <= 1 { 0 } else { self.headers_start };
        match self.tx_history_slots {
            Some(keep) => self.slot().saturating_sub(keep).max(held),
            None => held,
        }
    }

    /// The transactions that landed in `slot`, in block order (empty for an empty
    /// block, or a slot older than `first_available_slot`).
    pub fn block_transactions(&self, slot: Slot) -> Vec<Arc<IndexedTx>> {
        match self.landed_by_slot.binary_search_by_key(&slot, |(s, _)| *s) {
            Ok(i) => self.landed_by_slot[i].1.iter().filter_map(|sig| self.landed.get(sig).cloned()).collect(),
            Err(_) => Vec::new(),
        }
    }

    /// Where a held landed transaction sits: (slot, position among the block's landed
    /// transactions).
    fn position(&self, signature: &Signature) -> Option<(Slot, u32)> {
        let slot = self.landed.get(signature)?.slot;
        let i = self.landed_by_slot.binary_search_by_key(&slot, |(s, _)| *s).ok()?;
        let index = self.landed_by_slot[i].1.iter().position(|s| s == signature)?;
        Some((slot, index as u32))
    }

    fn at_position(&self, (slot, index): (Slot, u32)) -> Option<Arc<IndexedTx>> {
        let i = self.landed_by_slot.binary_search_by_key(&slot, |(s, _)| *s).ok()?;
        let signature = self.landed_by_slot[i].1.get(index as usize)?;
        self.landed.get(signature).cloned()
    }

    /// Landed transactions that include `address` as an account key, newest first
    /// (later slot first, then later in the block), at most `limit`. `before`: only
    /// transactions older than that one (nothing if it isn't held). `until`: stop at
    /// that one, excluding it (ignored if it isn't held). Both are positions, so they
    /// may be transactions that don't involve `address`.
    pub fn signatures_for_address(
        &self,
        address: &Pubkey,
        limit: usize,
        before: Option<&Signature>,
        until: Option<&Signature>,
    ) -> Vec<Arc<IndexedTx>> {
        let Some(list) = self.by_address.get(address) else { return Vec::new() };
        let end = match before {
            None => list.len(),
            Some(sig) => match self.position(sig) {
                Some(pos) => list.partition_point(|e| *e < pos),
                None => return Vec::new(),
            },
        };
        let start = match until.and_then(|sig| self.position(sig)) {
            Some(pos) => list.partition_point(|e| *e <= pos),
            None => 0,
        };
        (start..end).rev().take(limit).filter_map(|i| self.at_position(list[i])).collect()
    }

    /// Number of addresses in the getSignaturesForAddress index.
    pub fn indexed_address_count(&self) -> usize {
        self.by_address.len()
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
        self.push_header(Header {
            slot: block.slot,
            unix_timestamp: block.unix_timestamp,
            parent_blockhash: block.parent_blockhash,
            blockhash: block.blockhash,
            state_root: block.state_root,
            transactions_root: block.transactions_root,
        });
        self.snapshot_if_due(block.slot, block.state_root);
        self.index_transactions(block.slot, block.unix_timestamp, txs, &block.transactions, true);
        self.prune_rejected(block.slot);
        self.prune_landed();
    }

    fn push_header(&mut self, header: Header) {
        if self.headers.is_empty() {
            self.headers_start = header.slot;
        }
        debug_assert_eq!(header.slot, self.headers_start + self.headers.len() as u64);
        self.headers.push_back(header);
    }

    /// Index a block's transactions: landed ones for lookups (counted when `count`), and
    /// statuses of rejected ones.
    fn index_transactions(&mut self, slot: Slot, block_time: i64, txs: Vec<Transaction>, outcomes: &[TxOutcome], count: bool) {
        let mut landed = Vec::new();
        for (tx, outcome) in txs.into_iter().zip(outcomes) {
            let signature = outcome.signature;
            if outcome.processed {
                if count {
                    self.transaction_count += 1;
                }
                self.rejected.remove(&signature);
                let position = (slot, landed.len() as u32);
                for key in unique_keys(&tx) {
                    self.by_address.entry(key).or_default().push_back(position);
                }
                self.landed.insert(signature, Arc::new(IndexedTx { slot, block_time, tx, outcome: outcome.clone() }));
                landed.push(signature);
            } else if !self.landed.contains_key(&signature) {
                // A duplicate of a landed transaction must not shadow its real status.
                self.rejected.insert(signature, TxStatus { slot, err: outcome.status.clone().err() });
                self.rejected_order.push_back((slot, signature));
            }
        }
        if !landed.is_empty() {
            self.landed_by_slot.push_back((slot, landed));
        }
    }

    // ----- snapshots -----

    /// The chain at its tip, for `Snapshot::write`: what the rollup is besides its accounts,
    /// and the accounts that differ from genesis.
    pub fn snapshot(&self) -> Snapshot {
        let leaves = self.rollup.state_leaves();
        let live: HashSet<Pubkey> = leaves.iter().map(|(k, _)| *k).collect();
        let changed = leaves
            .iter()
            .filter(|(k, leaf)| self.genesis_leaves.get(k) != Some(leaf))
            .map(|(k, _)| (*k, self.rollup.get_account(k).expect("a live account")))
            .collect();
        let mut deleted: Vec<Pubkey> = self.genesis_leaves.keys().filter(|k| !live.contains(k)).copied().collect();
        deleted.sort();
        Snapshot {
            genesis_blockhash: self.genesis_hash(),
            meta: self.rollup.meta(),
            tip: self.tip().clone(),
            transaction_count: self.transaction_count,
            changed,
            deleted,
        }
    }

    /// The chain as it was when `snapshot` was taken: genesis rebuilt from the data dir,
    /// with the snapshot's accounts and state on top, checked against its state root. Its
    /// history starts at the snapshot's slot; `index_history` brings back recent blocks.
    pub fn restore(genesis: Genesis, data_dir: &Path, snapshot: Snapshot) -> Result<Chain> {
        let mut chain = Chain::new(genesis, data_dir)?;
        if snapshot.genesis_blockhash != chain.genesis_hash() {
            bail!("the snapshot belongs to the chain with genesis {}, not {}", snapshot.genesis_blockhash, chain.genesis_hash());
        }
        if snapshot.tip.slot != snapshot.meta.slot || snapshot.tip.blockhash != snapshot.meta.blockhash {
            bail!("the snapshot's tip header isn't its block");
        }
        let Snapshot { meta, tip, transaction_count, changed, deleted, .. } = snapshot;
        chain.rollup.restore(meta, changed, &deleted).map_err(|e| anyhow!("restoring the snapshot: {e}"))?;
        chain.headers_start = tip.slot;
        chain.headers.push_back(tip);
        chain.transaction_count = transaction_count;
        Ok(chain)
    }

    /// Bring back what lookups need about the blocks before the snapshot this chain was
    /// restored from (`History`, filled from their records): headers, landed transactions,
    /// the address index. Returns how many blocks came back (0 if the records don't join up
    /// with the snapshot's block).
    pub fn index_history(&mut self, history: History) -> usize {
        let tip = self.tip().clone();
        if self.headers.len() != 1 || self.headers_start != tip.slot || history.tip.blockhash != tip.blockhash {
            warn!("history is only for a chain just restored from the same snapshot");
            return 0;
        }
        let History { headers, blocks, .. } = history;
        let joins = headers.back().is_some_and(|h| h.slot == tip.slot && h.blockhash == tip.blockhash && h.state_root == tip.state_root);
        if !joins {
            if !headers.is_empty() {
                warn!("the block log's records don't end at the snapshot's block {}: no history before it", tip.slot);
            }
            return 0;
        }
        let n = headers.len();
        self.headers_start = headers.front().expect("at least the tip").slot;
        self.headers = headers;
        for (slot, block_time, txs, outcomes) in blocks {
            self.index_transactions(slot, block_time, txs, &outcomes, false);
        }
        self.prune_landed();
        n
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
        // Headers go with their blocks' transactions (genesis is kept apart, always).
        while self.headers.len() > 1 && self.headers_start < oldest {
            self.headers.pop_front();
            self.headers_start += 1;
        }
        while let Some((slot, _)) = self.landed_by_slot.front() {
            if *slot >= oldest {
                break;
            }
            let (_, signatures) = self.landed_by_slot.pop_front().unwrap();
            for signature in signatures {
                let Some(t) = self.landed.remove(&signature) else { continue };
                // This slot is the oldest held, so its entries are at the front.
                for key in unique_keys(&t.tx) {
                    if let Some(list) = self.by_address.get_mut(&key) {
                        while list.front().is_some_and(|(s, _)| *s < oldest) {
                            list.pop_front();
                        }
                        if list.is_empty() {
                            self.by_address.remove(&key);
                        }
                    }
                }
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

/// The blocks before a snapshot, read back from their records for `Chain::index_history`
/// (nothing is re-executed: each record was checked when its block was made). Takes records
/// oldest first and keeps only an unbroken run ending at the snapshot's block, at most
/// `tx_history_slots` long.
pub struct History {
    tip: Header,
    keep: Option<u64>,
    headers: VecDeque<Header>,
    blocks: VecDeque<(Slot, i64, Vec<Transaction>, Vec<TxOutcome>)>,
}

impl History {
    /// For `chain`, just restored from a snapshot.
    pub fn new(chain: &Chain) -> Self {
        History { tip: chain.tip().clone(), keep: chain.tx_history_slots, headers: VecDeque::new(), blocks: VecDeque::new() }
    }

    /// The first slot worth reading.
    pub fn from_slot(&self) -> Slot {
        match self.keep {
            Some(keep) => self.tip.slot.saturating_sub(keep).max(1),
            None => 1,
        }
    }

    pub fn push(&mut self, record: BlockRecord) -> Result<()> {
        if record.slot > self.tip.slot || record.slot < self.from_slot() {
            return Ok(());
        }
        if self.headers.back().is_some_and(|h| h.slot + 1 != record.slot) {
            // A gap: only what follows it can join up with the tip.
            self.headers.clear();
            self.blocks.clear();
        }
        let outcomes = record.transactions.iter().map(|t| t.outcome()).collect::<Result<Vec<_>>>()?;
        self.headers.push_back(Header {
            slot: record.slot,
            unix_timestamp: record.unix_timestamp,
            parent_blockhash: Hash::from_str(&record.parent_blockhash)?,
            blockhash: Hash::from_str(&record.blockhash)?,
            state_root: parse_hex32(&record.state_root)?,
            transactions_root: transactions_root(&outcomes),
        });
        self.blocks.push_back((record.slot, record.unix_timestamp, record.decode_transactions()?, outcomes));
        Ok(())
    }
}

/// A transaction's account keys, each once (sanitized messages have no duplicates;
/// this doesn't rely on it).
fn unique_keys(tx: &Transaction) -> Vec<Pubkey> {
    let mut keys: Vec<Pubkey> = Vec::with_capacity(tx.message.account_keys.len());
    for key in &tx.message.account_keys {
        if !keys.contains(key) {
            keys.push(*key);
        }
    }
    keys
}

pub struct Replayed {
    pub chain: Chain,
    /// Byte length of the active log's well-formed prefix.
    pub valid_len: u64,
    pub torn_tail: Option<String>,
    /// Blocks re-executed.
    pub blocks: usize,
    /// The snapshot it started from (`None`: genesis).
    pub from_snapshot: Option<Slot>,
    /// Blocks before that snapshot brought back for lookups (`Chain::index_history`).
    pub history: usize,
    /// The first and last slot in the active log (`blocks.jsonl`), if it has any blocks.
    pub active_first: Option<Slot>,
    pub active_last: Option<Slot>,
}

/// Rebuild a data dir's chain from genesis by re-executing every recorded block,
/// stopping at the first block that doesn't match. The log is streamed, one block
/// in memory at a time.
pub fn replay_data_dir(data_dir: &Path, on_block: impl FnMut(&Block)) -> Result<Replayed> {
    replay_data_dir_with(data_dir, None, on_block)
}

/// `replay_data_dir`, keeping landed transactions for only `tx_history_slots`.
pub fn replay_data_dir_with(data_dir: &Path, tx_history_slots: Option<u64>, on_block: impl FnMut(&Block)) -> Result<Replayed> {
    replay_data_dir_opts(data_dir, tx_history_slots, None, on_block)
}

/// `replay_data_dir_with`, also rebuilding proof snapshots as blocks replay.
pub fn replay_data_dir_opts(
    data_dir: &Path,
    tx_history_slots: Option<u64>,
    proof_snapshots: Option<ProofSnapshotOptions>,
    on_block: impl FnMut(&Block),
) -> Result<Replayed> {
    let genesis = load_genesis(data_dir)?;
    let chain = Chain::new(genesis, data_dir)?;
    replay_after(chain, data_dir, tx_history_slots, proof_snapshots, false, on_block)
}

/// Rebuild from the newest snapshot that restores (its accounts hash to its state root),
/// bring back the history before it and re-execute every block recorded after it. A
/// snapshot that can't be read or restored is skipped for an older one, then genesis. A
/// block that doesn't re-execute to its record is an error, whichever the start.
pub fn restore_data_dir(
    data_dir: &Path,
    tx_history_slots: Option<u64>,
    proof_snapshots: Option<ProofSnapshotOptions>,
    on_block: impl FnMut(&Block),
) -> Result<Replayed> {
    for (slot, path) in crate::snapshot::list(data_dir)?.into_iter().rev() {
        let started = std::time::Instant::now();
        let restored = Snapshot::read(&path).and_then(|s| Chain::restore(load_genesis(data_dir)?, data_dir, s));
        match restored {
            Ok(chain) => {
                info!("restored the snapshot at slot {slot} in {:.1?}", started.elapsed());
                return replay_after(chain, data_dir, tx_history_slots, proof_snapshots, true, on_block);
            }
            Err(e) => warn!("skipping the snapshot at slot {slot}: {e:#}"),
        }
    }
    replay_data_dir_opts(data_dir, tx_history_slots, proof_snapshots, on_block)
}

/// Rebuild from `snapshot` (restored and checked against its state root) and re-execute every
/// block recorded after it.
pub fn replay_data_dir_from(data_dir: &Path, snapshot: Snapshot, on_block: impl FnMut(&Block)) -> Result<Replayed> {
    let chain = Chain::restore(load_genesis(data_dir)?, data_dir, snapshot)?;
    replay_after(chain, data_dir, None, None, false, on_block)
}

fn load_genesis(data_dir: &Path) -> Result<Genesis> {
    Genesis::load(data_dir)?.ok_or_else(|| anyhow!("{} has no genesis.json", data_dir.display()))
}

/// Re-execute the blocks recorded after `chain`'s tip (genesis, or a snapshot, whose
/// history is brought back first when `with_history`).
fn replay_after(
    mut chain: Chain,
    data_dir: &Path,
    tx_history_slots: Option<u64>,
    proof_snapshots: Option<ProofSnapshotOptions>,
    with_history: bool,
    mut on_block: impl FnMut(&Block),
) -> Result<Replayed> {
    chain.set_tx_history_slots(tx_history_slots);
    chain.set_proof_snapshots(proof_snapshots);
    let after = chain.slot();
    let mut history = (after > 0 && with_history).then(|| History::new(&chain));
    let read_after = history.as_ref().map_or(after, |h| h.from_slot() - 1);
    let (mut blocks, mut history_blocks) = (0usize, 0usize);
    let scanned = for_each_block_after(data_dir, read_after, |record| {
        if record.slot <= after {
            if let Some(h) = history.as_mut() {
                h.push(record)?;
            }
            return Ok(());
        }
        if let Some(h) = history.take() {
            history_blocks = chain.index_history(h);
        }
        if blocks == 0 && record.slot != after + 1 {
            bail!(
                "the block log has no blocks {}..{} (pruned, or lost){}",
                after + 1,
                record.slot - 1,
                if after == 0 { ", and no snapshot could be restored to start after them" } else { "" }
            );
        }
        let block = chain.replay(&record)?;
        blocks += 1;
        on_block(&block);
        Ok(())
    })?;
    if let Some(h) = history.take() {
        history_blocks = chain.index_history(h);
    }
    Ok(Replayed {
        chain,
        valid_len: scanned.valid_len,
        torn_tail: scanned.torn_tail,
        blocks,
        from_snapshot: (after > 0).then_some(after),
        history: history_blocks,
        active_first: scanned.active_first,
        active_last: scanned.active_last,
    })
}

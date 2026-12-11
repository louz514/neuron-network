//! Block production for a single-sequencer SVM rollup.
//!
//! The SVM executes transactions; this module does what a Solana Bank does around
//! it: the admission checks (shape and size limits, sanitization, account locks,
//! signatures, recent-blockhash and duplicate checks, compute-budget parsing),
//! committing results (failed transactions roll back to "fee only"), keeping the
//! program cache in step with program accounts, the per-block clock, and a state
//! root plus chained blockhash per block.

use {
    crate::{
        bank::{AccountStore, AccountsDb, LinearForkGraph, OverlayAccounts},
        infer, pq, state_root,
    },
    agave_feature_set::FeatureSet,
    agave_reserved_account_keys::ReservedAccountKeys,
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, ReadableAccount, WritableAccount},
    solana_clock::{Clock, Epoch, Slot, UnixTimestamp},
    solana_compute_budget::compute_budget_limits::ComputeBudgetLimits,
    solana_compute_budget_instruction::instructions_processor::process_compute_budget_instructions,
    solana_epoch_schedule::EpochSchedule,
    solana_fee_structure::FeeDetails,
    solana_hash::Hash,
    solana_loader_v3_interface::{get_program_data_address, state::UpgradeableLoaderState},
    solana_message::{inner_instruction::InnerInstructionsList, Message},
    solana_program_runtime::loaded_programs::ProgramCacheEntry,
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_sdk_ids::{bpf_loader, bpf_loader_deprecated, bpf_loader_upgradeable, compute_budget, system_program, sysvar},
    solana_signature::Signature,
    solana_svm::{
        account_loader::{CheckedTransactionDetails, TransactionCheckResult},
        transaction_processing_result::ProcessedTransaction,
        transaction_processor::{
            ExecutionRecordingConfig, TransactionBatchProcessor, TransactionProcessingConfig,
            TransactionProcessingEnvironment,
        },
    },
    solana_svm_feature_set::SVMFeatureSet,
    solana_svm_transaction::svm_message::SVMMessage,
    solana_sysvar_id::SysvarId,
    solana_transaction::{sanitized::SanitizedTransaction, Transaction},
    solana_transaction_error::TransactionError,
    std::{
        collections::{HashMap, HashSet, VecDeque},
        fmt,
        num::NonZeroU32,
        sync::{Arc, LazyLock, RwLock},
        time::{Duration, Instant},
    },
};

pub const LAMPORTS_PER_SIGNATURE: u64 = 5_000;
/// Transactions must reference one of the last this-many blockhashes (as on Solana).
pub const MAX_RECENT_BLOCKHASHES: usize = 150;
/// Rollup transactions may be larger than Solana's 1,232-byte packets.
pub const MAX_TRANSACTION_SIZE: usize = 64 * 1024;
/// Static account keys per transaction: what fits in a 1,232-byte Solana packet
/// (1232 / 32). Agave's compute-budget parser sizes its tables for this and panics
/// on a larger program id index, and CPI resolves account indices as u8, so a
/// longer key list is refused instead of executed.
pub const MAX_ACCOUNT_KEYS: usize = 38;
/// Account locks per transaction (Agave's default limit).
pub const MAX_TX_ACCOUNT_LOCKS: usize = 64;
/// A block holds transactions requesting at most this many compute units in total
/// (each transaction counts its requested limit, not what it ends up using).
pub const MAX_BLOCK_COMPUTE_UNITS: u64 = 48_000_000;
/// Nominal block time used for the clock when no timestamp is supplied.
pub const SLOT_MS: i64 = 400;
/// On a chain with room for big models (`RollupConfig::big_models`), the most compute units
/// a transaction may ask for (Solana's limit, and this chain's without big models, is
/// 1.4M): the classifier of a model of a billion parameters or more is one unit of work
/// that needs more.
pub const BIG_MODELS_MAX_COMPUTE_UNITS: u32 = 3_000_000;
/// On a chain with room for big models, the most account data a transaction may load
/// (Solana's limit, and this chain's without big models, is 64 MiB): a layer of such a model
/// alone is about that.
pub const BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES: u32 = 256 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReturnData {
    pub program_id: Pubkey,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct TxOutcome {
    pub signature: Signature,
    pub status: Result<(), TransactionError>,
    pub logs: Vec<String>,
    pub compute_units: u64,
    pub fee: u64,
    /// The transaction landed: it executed, or failed and paid its fee. False means it
    /// was rejected before execution (bad signature, stale blockhash, duplicate, fee
    /// payer can't pay, a rollup limit) and changed nothing.
    pub processed: bool,
    /// Lamports of each of the message's account keys (in key order) before and after
    /// this transaction, including the effect of earlier transactions in the block.
    pub pre_balances: Vec<u64>,
    pub post_balances: Vec<u64>,
    pub return_data: Option<ReturnData>,
    /// Instructions invoked by CPI, one list per top-level instruction (empty when
    /// the transaction didn't execute). Indices refer to the message's account keys.
    pub inner_instructions: InnerInstructionsList,
}

/// Result of executing a transaction against a copy of the state.
#[derive(Debug, Clone)]
pub struct Simulation {
    pub outcome: TxOutcome,
    /// Each of the message's account keys after the transaction (`None`: doesn't exist).
    pub post_accounts: Vec<(Pubkey, Option<AccountSharedData>)>,
}

#[derive(Debug, Clone)]
pub struct Block {
    pub slot: Slot,
    pub unix_timestamp: UnixTimestamp,
    pub parent_blockhash: Hash,
    pub blockhash: Hash,
    /// Merkle root over every account after this block.
    pub state_root: [u8; 32],
    /// Merkle root over the transactions that landed (signature and outcome).
    pub transactions_root: [u8; 32],
    pub transactions: Vec<TxOutcome>,
}

/// A transaction refused before execution: it changes nothing and pays no fee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejection {
    pub error: TransactionError,
    /// What the error alone doesn't say (the rollup's own limits), for RPC errors and logs.
    pub detail: Option<String>,
}

impl Rejection {
    fn with(error: TransactionError, detail: impl Into<String>) -> Self {
        Rejection { error, detail: Some(detail.into()) }
    }
}

impl From<TransactionError> for Rejection {
    fn from(error: TransactionError) -> Self {
        Rejection { error, detail: None }
    }
}

impl fmt::Display for Rejection {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "{}: {detail}", self.error),
            None => write!(f, "{}", self.error),
        }
    }
}

/// What the admission checks learned about a transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CheckedTransaction {
    pub signature: Signature,
    /// Compute units it requests: what it counts against a block's budget.
    pub compute_unit_limit: u64,
    pub fee: u64,
}

/// A transaction that passed the stateless checks, with its parsed compute budget.
struct Sanitized {
    tx: SanitizedTransaction,
    limits: ComputeBudgetLimits,
    /// Post-quantum attestations it carries (zero while post-quantum keys are off): each
    /// pays the per-signature fee.
    attestations: u64,
    /// What it is remembered by besides its first signature (`pq::seen_marker`), when it
    /// carries attestations.
    seen_marker: Option<Signature>,
}

impl Sanitized {
    fn checked(&self) -> CheckedTransaction {
        CheckedTransaction {
            signature: *self.tx.signature(),
            compute_unit_limit: self.limits.compute_unit_limit as u64,
            fee: fee_details(&self.tx, self.limits.get_prioritization_fee(), self.attestations).total_fee(),
        }
    }
}

static FEATURE_SET: LazyLock<FeatureSet> = LazyLock::new(FeatureSet::all_enabled);

static RESERVED_ACCOUNT_KEYS: LazyLock<HashSet<Pubkey>> = LazyLock::new(|| {
    let mut keys = ReservedAccountKeys::default();
    keys.update_active_set(&FEATURE_SET);
    keys.active
});

/// The reserved set once post-quantum keys are active: their program is a builtin too.
static RESERVED_ACCOUNT_KEYS_WITH_PQ: LazyLock<HashSet<Pubkey>> = LazyLock::new(|| {
    let mut keys = RESERVED_ACCOUNT_KEYS.clone();
    keys.insert(pq::PROGRAM_ID);
    keys
});

fn reserved_keys(post_quantum: bool) -> &'static HashSet<Pubkey> {
    if post_quantum {
        &RESERVED_ACCOUNT_KEYS_WITH_PQ
    } else {
        &RESERVED_ACCOUNT_KEYS
    }
}

/// What a rollup is configured with besides its genesis time. Part of the chain's rules:
/// every node that produces or replays its blocks needs the same values.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RollupConfig {
    /// The slot from which post-quantum keys exist (`pq`): the block at this slot is the
    /// first that has the program's account and applies its admission rules. `Some(0)`:
    /// from genesis (the program's account is part of the genesis state). `None`: never,
    /// and the chain is exactly what it was before post-quantum keys existed.
    pub post_quantum_activation_slot: Option<Slot>,
    /// Room for big models, from genesis: a model placed at genesis may keep a unit that's
    /// too big for a 10 MiB account in an account of its own (`models::MAX_BIG_MODEL_ACCOUNT`),
    /// which the layer syscall reads in place (`infer::LAYER_WEIGHTS_BY_ACCOUNT`); a
    /// transaction may ask for `BIG_MODELS_MAX_COMPUTE_UNITS` and load
    /// `BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES`; and the classifier may be as big as a layer.
    /// `false`: the chain is exactly what it was before this existed.
    pub big_models: bool,
}

/// Accounts transactions may not write-lock (sysvars, builtins, ...): Agave's active
/// reserved set, demoted to read-only in every message, as on Solana.
pub fn reserved_account_keys() -> &'static HashSet<Pubkey> {
    &RESERVED_ACCOUNT_KEYS
}

/// The checks that need nothing but the transaction: size, signature count, account
/// key and lock limits (no duplicates), sanitization, no loader-v3 instructions and a
/// valid compute budget. Cheap and bounded, so run them before verifying signatures.
///
/// The fee it reports doesn't count post-quantum attestations, which depend on whether they
/// are active for the next block: `Rollup::check_transaction` and `Rollup::fee_for_message` do.
pub fn sanitize_transaction(tx: &Transaction) -> Result<CheckedTransaction, Rejection> {
    sanitize(tx.clone(), reserved_keys(false), false).map(|s| s.checked())
}

/// Which signatures admission verifies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verify {
    /// None: a simulation that asked to skip them.
    Nothing,
    /// Ed25519, then every post-quantum attestation: what a block does.
    Everything,
    /// The post-quantum attestations only. The caller has verified Ed25519.
    PostQuantumOnly,
}

impl Verify {
    fn all_or_nothing(verify_signatures: bool) -> Self {
        match verify_signatures {
            true => Verify::Everything,
            false => Verify::Nothing,
        }
    }
}

/// Verify every Ed25519 signature. Call after `sanitize_transaction`, which bounds the work.
pub fn verify_signatures(tx: &Transaction) -> Result<(), Rejection> {
    tx.verify().map_err(Rejection::from)
}

/// What a compute-budget instruction of `tx` asks for, as written: the u32 after
/// `discriminator` (2: compute units, 4: account data to load). Solana's parser, which has
/// already accepted the instructions, caps both at Solana's limits.
fn compute_budget_request(tx: &SanitizedTransaction, discriminator: u8) -> Option<u32> {
    SVMMessage::program_instructions_iter(tx)
        .filter(|(id, _)| compute_budget::check_id(id))
        .find_map(|(_, ix)| match ix.data {
            [d, a, b, c, e] if *d == discriminator => Some(u32::from_le_bytes([*a, *b, *c, *e])),
            _ => None,
        })
}

fn sanitize(tx: Transaction, reserved: &HashSet<Pubkey>, big_models: bool) -> Result<Sanitized, Rejection> {
    use TransactionError::*;
    let size = bincode::serialized_size(&tx).map_err(|_| SanitizeFailure)? as usize;
    if size > MAX_TRANSACTION_SIZE {
        return Err(Rejection::with(SanitizeFailure, format!("transaction is {size} bytes, the limit is {MAX_TRANSACTION_SIZE}")));
    }
    let keys = tx.message.account_keys.len();
    if keys > MAX_ACCOUNT_KEYS {
        return Err(Rejection::with(TooManyAccountLocks, format!("{keys} account keys, the limit is {MAX_ACCOUNT_KEYS}")));
    }
    let required = tx.message.header.num_required_signatures as usize;
    if tx.signatures.len() != required {
        return Err(Rejection::with(
            SanitizeFailure,
            format!("{} signatures for {required} required signers", tx.signatures.len()),
        ));
    }
    let tx = SanitizedTransaction::try_from_legacy_transaction(tx, reserved)?;
    SanitizedTransaction::validate_account_locks(tx.message(), MAX_TX_ACCOUNT_LOCKS)?;
    if let Some(i) = SVMMessage::program_instructions_iter(&tx).position(|(id, _)| bpf_loader_upgradeable::check_id(id)) {
        return Err(Rejection::with(
            InvalidProgramForExecution,
            format!("instruction {i} calls the upgradeable loader; deploys, upgrades and other loader-v3 instructions are disabled on the Neuron rollup (programs are deployed at genesis)"),
        ));
    }
    let mut limits = process_compute_budget_instructions(SVMMessage::program_instructions_iter(&tx), &FEATURE_SET)?;
    if big_models {
        // A transaction that asks for more than Solana's limits gets it, up to this chain's.
        // One that doesn't say how much it loads may load as much as the chain allows, as on
        // Solana.
        if let Some(units) = compute_budget_request(&tx, 2) {
            limits.compute_unit_limit = units.min(BIG_MODELS_MAX_COMPUTE_UNITS);
        }
        let loads = compute_budget_request(&tx, 4).unwrap_or(BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES).min(BIG_MODELS_MAX_LOADED_ACCOUNTS_BYTES);
        limits.loaded_accounts_bytes = NonZeroU32::new(loads).unwrap_or(limits.loaded_accounts_bytes);
    }
    Ok(Sanitized { tx, limits, attestations: 0, seen_marker: None })
}

/// The legacy message a sanitized transaction was built from.
fn legacy_message(tx: &SanitizedTransaction) -> &Message {
    tx.message().legacy_message().expect("the rollup only builds sanitized transactions from legacy ones")
}

fn fee_details(tx: &SanitizedTransaction, prioritization_fee: u64, attestations: u64) -> FeeDetails {
    let signatures = tx
        .num_transaction_signatures()
        .saturating_add(tx.num_ed25519_signatures())
        .saturating_add(tx.num_secp256k1_signatures())
        .saturating_add(tx.num_secp256r1_signatures())
        .saturating_add(attestations);
    FeeDetails::new(signatures.saturating_mul(LAMPORTS_PER_SIGNATURE), prioritization_fee)
}

pub struct Rollup {
    accounts: AccountsDb,
    // The processor holds a Weak reference; keep the graph alive.
    _fork_graph: Arc<RwLock<LinearForkGraph>>,
    processor: TransactionBatchProcessor<LinearForkGraph>,
    feature_set: SVMFeatureSet,
    config: RollupConfig,
    epoch_schedule: EpochSchedule,
    genesis_time: UnixTimestamp,
    slot: Slot,
    unix_timestamp: UnixTimestamp,
    blockhash: Hash,
    recent_blockhashes: VecDeque<Hash>,
    /// Signatures that landed, by the blockhash they reference. A blockhash that
    /// leaves the recent window takes its signatures with it: those transactions
    /// fail the blockhash check anyway.
    seen_signatures: HashMap<Hash, HashSet<Signature>>,
    state_root: [u8; 32],
    timings: BlockTimings,
}

/// What a rollup is besides its accounts, at its latest block: with the accounts, everything
/// a snapshot needs to carry on from there (`Rollup::meta`, `Rollup::restore`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollupMeta {
    pub slot: Slot,
    pub unix_timestamp: UnixTimestamp,
    pub blockhash: Hash,
    pub state_root: [u8; 32],
    /// Oldest first; the last is `blockhash`.
    pub recent_blockhashes: Vec<Hash>,
    /// Signatures that landed, by the recent blockhash they reference (duplicate
    /// detection), in `recent_blockhashes` order, each list sorted.
    pub seen_signatures: Vec<(Hash, Vec<Signature>)>,
}

/// Where the last block's time went: running its transactions, and the state root.
#[derive(Debug, Clone, Copy, Default)]
pub struct BlockTimings {
    pub execute: Duration,
    pub state_root: Duration,
}

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// Slot 0's blockhash: commits to the genesis time and the whole genesis state.
fn genesis_blockhash(genesis_time: UnixTimestamp, state_root: &[u8; 32]) -> Hash {
    Hash::new_from_array(sha256(&[b"neuron-genesis-v2", &genesis_time.to_le_bytes(), state_root]))
}

/// One landed transaction in a block's transactions root.
fn transaction_leaf(outcome: &TxOutcome) -> [u8; 32] {
    let err = match &outcome.status {
        Ok(()) => Vec::new(),
        Err(e) => bincode::serialize(e).expect("transaction error serializes"),
    };
    sha256(&[
        b"neuron-tx-v1",
        outcome.signature.as_ref(),
        &[outcome.status.is_ok() as u8],
        &outcome.fee.to_le_bytes(),
        &outcome.compute_units.to_le_bytes(),
        &err,
    ])
}

/// Merkle root over the transactions that landed, in block order. Rejected
/// transactions change nothing and are not part of the block.
pub fn transactions_root(outcomes: &[TxOutcome]) -> [u8; 32] {
    state_root::merkle_root(outcomes.iter().filter(|o| o.processed).map(transaction_leaf).collect())
}

impl Rollup {
    /// Empty rollup with the builtins (system, loaders, compute budget) and sysvars.
    /// Deploy programs and fund accounts before the first block.
    pub fn new(genesis_time: UnixTimestamp) -> Self {
        Self::with_config(genesis_time, RollupConfig::default())
    }

    /// `new`, with the chain's configured rules.
    pub fn with_config(genesis_time: UnixTimestamp, config: RollupConfig) -> Self {
        let feature_set = SVMFeatureSet::all_enabled();
        let fork_graph = Arc::new(RwLock::new(LinearForkGraph));
        let processor = TransactionBatchProcessor::new(
            0,
            0,
            Arc::downgrade(&fork_graph),
            Some(Arc::new(infer::runtime_environment(&feature_set, config.big_models))),
            None,
        );
        let mut rollup = Self {
            accounts: AccountsDb::default(),
            _fork_graph: fork_graph,
            processor,
            feature_set,
            config,
            epoch_schedule: EpochSchedule::without_warmup(),
            genesis_time,
            slot: 0,
            unix_timestamp: genesis_time,
            blockhash: Hash::default(),
            recent_blockhashes: VecDeque::new(),
            seen_signatures: HashMap::new(),
            state_root: [0; 32],
            timings: BlockTimings::default(),
        };
        rollup.write_sysvars();
        rollup.processor.fill_missing_sysvar_cache_entries(&rollup.accounts);
        rollup.register_builtins();
        if config.post_quantum_activation_slot == Some(0) {
            rollup.register_post_quantum_builtin();
        }
        rollup.admin_changed();
        rollup
    }

    pub fn config(&self) -> RollupConfig {
        self.config
    }

    /// Switch post-quantum keys on from the block at `slot`, on a chain that has been running
    /// without them: every block up to `slot - 1` stays exactly what it was, and replaying
    /// the chain needs the same slot (`RollupConfig::post_quantum_activation_slot`), so
    /// whoever calls this has to record it with the chain.
    ///
    /// Lamports someone sent to the program's address beforehand don't stop it: the
    /// activation block puts the program's account there whatever was at the address (no
    /// one holds a key for it, so it can only ever have been lamports).
    pub fn schedule_post_quantum(&mut self, slot: Slot) -> Result<(), String> {
        if let Some(activation) = self.config.post_quantum_activation_slot {
            return Err(format!("post-quantum keys already start at slot {activation}"));
        }
        if slot <= self.slot {
            return Err(format!("post-quantum keys can only start after the tip (slot {}), not at slot {slot}", self.slot));
        }
        self.config.post_quantum_activation_slot = Some(slot);
        Ok(())
    }

    /// Whether the block at `slot` has post-quantum keys: their program and its admission rules.
    pub fn post_quantum_active_at(&self, slot: Slot) -> bool {
        self.config.post_quantum_activation_slot.is_some_and(|activation| slot >= activation)
    }

    /// Add the post-quantum keys program: its account (so it is in the state root from
    /// here on) and its entry in the program cache. Storing the account again is harmless.
    fn register_post_quantum_builtin(&self) {
        self.processor.add_builtin(
            &self.accounts,
            pq::PROGRAM_ID,
            pq::PROGRAM_NAME,
            ProgramCacheEntry::new_builtin(0, pq::PROGRAM_NAME.len(), pq::Entrypoint::vm),
        );
    }

    fn register_builtins(&self) {
        let builtins: [(Pubkey, &str, _); 5] = [
            (bpf_loader_upgradeable::id(), "solana_bpf_loader_upgradeable_program", solana_bpf_loader_program::Entrypoint::vm as _),
            (bpf_loader::id(), "solana_bpf_loader_program", solana_bpf_loader_program::Entrypoint::vm as _),
            (bpf_loader_deprecated::id(), "solana_bpf_loader_deprecated_program", solana_bpf_loader_program::Entrypoint::vm as _),
            (system_program::id(), "system_program", solana_system_program::system_processor::Entrypoint::vm as _),
            (compute_budget::id(), "compute_budget_program", solana_compute_budget_program::Entrypoint::vm as _),
        ];
        for (id, name, entrypoint) in builtins {
            self.processor.add_builtin(
                &self.accounts,
                id,
                name,
                ProgramCacheEntry::new_builtin(0, name.len(), entrypoint),
            );
        }
    }

    fn epoch(&self, slot: Slot) -> Epoch {
        self.epoch_schedule.get_epoch(slot)
    }

    fn store_sysvar<T: SysvarId + serde::Serialize>(&self, value: &T) {
        let data = bincode::serialize(value).expect("sysvar serializes");
        let mut account = AccountSharedData::new(1, data.len(), &sysvar::id());
        account.set_data_from_slice(&data);
        self.accounts.store(T::id(), account);
    }

    fn write_clock(&self) {
        self.store_sysvar(&Clock {
            slot: self.slot,
            epoch_start_timestamp: self.genesis_time,
            epoch: self.epoch(self.slot),
            leader_schedule_epoch: self.epoch(self.slot),
            unix_timestamp: self.unix_timestamp,
        });
    }

    fn write_sysvars(&self) {
        self.write_clock();
        self.store_sysvar(&Rent::default());
        self.store_sysvar(&self.epoch_schedule);
    }

    fn compute_state_root(&self) -> [u8; 32] {
        state_root::merkle_root(self.accounts.state_leaves().into_iter().map(|(_, leaf)| leaf).collect())
    }

    /// After a genesis/admin write: recompute the state root and, before the first
    /// block, the genesis blockhash (which commits to the genesis state).
    fn admin_changed(&mut self) {
        self.state_root = self.compute_state_root();
        if self.slot == 0 {
            self.blockhash = genesis_blockhash(self.genesis_time, &self.state_root);
            self.recent_blockhashes = VecDeque::from([self.blockhash]);
        }
    }

    // ----- state access -----

    pub fn slot(&self) -> Slot {
        self.slot
    }
    pub fn state_root(&self) -> [u8; 32] {
        self.state_root
    }
    /// How long the last block took to execute and to compute its state root.
    pub fn last_block_timings(&self) -> BlockTimings {
        self.timings
    }
    /// The current state root's leaves in tree order (for account proofs).
    pub fn state_leaves(&self) -> Vec<(Pubkey, [u8; 32])> {
        self.accounts.state_leaves()
    }
    pub fn latest_blockhash(&self) -> Hash {
        self.blockhash
    }
    pub fn get_account(&self, pubkey: &Pubkey) -> Option<AccountSharedData> {
        self.accounts.get(pubkey)
    }
    pub fn balance(&self, pubkey: &Pubkey) -> u64 {
        self.get_account(pubkey).map(|a| a.lamports()).unwrap_or(0)
    }
    pub fn genesis_time(&self) -> UnixTimestamp {
        self.genesis_time
    }
    /// Clock of the latest block.
    pub fn unix_timestamp(&self) -> UnixTimestamp {
        self.unix_timestamp
    }
    /// Whether a transaction referencing `blockhash` would be accepted in the next block.
    pub fn is_blockhash_valid(&self, blockhash: &Hash) -> bool {
        self.recent_blockhashes.contains(blockhash)
    }
    /// Signatures remembered for duplicate detection (those of the last 150 blockhashes),
    /// counting the message marker of each transaction that carried a post-quantum attestation.
    pub fn seen_signature_count(&self) -> usize {
        self.seen_signatures.values().map(HashSet::len).sum()
    }
    /// Visit every live account in pubkey order (for getProgramAccounts and the like).
    pub fn scan_accounts(&self, mut f: impl FnMut(&Pubkey, &AccountSharedData)) {
        self.scan_accounts_while(|k, a| {
            f(k, a);
            true
        })
    }

    /// Like `scan_accounts`, stopping as soon as `f` returns `false`.
    pub fn scan_accounts_while(&self, mut f: impl FnMut(&Pubkey, &AccountSharedData) -> bool) {
        self.accounts.with_all(|map| {
            for (pubkey, account) in map {
                if !f(pubkey, account) {
                    break;
                }
            }
        })
    }

    /// Fee the next block would charge for `message` (signatures plus prioritization fee).
    /// Messages the rollup would refuse (too many keys, duplicates, ...) have no fee.
    pub fn fee_for_message(&self, message: &Message) -> Result<u64, TransactionError> {
        let tx = Transaction {
            signatures: vec![Signature::default(); message.header.num_required_signatures as usize],
            message: message.clone(),
        };
        let post_quantum = self.post_quantum_active_at(self.slot + 1);
        let mut sanitized = sanitize(tx, reserved_keys(post_quantum), self.config.big_models).map_err(|r| r.error)?;
        if post_quantum {
            sanitized.attestations = pq::count_attestations(message);
        }
        Ok(sanitized.checked().fee)
    }

    /// Whether `tx` references a recent blockhash and hasn't landed already (by its first
    /// signature; `check_transaction` also knows a transaction with post-quantum
    /// attestations by its message).
    pub fn check_age_and_status(&self, tx: &Transaction) -> Result<(), Rejection> {
        let signature = tx.signatures.first().copied().unwrap_or_default();
        self.check_age_and_status_of(&tx.message.recent_blockhash, &signature, None, &HashSet::new())
    }

    /// `seen_marker`: what a transaction with post-quantum attestations is also remembered
    /// by, so the same message can't land again under a different Ed25519 signature.
    fn check_age_and_status_of(
        &self,
        blockhash: &Hash,
        signature: &Signature,
        seen_marker: Option<&Signature>,
        in_block: &HashSet<Signature>,
    ) -> Result<(), Rejection> {
        if !self.recent_blockhashes.contains(blockhash) {
            return Err(TransactionError::BlockhashNotFound.into());
        }
        let landed = self.seen_signatures.get(blockhash);
        let seen = |s: &Signature| landed.is_some_and(|set| set.contains(s)) || in_block.contains(s);
        if seen(signature) {
            return Err(TransactionError::AlreadyProcessed.into());
        }
        if seen_marker.is_some_and(seen) {
            return Err(Rejection::with(
                TransactionError::AlreadyProcessed,
                "this message already landed with a post-quantum attestation, under another signature",
            ));
        }
        Ok(())
    }

    /// Every admission check the next block applies before execution (except the
    /// block's compute budget and the fee payer, which the SVM checks), against the
    /// current state.
    pub fn check_transaction(&self, tx: &Transaction, verify_signatures: bool) -> Result<CheckedTransaction, Rejection> {
        self.admit(tx.clone(), &HashSet::new(), Verify::all_or_nothing(verify_signatures), self.slot + 1).map(|s| s.checked())
    }

    /// `check_transaction` for a transaction whose Ed25519 signatures the caller has already
    /// verified (`verify_signatures`, which needs no state, so it can run before taking a
    /// lock on the chain): every other check, post-quantum attestations included.
    pub fn check_presigned_transaction(&self, tx: &Transaction) -> Result<CheckedTransaction, Rejection> {
        self.admit(tx.clone(), &HashSet::new(), Verify::PostQuantumOnly, self.slot + 1).map(|s| s.checked())
    }

    /// Stateless checks, then the post-quantum rules that need no signature check (when the
    /// block at `block_slot` has them), then blockhash and duplicates, then (the expensive
    /// part) signatures: Ed25519, then post-quantum. Reads accounts as they are now, which
    /// for a block is as it started: admission runs before any of its transactions execute.
    fn admit(
        &self,
        tx: Transaction,
        in_block: &HashSet<Signature>,
        verify: Verify,
        block_slot: Slot,
    ) -> Result<Sanitized, Rejection> {
        let post_quantum = self.post_quantum_active_at(block_slot);
        let mut sanitized = sanitize(tx, reserved_keys(post_quantum), self.config.big_models)?;
        let refused = |refusal| match refusal {
            pq::Refusal::Malformed(detail) => Rejection::with(TransactionError::SanitizeFailure, detail),
            pq::Refusal::Unattested(detail) => Rejection::with(TransactionError::SignatureFailure, detail),
        };
        let attested = match post_quantum {
            true => Some(pq::check(legacy_message(&sanitized.tx), |key| self.accounts.get(key)).map_err(refused)?),
            false => None,
        };
        if let Some(attested) = &attested {
            sanitized.attestations = attested.attestations;
            sanitized.seen_marker = attested.seen;
        }
        self.check_age_and_status_of(
            sanitized.tx.message().recent_blockhash(),
            sanitized.tx.signature(),
            sanitized.seen_marker.as_ref(),
            in_block,
        )?;
        if verify == Verify::Everything {
            sanitized.tx.verify()?;
        }
        if verify != Verify::Nothing {
            if let Some(attested) = &attested {
                attested.verify(legacy_message(&sanitized.tx)).map_err(refused)?;
            }
        }
        Ok(sanitized)
    }

    /// Execute `tx` against a copy-on-write view of the current state, as the next
    /// block would (same checks, minus signature verification unless
    /// `verify_signatures`), without committing anything.
    pub fn simulate(&self, tx: &Transaction, verify_signatures: bool) -> Simulation {
        let signature = tx.signatures.first().copied().unwrap_or_default();
        let keys = &tx.message.account_keys;
        let accounts = OverlayAccounts::new(&self.accounts);
        let outcome = match self.admit(tx.clone(), &HashSet::new(), Verify::all_or_nothing(verify_signatures), self.slot + 1) {
            Err(rejection) => rejected(&accounts, signature, keys, rejection),
            Ok(sanitized) => self.execute(&accounts, vec![sanitized], false).pop().expect("one outcome per transaction"),
        };
        let post_accounts = keys.iter().map(|key| (*key, accounts.get(key))).collect();
        Simulation { outcome, post_accounts }
    }

    /// Genesis/admin only: write an account directly. Reflected in the next state root.
    pub fn set_account(&mut self, pubkey: Pubkey, account: AccountSharedData) {
        self.accounts.store(pubkey, account);
        self.admin_changed();
    }

    /// Genesis/admin only: credit lamports (creating a system account if needed).
    pub fn airdrop(&mut self, pubkey: &Pubkey, lamports: u64) {
        let mut account = self
            .get_account(pubkey)
            .unwrap_or_else(|| AccountSharedData::new(0, 0, &system_program::id()));
        account.set_lamports(account.lamports() + lamports);
        self.set_account(*pubkey, account);
    }

    /// Genesis/admin only: deploy an SBF program (as loader-v3, like `solana program deploy`).
    /// Usable from the next block. The ELF runs unchanged.
    pub fn deploy_program(&mut self, program_id: Pubkey, elf: &[u8]) {
        self.deploy_programs([(program_id, elf)]);
    }

    /// Genesis/admin only: deploy several programs, recomputing the state root once.
    pub fn deploy_programs<'a>(&mut self, programs: impl IntoIterator<Item = (Pubkey, &'a [u8])>) {
        self.deploy_programs_with_authority(programs.into_iter().map(|(id, elf)| (id, elf, None)));
    }

    /// `deploy_programs`, recording an upgrade authority in each program's
    /// programdata. The rollup still refuses loader-v3 upgrades, so the authority
    /// is only a marker: programs check it to gate one-time setup (an Anchor
    /// `initialize` that only the upgrade authority may call), exactly as on Solana.
    pub fn deploy_programs_with_authority<'a>(
        &mut self,
        programs: impl IntoIterator<Item = (Pubkey, &'a [u8], Option<Pubkey>)>,
    ) {
        for (program_id, elf, authority) in programs {
            self.store_program(program_id, elf, authority);
        }
        self.admin_changed();
    }

    fn store_program(&mut self, program_id: Pubkey, elf: &[u8], upgrade_authority_address: Option<Pubkey>) {
        let rent = Rent::default();
        let programdata_address = get_program_data_address(&program_id);

        let program_state = bincode::serialize(&UpgradeableLoaderState::Program { programdata_address })
            .expect("program state serializes");
        let mut program = AccountSharedData::new(rent.minimum_balance(program_state.len()), 0, &bpf_loader_upgradeable::id());
        program.set_data_from_slice(&program_state);
        program.set_executable(true);

        // The deployment slot is what the program cache checks entries against
        // (`check_program_modification_slot`), so a redeploy takes effect next block.
        let mut programdata_bytes = bincode::serialize(&UpgradeableLoaderState::ProgramData {
            slot: self.slot,
            upgrade_authority_address,
        })
        .expect("programdata state serializes");
        programdata_bytes.resize(UpgradeableLoaderState::size_of_programdata_metadata(), 0);
        programdata_bytes.extend_from_slice(elf);
        let mut programdata =
            AccountSharedData::new(rent.minimum_balance(programdata_bytes.len()), 0, &bpf_loader_upgradeable::id());
        programdata.set_data_from_slice(&programdata_bytes);

        self.accounts.store(program_id, program);
        self.accounts.store(programdata_address, programdata);
    }

    // ----- snapshots -----

    /// Everything but the accounts, at the latest block.
    pub fn meta(&self) -> RollupMeta {
        RollupMeta {
            slot: self.slot,
            unix_timestamp: self.unix_timestamp,
            blockhash: self.blockhash,
            state_root: self.state_root,
            recent_blockhashes: self.recent_blockhashes.iter().copied().collect(),
            seen_signatures: self
                .recent_blockhashes
                .iter()
                .filter_map(|h| {
                    let seen = self.seen_signatures.get(h)?;
                    let mut sigs: Vec<Signature> = seen.iter().copied().collect();
                    sigs.sort_unstable();
                    Some((*h, sigs))
                })
                .collect(),
        }
    }

    /// Bring a rollup fresh from genesis (slot 0, nothing produced) to a saved point: store
    /// `changed` (every account that differs from genesis), delete `deleted` (genesis
    /// accounts that no longer exist), and take `meta`. The state root is recomputed and must
    /// equal the saved one, so a restored rollup is the saved one, account for account.
    pub fn restore(&mut self, meta: RollupMeta, changed: Vec<(Pubkey, AccountSharedData)>, deleted: &[Pubkey]) -> Result<(), String> {
        if self.slot != 0 {
            return Err(format!("restore needs a rollup at genesis, this one is at slot {}", self.slot));
        }
        if meta.recent_blockhashes.last() != Some(&meta.blockhash) || meta.recent_blockhashes.len() > MAX_RECENT_BLOCKHASHES {
            return Err("the recent blockhashes don't end at the saved blockhash".into());
        }
        for key in deleted {
            self.accounts.store(*key, AccountSharedData::default());
        }
        for (key, account) in changed {
            self.accounts.store(key, account);
        }
        // The saved chain has the post-quantum keys program exactly if this rollup's rules say
        // it should by then: restoring across that difference would carry on under other
        // rules than the chain's. Past a mid-chain activation the program is one of the
        // changed accounts; it also has to be in the program cache, as after the activation block.
        let active = self.post_quantum_active_at(meta.slot);
        let has_program = self
            .accounts
            .get(&pq::PROGRAM_ID)
            .is_some_and(|a| a.executable() && *a.owner() == solana_sdk_ids::native_loader::id());
        if has_program != active {
            return Err(match active {
                true => format!(
                    "post-quantum keys are active from slot {:?} but the saved state at slot {} has no such program",
                    self.config.post_quantum_activation_slot, meta.slot
                ),
                false => format!(
                    "the saved state at slot {} has the post-quantum keys program, but this rollup is configured without it (activation slot {:?})",
                    meta.slot, self.config.post_quantum_activation_slot
                ),
            });
        }
        if active && self.config.post_quantum_activation_slot != Some(0) {
            self.register_post_quantum_builtin();
        }
        let root = self.compute_state_root();
        if root != meta.state_root {
            let hex = |b: &[u8; 32]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
            return Err(format!(
                "the restored accounts hash to state root {}, the snapshot says {}",
                hex(&root),
                hex(&meta.state_root)
            ));
        }
        self.slot = meta.slot;
        self.unix_timestamp = meta.unix_timestamp;
        self.blockhash = meta.blockhash;
        self.state_root = meta.state_root;
        self.recent_blockhashes = meta.recent_blockhashes.into_iter().collect();
        self.seen_signatures =
            meta.seen_signatures.into_iter().map(|(h, sigs)| (h, sigs.into_iter().collect())).collect();
        // A processor for the restored slot, reading the restored clock (simulations before
        // the next block see the same slot a block at this point would have).
        let processor = self.processor.new_from(self.slot, self.epoch(self.slot));
        processor.fill_missing_sysvar_cache_entries(&self.accounts);
        self.processor = processor;
        Ok(())
    }

    // ----- block production -----

    /// Produce a block at the nominal clock (genesis + slot × 400 ms).
    pub fn produce_block(&mut self, txs: Vec<Transaction>) -> Block {
        let nominal = self.genesis_time + ((self.slot as i64 + 1) * SLOT_MS) / 1000;
        self.produce_block_at(txs, nominal)
    }

    /// Produce a block with an explicit timestamp (recorded in the block, so a
    /// re-execution sees the same clock). Never goes backwards.
    pub fn produce_block_at(&mut self, txs: Vec<Transaction>, unix_timestamp: UnixTimestamp) -> Block {
        let parent_blockhash = self.blockhash;
        self.timings = BlockTimings::default();
        self.slot += 1;
        self.unix_timestamp = unix_timestamp.max(self.unix_timestamp);

        // New slot: fresh processor (sharing the program cache) with this block's clock.
        let processor = self.processor.new_from(self.slot, self.epoch(self.slot));
        self.write_clock();
        processor.fill_missing_sysvar_cache_entries(&self.accounts);
        self.processor = processor;
        // The activation block is the first with the post-quantum keys program (from
        // genesis, `with_config` already added it).
        if self.config.post_quantum_activation_slot == Some(self.slot) && self.slot > 0 {
            self.register_post_quantum_builtin();
        }

        // Admission checks. Rejected transactions never touch state.
        let mut outcomes: Vec<Option<TxOutcome>> = Vec::with_capacity(txs.len());
        let mut runnable: Vec<(usize, Sanitized)> = Vec::new();
        let mut in_block = HashSet::new();
        let mut block_units = 0u64;
        for (i, tx) in txs.into_iter().enumerate() {
            let signature = tx.signatures.first().copied().unwrap_or_default();
            let keys = tx.message.account_keys.clone();
            let admitted = self.admit(tx, &in_block, Verify::Everything, self.slot).and_then(|s| {
                let units = s.limits.compute_unit_limit as u64;
                if block_units + units > MAX_BLOCK_COMPUTE_UNITS {
                    return Err(Rejection::with(
                        TransactionError::WouldExceedMaxBlockCostLimit,
                        format!("requests {units} CU and the block has {} of {MAX_BLOCK_COMPUTE_UNITS} left", MAX_BLOCK_COMPUTE_UNITS - block_units),
                    ));
                }
                block_units += units;
                Ok(s)
            });
            match admitted {
                Ok(sanitized) => {
                    in_block.insert(signature);
                    in_block.extend(sanitized.seen_marker);
                    runnable.push((i, sanitized));
                    outcomes.push(None);
                }
                Err(rejection) => outcomes.push(Some(rejected(&self.accounts, signature, &keys, rejection))),
            }
        }

        if !runnable.is_empty() {
            let (indices, sanitized): (Vec<usize>, Vec<Sanitized>) = runnable.into_iter().unzip();
            let remembered: Vec<(Hash, Option<Signature>)> =
                sanitized.iter().map(|s| (*s.tx.message().recent_blockhash(), s.seen_marker)).collect();
            let started = Instant::now();
            let executed = self.execute(&self.accounts, sanitized, true);
            self.timings.execute = started.elapsed();
            for ((index, (blockhash, seen_marker)), outcome) in indices.into_iter().zip(remembered).zip(executed) {
                // Anything that landed (and so paid a fee) can't be replayed: not under its
                // signature and, with a post-quantum attestation, not as the same message.
                if outcome.processed {
                    let seen = self.seen_signatures.entry(blockhash).or_default();
                    seen.insert(outcome.signature);
                    seen.extend(seen_marker);
                }
                outcomes[index] = Some(outcome);
            }
        }
        let transactions: Vec<TxOutcome> = outcomes.into_iter().map(|o| o.expect("every tx has an outcome")).collect();

        let started = Instant::now();
        self.state_root = self.compute_state_root();
        self.timings.state_root = started.elapsed();
        let transactions_root = transactions_root(&transactions);
        self.blockhash = Hash::new_from_array(sha256(&[
            b"neuron-block-v2",
            parent_blockhash.as_ref(),
            &self.slot.to_le_bytes(),
            &self.unix_timestamp.to_le_bytes(),
            &self.state_root,
            &transactions_root,
        ]));
        self.recent_blockhashes.push_back(self.blockhash);
        while self.recent_blockhashes.len() > MAX_RECENT_BLOCKHASHES {
            if let Some(expired) = self.recent_blockhashes.pop_front() {
                self.seen_signatures.remove(&expired);
            }
        }

        Block {
            slot: self.slot,
            unix_timestamp: self.unix_timestamp,
            parent_blockhash,
            blockhash: self.blockhash,
            state_root: self.state_root,
            transactions_root,
            transactions,
        }
    }

    /// Run admitted transactions through the SVM in order, committing each result to
    /// `accounts` (the live state for blocks, an overlay for simulation). For a block,
    /// programs deployed, upgraded or closed by a successful transaction go into the
    /// global program cache, as Agave's Bank does after commit.
    fn execute(&self, accounts: &impl AccountStore, admitted: Vec<Sanitized>, commit_programs: bool) -> Vec<TxOutcome> {
        let check_results: Vec<TransactionCheckResult> = admitted.iter().map(|s| self.check(s)).collect();
        let sanitized: Vec<SanitizedTransaction> = admitted.into_iter().map(|s| s.tx).collect();
        let environment = TransactionProcessingEnvironment {
            blockhash: self.blockhash,
            blockhash_lamports_per_signature: LAMPORTS_PER_SIGNATURE,
            feature_set: self.feature_set.clone(),
            rent: Rent::default(),
            ..TransactionProcessingEnvironment::default()
        };
        let config = TransactionProcessingConfig {
            // A cached program is only used if it is at least as new as its program
            // account's deployment slot, so an upgrade or close takes effect even if
            // the cache still holds the old entry, and random cache eviction can't
            // change what runs.
            check_program_modification_slot: true,
            recording_config: ExecutionRecordingConfig {
                enable_log_recording: true,
                enable_return_data_recording: true,
                // Recording only (none of these affect execution): inner instructions,
                // and per-transaction balances as seen inside the batch.
                enable_cpi_recording: true,
                enable_transaction_balance_recording: true,
            },
            ..Default::default()
        };
        let output =
            self.processor
                .load_and_execute_sanitized_transactions(accounts, &sanitized, check_results, &environment, &config);
        // None only if the SVM aborted the whole batch; fall back to reading balances.
        let (native_pre, native_post) = match output.balance_collector {
            Some(collector) => {
                let (pre, post, _, _) = collector.into_vecs();
                (pre, post)
            }
            None => (Vec::new(), Vec::new()),
        };

        let mut modified_programs = Vec::new();
        let mut outcomes = Vec::with_capacity(sanitized.len());
        for (i, (tx, result)) in sanitized.iter().zip(output.processing_results).enumerate() {
            let signature = *tx.signature();
            let keys: Vec<Pubkey> = tx.message().account_keys().iter().copied().collect();
            let pre_balances = native_pre.get(i).cloned().unwrap_or_else(|| balances(accounts, &keys));
            let mut outcome = match result {
                Ok(ProcessedTransaction::Executed(executed)) => {
                    let details = &executed.execution_details;
                    if details.status.is_ok() {
                        // Account keys are unique (validate_account_locks), so each
                        // writable account is stored exactly once.
                        for (i, (pubkey, account)) in executed.loaded_transaction.accounts.iter().enumerate() {
                            if tx.is_writable(i) {
                                accounts.store(*pubkey, account.clone());
                            }
                        }
                        if commit_programs && !executed.programs_modified_by_tx.is_empty() {
                            modified_programs.push(executed.programs_modified_by_tx.clone());
                        }
                    } else {
                        for (pubkey, account) in &executed.loaded_transaction.rollback_accounts {
                            accounts.store(*pubkey, account.clone());
                        }
                    }
                    TxOutcome {
                        signature,
                        status: details.status.clone(),
                        logs: details.log_messages.clone().unwrap_or_default(),
                        compute_units: details.executed_units,
                        fee: executed.loaded_transaction.fee_details.total_fee(),
                        processed: true,
                        pre_balances,
                        post_balances: Vec::new(),
                        return_data: details.return_data.as_ref().map(|r| ReturnData {
                            program_id: r.program_id,
                            data: r.data.clone(),
                        }),
                        inner_instructions: details.inner_instructions.clone().unwrap_or_default(),
                    }
                }
                Ok(ProcessedTransaction::FeesOnly(fees_only)) => {
                    for (pubkey, account) in &fees_only.rollback_accounts {
                        accounts.store(*pubkey, account.clone());
                    }
                    TxOutcome {
                        signature,
                        status: Err(fees_only.load_error.clone()),
                        logs: Vec::new(),
                        compute_units: 0,
                        fee: fees_only.fee_details.total_fee(),
                        processed: true,
                        pre_balances,
                        post_balances: Vec::new(),
                        return_data: None,
                        inner_instructions: Vec::new(),
                    }
                }
                Err(e) => rejected(accounts, signature, &keys, e.into()),
            };
            outcome.post_balances = native_post.get(i).cloned().unwrap_or_else(|| balances(accounts, &keys));
            outcomes.push(outcome);
        }

        if !modified_programs.is_empty() {
            let mut cache = self.processor.global_program_cache.write().unwrap();
            for modified in &modified_programs {
                cache.merge(modified);
            }
        }
        outcomes
    }

    /// Compute budget and fee for one transaction (what the Bank computes before handing it to the SVM).
    fn check(&self, s: &Sanitized) -> TransactionCheckResult {
        let fee = fee_details(&s.tx, s.limits.get_prioritization_fee(), s.attestations);
        let budget = s.limits.get_compute_budget_and_limits(
            s.limits.loaded_accounts_bytes,
            fee,
            self.feature_set.raise_cpi_nesting_limit_to_8,
        );
        Ok(CheckedTransactionDetails::new(None, Ok(budget)))
    }
}

#[cfg(test)]
impl Rollup {
    /// Tests only: add a builtin program, e.g. one that invokes another by CPI.
    pub(crate) fn add_builtin_for_tests(&self, id: Pubkey, name: &str, entry: ProgramCacheEntry) {
        self.processor.add_builtin(&self.accounts, id, name, entry);
    }
}

fn balances(accounts: &impl AccountStore, keys: &[Pubkey]) -> Vec<u64> {
    keys.iter().map(|k| accounts.get(k).map(|a| a.lamports()).unwrap_or(0)).collect()
}

/// A transaction that never reached execution: nothing changed, nothing was charged.
/// The rollup-specific reason, if any, is its one log line.
fn rejected(accounts: &impl AccountStore, signature: Signature, keys: &[Pubkey], rejection: Rejection) -> TxOutcome {
    let balances = balances(accounts, keys);
    TxOutcome {
        signature,
        status: Err(rejection.error),
        logs: rejection.detail.map(|d| format!("Transaction rejected: {d}")).into_iter().collect(),
        compute_units: 0,
        fee: 0,
        processed: false,
        pre_balances: balances.clone(),
        post_balances: balances,
        return_data: None,
        inner_instructions: Vec::new(),
    }
}

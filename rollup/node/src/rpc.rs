//! Solana-compatible JSON-RPC over the node, shaped for `@solana/web3.js` 1.x,
//! Anchor and `solana-rpc-client`.
//!
//! One sequencer means one view: every commitment level resolves to the latest
//! block, and an included transaction is reported as `finalized`. Block height is
//! the slot, and a blockhash is valid for 150 blocks, as on Solana.

use {
    crate::{
        chain::{Chain, IndexedTx},
        node::{AirdropError, Node, SubmitError},
        util::{b64, unb64},
    },
    neuron_sequencer::{
        reserved_account_keys, sanitize_transaction, Rejection, Simulation, MAX_RECENT_BLOCKHASHES, MAX_TRANSACTION_SIZE,
    },
    serde_json::{json, Value},
    solana_account::{AccountSharedData, ReadableAccount},
    solana_hash::Hash,
    solana_message::{inner_instruction::InnerInstructionsList, Message, VersionedMessage},
    solana_pubkey::Pubkey,
    solana_rent::Rent,
    solana_signature::Signature,
    solana_transaction::{versioned::VersionedTransaction, Transaction},
    solana_transaction_error::TransactionError,
    std::str::FromStr,
};

pub const SOLANA_CORE_VERSION: &str = "3.0.13";
/// Feature-set id reported by the Agave v3.0.13 CLI.
pub const FEATURE_SET: u32 = 3_604_001_754;
pub const SLOTS_PER_EPOCH: u64 = 432_000;

pub const TOKEN_PROGRAM: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM: Pubkey = Pubkey::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

// JSON-RPC error codes (the Solana-specific ones match agave's rpc custom_error).
pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;
pub const INTERNAL_ERROR: i64 = -32603;
pub const BLOCK_CLEANED_UP: i64 = -32001;
pub const SEND_TRANSACTION_PREFLIGHT_FAILURE: i64 = -32002;
pub const TRANSACTION_SIGNATURE_VERIFICATION_FAILURE: i64 = -32003;
pub const BLOCK_NOT_AVAILABLE: i64 = -32004;
pub const NODE_UNHEALTHY: i64 = -32005;
/// Agave's "slot was skipped, or missing" (never returned: this chain has a block at
/// every slot up to the tip; later slots get BLOCK_NOT_AVAILABLE).
pub const SLOT_SKIPPED: i64 = -32007;
pub const SCAN_ERROR: i64 = -32012;
pub const TRANSACTION_SIGNATURE_LEN_MISMATCH: i64 = -32013;

/// Encoded transaction limits, checked before decoding. base58 decoding is
/// quadratic, so it is limited to a Solana-sized (1,232-byte) transaction, as
/// Agave does; larger rollup transactions must use base64.
pub const MAX_BASE58_SIZE: usize = 1683;
pub const MAX_BASE64_SIZE: usize = MAX_TRANSACTION_SIZE.div_ceil(3) * 4;
/// Largest data length getMinimumBalanceForRentExemption answers for (10 MiB, the
/// largest account).
pub const MAX_ACCOUNT_DATA_LEN: u64 = 10 * 1024 * 1024;
/// Counted per account against `max_response_bytes`, besides its data.
const ACCOUNT_RESPONSE_OVERHEAD: usize = 128;
/// getBlocks / getBlocksWithLimit range cap (Agave's MAX_GET_CONFIRMED_BLOCKS_RANGE).
pub const MAX_BLOCKS_RANGE: u64 = 500_000;
/// getSignaturesForAddress default and maximum `limit` (Agave's).
pub const MAX_SIGNATURES_FOR_ADDRESS: u64 = 1_000;
/// Counted per transaction against `max_response_bytes` in getBlock, besides its
/// wire bytes and logs.
const TX_RESPONSE_OVERHEAD: usize = 512;

#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        RpcError { code, message: message.into(), data: None }
    }
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(INVALID_PARAMS, message)
    }
    fn to_json(&self) -> Value {
        let mut e = json!({"code": self.code, "message": self.message});
        if let Some(data) = &self.data {
            e["data"] = data.clone();
        }
        e
    }
}

type RpcResult = Result<Value, RpcError>;

// ---------- request handling ----------

/// Handle an HTTP body: a single request or a batch (of at most `max_batch`).
pub fn handle_body(node: &Node, body: &[u8]) -> Value {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Array(requests)) if requests.len() > node.options.rpc.max_batch => error_response(
            Value::Null,
            &RpcError::new(INVALID_REQUEST, format!("Batch of {} requests exceeds the limit of {}", requests.len(), node.options.rpc.max_batch)),
        ),
        Ok(Value::Array(requests)) if !requests.is_empty() => {
            Value::Array(requests.into_iter().map(|r| handle_request_catching(node, r)).collect())
        }
        Ok(Value::Array(_)) => error_response(Value::Null, &RpcError::new(INVALID_REQUEST, "Invalid request")),
        Ok(request) => handle_request_catching(node, request),
        Err(_) => error_response(Value::Null, &RpcError::new(PARSE_ERROR, "Parse error")),
    }
}

/// `handle_request`, with a panic in a handler answered as a JSON-RPC internal error
/// (the panic itself is logged by the panic hook).
pub fn handle_request_catching(node: &Node, request: Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle_request(node, request)))
        .unwrap_or_else(|_| error_response(id, &RpcError::new(INTERNAL_ERROR, "Internal error")))
}

pub fn handle_request(node: &Node, request: Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return error_response(id, &RpcError::new(INVALID_REQUEST, "Invalid request"));
    };
    let params = request.get("params").cloned().unwrap_or(Value::Null);
    match call(node, method, &params) {
        Ok(result) => json!({"jsonrpc": "2.0", "result": result, "id": id}),
        Err(e) => error_response(id, &e),
    }
}

pub fn error_response(id: Value, e: &RpcError) -> Value {
    json!({"jsonrpc": "2.0", "error": e.to_json(), "id": id})
}

pub fn call(node: &Node, method: &str, params: &Value) -> RpcResult {
    let p = Params(params);
    match method {
        // chain info
        "getHealth" => match node.health() {
            Ok(()) => Ok(json!("ok")),
            Err(age) => Err(RpcError {
                code: NODE_UNHEALTHY,
                message: format!("Node is unhealthy: no block produced for {:.1}s", age.as_secs_f64()),
                data: Some(json!({"numSlotsBehind": null})),
            }),
        },
        "getVersion" => Ok(json!({"solana-core": SOLANA_CORE_VERSION, "feature-set": FEATURE_SET})),
        "getGenesisHash" => Ok(json!(node.chain().genesis_hash().to_string())),
        "getSlot" | "getBlockHeight" => Ok(json!(node.chain().slot())),
        "getEpochInfo" => get_epoch_info(&node.chain()),
        "getLatestBlockhash" => get_latest_blockhash(&node.chain()),
        "isBlockhashValid" => is_blockhash_valid(&node.chain(), p),
        "getMinimumBalanceForRentExemption" => {
            let size = p.u64_at(0)?;
            if size > MAX_ACCOUNT_DATA_LEN {
                return Err(RpcError::invalid_params(format!(
                    "Invalid param: data length {size} exceeds the maximum account size {MAX_ACCOUNT_DATA_LEN}"
                )));
            }
            Ok(json!(Rent::default().minimum_balance(size as usize)))
        }
        "getFeeForMessage" => get_fee_for_message(&node.chain(), p),
        "getRecentPrioritizationFees" => Ok(json!([])),
        "getTransactionCount" => Ok(json!(node.chain().transaction_count())),
        "getFirstAvailableBlock" | "minimumLedgerSlot" => Ok(json!(node.chain().first_available_slot())),
        "getBlockTime" => {
            let slot = p.u64_at(0)?;
            let chain = node.chain();
            match chain.header(slot) {
                Some(h) => Ok(json!(h.unix_timestamp)),
                None => Err(RpcError::new(BLOCK_NOT_AVAILABLE, format!("Block not available for slot {slot}"))),
            }
        }
        "getIdentity" => Ok(json!({"identity": node.faucet_pubkey().unwrap_or_default().to_string()})),

        // blocks (what a block explorer needs)
        "getBlock" => get_block(node, p),
        "getBlocks" => get_blocks(&node.chain(), p, false),
        "getBlocksWithLimit" => get_blocks(&node.chain(), p, true),
        "getSignaturesForAddress" => get_signatures_for_address(&node.chain(), p),

        // accounts
        "getBalance" => {
            let pubkey = p.pubkey_at(0)?;
            let chain = node.chain();
            Ok(with_context(&chain, json!(chain.rollup.balance(&pubkey))))
        }
        "getAccountInfo" => {
            let pubkey = p.pubkey_at(0)?;
            let enc = AccountEncoding::from_config(p.config(1))?;
            let chain = node.chain();
            let value = match chain.rollup.get_account(&pubkey) {
                Some(a) => encode_account(&a, &enc),
                None => Value::Null,
            };
            Ok(with_context(&chain, value))
        }
        "getMultipleAccounts" => {
            let keys = p.array_at(0)?;
            let enc = AccountEncoding::from_config(p.config(1))?;
            if keys.len() > 100 {
                return Err(RpcError::invalid_params("Too many inputs provided; max 100"));
            }
            let pubkeys = keys.iter().map(parse_pubkey).collect::<Result<Vec<_>, _>>()?;
            let chain = node.chain();
            let mut budget = ResponseBudget::new(node);
            let mut values = Vec::with_capacity(pubkeys.len());
            for pubkey in pubkeys {
                values.push(match chain.rollup.get_account(&pubkey) {
                    Some(a) => {
                        budget.charge(enc.data_len(&a))?;
                        encode_account(&a, &enc)
                    }
                    None => Value::Null,
                });
            }
            Ok(with_context(&chain, Value::Array(values)))
        }
        "getProgramAccounts" => get_program_accounts(node, p),
        "getTokenAccountBalance" => get_token_account_balance(&node.chain(), p),
        "getTokenSupply" => get_token_supply(&node.chain(), p),
        "getTokenAccountsByOwner" => get_token_accounts_by_owner(node, p),

        // transactions
        "sendTransaction" => send_transaction(node, p),
        "simulateTransaction" => simulate_transaction(node, p),
        "getSignatureStatuses" => get_signature_statuses(&node.chain(), p),
        "getTransaction" => get_transaction(&node.chain(), p),
        "requestAirdrop" => request_airdrop(node, p),

        // state proofs (non-standard): accounts against posted state roots
        "getProofSnapshots" => {
            let chain = node.chain();
            let snapshots: Vec<Value> = chain
                .proof_snapshot_slots()
                .into_iter()
                .filter_map(|slot| chain.proof_snapshot(slot))
                .map(|s| json!({"slot": s.slot, "stateRoot": hex::encode(s.state_root)}))
                .collect();
            Ok(json!(snapshots))
        }
        "getAccountProof" => get_account_proof(node, p),

        _ => Err(RpcError::new(METHOD_NOT_FOUND, format!("Method not found: {method}"))),
    }
}

// ---------- params ----------

#[derive(Clone, Copy)]
struct Params<'a>(&'a Value);

impl<'a> Params<'a> {
    fn at(&self, i: usize) -> Option<&'a Value> {
        self.0.as_array().and_then(|a| a.get(i))
    }
    fn str_at(&self, i: usize) -> Result<&'a str, RpcError> {
        self.at(i)
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::invalid_params(format!("Invalid params: expected a string at position {i}")))
    }
    fn u64_at(&self, i: usize) -> Result<u64, RpcError> {
        self.at(i)
            .and_then(Value::as_u64)
            .ok_or_else(|| RpcError::invalid_params(format!("Invalid params: expected an integer at position {i}")))
    }
    fn array_at(&self, i: usize) -> Result<&'a Vec<Value>, RpcError> {
        self.at(i)
            .and_then(Value::as_array)
            .ok_or_else(|| RpcError::invalid_params(format!("Invalid params: expected an array at position {i}")))
    }
    fn pubkey_at(&self, i: usize) -> Result<Pubkey, RpcError> {
        let s = self.str_at(i)?;
        Pubkey::from_str(s).map_err(|_| RpcError::invalid_params(format!("Invalid param: {s} is not a valid pubkey")))
    }
    /// The config object at position `i` (an empty object if absent).
    fn config(&self, i: usize) -> Config<'a> {
        Config(self.at(i).filter(|v| v.is_object()))
    }
}

#[derive(Clone, Copy)]
struct Config<'a>(Option<&'a Value>);

impl<'a> Config<'a> {
    fn get(&self, key: &str) -> Option<&'a Value> {
        self.0.and_then(|v| v.get(key)).filter(|v| !v.is_null())
    }
    fn str(&self, key: &str) -> Option<&'a str> {
        self.get(key).and_then(Value::as_str)
    }
    fn bool(&self, key: &str) -> bool {
        self.get(key).and_then(Value::as_bool).unwrap_or(false)
    }
}

fn parse_pubkey(v: &Value) -> Result<Pubkey, RpcError> {
    let s = v.as_str().ok_or_else(|| RpcError::invalid_params("Invalid param: expected a pubkey string"))?;
    Pubkey::from_str(s).map_err(|_| RpcError::invalid_params(format!("Invalid param: {s} is not a valid pubkey")))
}

fn parse_signature(v: &Value) -> Result<Signature, RpcError> {
    let s = v.as_str().ok_or_else(|| RpcError::invalid_params("Invalid param: expected a signature string"))?;
    Signature::from_str(s).map_err(|_| RpcError::invalid_params(format!("Invalid param: {s} is not a valid signature")))
}

fn context(chain: &Chain) -> Value {
    json!({"apiVersion": SOLANA_CORE_VERSION, "slot": chain.slot()})
}

fn with_context(chain: &Chain, value: Value) -> Value {
    json!({"context": context(chain), "value": value})
}

/// Solana's serde JSON for a transaction error, e.g. `{"InstructionError":[0,{"Custom":1}]}`.
pub fn error_json(err: &TransactionError) -> Value {
    serde_json::to_value(err).unwrap_or_else(|_| json!(err.to_string()))
}

fn err_value(status: &Result<(), TransactionError>) -> Value {
    match status {
        Ok(()) => Value::Null,
        Err(e) => error_json(e),
    }
}

fn status_value(status: &Result<(), TransactionError>) -> Value {
    match status {
        Ok(()) => json!({"Ok": null}),
        Err(e) => json!({"Err": error_json(e)}),
    }
}

// ---------- chain info ----------

fn get_epoch_info(chain: &Chain) -> RpcResult {
    let slot = chain.slot();
    Ok(json!({
        "absoluteSlot": slot,
        "blockHeight": slot,
        "epoch": slot / SLOTS_PER_EPOCH,
        "slotIndex": slot % SLOTS_PER_EPOCH,
        "slotsInEpoch": SLOTS_PER_EPOCH,
        "transactionCount": chain.transaction_count(),
    }))
}

pub fn last_valid_block_height(slot: u64) -> u64 {
    slot + MAX_RECENT_BLOCKHASHES as u64
}

fn get_latest_blockhash(chain: &Chain) -> RpcResult {
    Ok(with_context(
        chain,
        json!({
            "blockhash": chain.rollup.latest_blockhash().to_string(),
            "lastValidBlockHeight": last_valid_block_height(chain.slot()),
        }),
    ))
}

fn is_blockhash_valid(chain: &Chain, p: Params) -> RpcResult {
    let s = p.str_at(0)?;
    let hash = Hash::from_str(s).map_err(|_| RpcError::invalid_params(format!("Invalid param: {s} is not a valid hash")))?;
    Ok(with_context(chain, json!(chain.rollup.is_blockhash_valid(&hash))))
}

fn get_fee_for_message(chain: &Chain, p: Params) -> RpcResult {
    let bytes = unb64(p.str_at(0)?).map_err(|e| RpcError::invalid_params(format!("invalid message: {e}")))?;
    let message: VersionedMessage =
        bincode::deserialize(&bytes).map_err(|e| RpcError::invalid_params(format!("invalid message: {e}")))?;
    let fee = match message {
        VersionedMessage::Legacy(m) => chain.rollup.fee_for_message(&m).ok(),
        VersionedMessage::V0(_) => None,
    };
    Ok(with_context(chain, json!(fee)))
}

// ---------- accounts ----------

#[derive(Clone, Copy, PartialEq)]
enum DataEncoding {
    Base58,
    Base64,
}

struct AccountEncoding {
    data: DataEncoding,
    slice: Option<(usize, usize)>,
}

impl AccountEncoding {
    fn from_config(config: Config) -> Result<Self, RpcError> {
        // jsonParsed (and base64+zstd, which needs no compression to be valid) are
        // answered in base64: clients accept raw data in place of parsed data.
        let data = match config.str("encoding").unwrap_or("base64") {
            "base58" => DataEncoding::Base58,
            "base64" | "base64+zstd" | "jsonParsed" | "binary" => DataEncoding::Base64,
            other => return Err(RpcError::invalid_params(format!("Invalid encoding: {other}"))),
        };
        let slice = config.get("dataSlice").map(|s| {
            (
                usize::try_from(s.get("offset").and_then(Value::as_u64).unwrap_or(0)).unwrap_or(usize::MAX),
                usize::try_from(s.get("length").and_then(Value::as_u64).unwrap_or(0)).unwrap_or(usize::MAX),
            )
        });
        Ok(AccountEncoding { data, slice })
    }

    /// The account data this encoding returns.
    fn slice<'a>(&self, full: &'a [u8]) -> &'a [u8] {
        match self.slice {
            Some((offset, length)) => {
                let start = offset.min(full.len());
                &full[start..start.saturating_add(length).min(full.len())]
            }
            None => full,
        }
    }

    fn data_len(&self, account: &AccountSharedData) -> usize {
        self.slice(account.data()).len()
    }
}

/// Bounds the account data in one response (`max_response_bytes`).
struct ResponseBudget {
    left: usize,
    limit: usize,
}

impl ResponseBudget {
    fn new(node: &Node) -> Self {
        let limit = node.options.rpc.max_response_bytes;
        ResponseBudget { left: limit, limit }
    }

    fn charge(&mut self, data_len: usize) -> Result<(), RpcError> {
        let cost = data_len.saturating_add(ACCOUNT_RESPONSE_OVERHEAD);
        if cost > self.left {
            return Err(RpcError::new(
                SCAN_ERROR,
                format!(
                    "Scan aborted: the response would exceed {} bytes of account data; narrow it with filters or dataSlice",
                    self.limit
                ),
            ));
        }
        self.left -= cost;
        Ok(())
    }
}

fn encode_account(account: &AccountSharedData, enc: &AccountEncoding) -> Value {
    let full = account.data();
    let data = enc.slice(full);
    let data = match enc.data {
        DataEncoding::Base58 => json!([bs58::encode(data).into_string(), "base58"]),
        DataEncoding::Base64 => json!([b64(data), "base64"]),
    };
    json!({
        "data": data,
        "executable": account.executable(),
        "lamports": account.lamports(),
        "owner": account.owner().to_string(),
        "rentEpoch": account.rent_epoch(),
        "space": full.len(),
    })
}

enum Filter {
    DataSize(usize),
    Memcmp { offset: usize, bytes: Vec<u8> },
}

impl Filter {
    fn parse(v: &Value) -> Result<Self, RpcError> {
        if let Some(size) = v.get("dataSize") {
            let size = size.as_u64().ok_or_else(|| RpcError::invalid_params("Invalid dataSize filter"))?;
            return Ok(Filter::DataSize(usize::try_from(size).unwrap_or(usize::MAX)));
        }
        if let Some(m) = v.get("memcmp") {
            let offset = usize::try_from(m.get("offset").and_then(Value::as_u64).unwrap_or(0)).unwrap_or(usize::MAX);
            let raw = m
                .get("bytes")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("Invalid memcmp filter: missing bytes"))?;
            let bytes = match m.get("encoding").and_then(Value::as_str).unwrap_or("base58") {
                "base58" => bs58::decode(raw).into_vec().map_err(|e| RpcError::invalid_params(format!("Invalid memcmp bytes: {e}")))?,
                "base64" => unb64(raw).map_err(|e| RpcError::invalid_params(format!("Invalid memcmp bytes: {e}")))?,
                other => return Err(RpcError::invalid_params(format!("Invalid memcmp encoding: {other}"))),
            };
            return Ok(Filter::Memcmp { offset, bytes });
        }
        Err(RpcError::invalid_params(format!("Invalid filter: {v}")))
    }

    fn matches(&self, data: &[u8]) -> bool {
        match self {
            Filter::DataSize(size) => data.len() == *size,
            Filter::Memcmp { offset, bytes } => {
                data.get(*offset..offset.saturating_add(bytes.len())) == Some(bytes.as_slice())
            }
        }
    }
}

/// Full scans: bounded concurrency (`heavy_permit`) and response size (`ResponseBudget`).
fn get_program_accounts(node: &Node, p: Params) -> RpcResult {
    let program = p.pubkey_at(0)?;
    let config = p.config(1);
    let enc = AccountEncoding::from_config(config)?;
    let filters = match config.get("filters") {
        Some(Value::Array(fs)) if fs.len() > 4 => return Err(RpcError::invalid_params("Too many filters provided; max 4")),
        Some(Value::Array(fs)) => fs.iter().map(Filter::parse).collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(RpcError::invalid_params("Invalid filters: expected an array")),
        None => Vec::new(),
    };
    let _permit = node.heavy_permit().map_err(busy)?;
    let chain = node.chain();
    let mut budget = ResponseBudget::new(node);
    let mut out = Vec::new();
    let mut result = Ok(());
    chain.rollup.scan_accounts_while(|pubkey, account| {
        if account.owner() == &program && filters.iter().all(|f| f.matches(account.data())) {
            if let Err(e) = budget.charge(enc.data_len(account)) {
                result = Err(e);
                return false;
            }
            out.push(json!({"pubkey": pubkey.to_string(), "account": encode_account(account, &enc)}));
        }
        true
    });
    result?;
    let value = Value::Array(out);
    Ok(if config.bool("withContext") { with_context(&chain, value) } else { value })
}

/// `getAccountProof(pubkey, {slot?})`: the account's leaf, position and sibling
/// path in the state root of a snapshot slot (the newest if `slot` is omitted),
/// plus the account itself. The account is today's, and only returned if it is
/// unchanged since that slot (its leaf still matches): otherwise use a later slot.
/// What `neuron_bridge`'s `finalize_withdrawal` checks on Solana.
fn get_account_proof(node: &Node, p: Params) -> RpcResult {
    let pubkey = p.pubkey_at(0)?;
    let slot = p.config(1).get("slot").map(|v| v.as_u64().ok_or_else(|| RpcError::invalid_params("Invalid slot"))).transpose()?;
    let _permit = node.heavy_permit().map_err(busy)?;
    // Take what we need under the chain lock, then build the proof (O(accounts)
    // hashing) without holding it, so block production never waits on a proof.
    let (snapshot, current) = {
        let chain = node.chain();
        let snapshot = match slot {
            Some(slot) => chain.proof_snapshot(slot),
            None => chain.latest_proof_snapshot(),
        };
        let Some(snapshot) = snapshot else {
            let kept = chain.proof_snapshot_slots();
            let message = match slot {
                Some(slot) => format!("No proof snapshot for slot {slot}; snapshots are kept for slots {kept:?}"),
                None => "No proof snapshots: the node keeps them at settlement checkpoint slots ([settlement] in its config)".into(),
            };
            return Err(RpcError::new(BLOCK_NOT_AVAILABLE, message));
        };
        (snapshot, chain.rollup.get_account(&pubkey))
    };
    let Some(proof) = snapshot.prove(&pubkey) else {
        return Err(RpcError::invalid_params(format!("Account {pubkey} is not in the state at slot {}", snapshot.slot)));
    };
    let unchanged = current.as_ref().is_some_and(|a| neuron_sequencer::state_root::account_hash(&pubkey, a) == proof.leaf);
    let Some(account) = current.filter(|_| unchanged) else {
        return Err(RpcError::invalid_params(format!(
            "Account {pubkey} changed after slot {}; prove it against a later snapshot",
            snapshot.slot
        )));
    };
    // No config: base64, whole account.
    let enc = AccountEncoding::from_config(Config(None))?;
    Ok(json!({
        "slot": proof.slot,
        "stateRoot": hex::encode(proof.state_root),
        "leaf": hex::encode(proof.leaf),
        "leafIndex": proof.leaf_index,
        "leafCount": proof.leaf_count,
        "proof": proof.proof.iter().map(hex::encode).collect::<Vec<_>>(),
        "account": encode_account(&account, &enc),
    }))
}

fn busy(e: crate::node::Busy) -> RpcError {
    RpcError::new(INTERNAL_ERROR, e.to_string())
}

fn is_token_program(owner: &Pubkey) -> bool {
    owner == &TOKEN_PROGRAM || owner == &TOKEN_2022_PROGRAM
}

/// `amount` in base units → Solana's ui amount (number and trimmed string).
fn ui_token_amount(amount: u64, decimals: u8) -> Value {
    let s = if decimals == 0 {
        amount.to_string()
    } else {
        let digits = format!("{:0>width$}", amount, width = decimals as usize + 1);
        let (int, frac) = digits.split_at(digits.len() - decimals as usize);
        let frac = frac.trim_end_matches('0');
        if frac.is_empty() { int.to_string() } else { format!("{int}.{frac}") }
    };
    json!({
        "amount": amount.to_string(),
        "decimals": decimals,
        "uiAmount": amount as f64 / 10f64.powi(decimals as i32),
        "uiAmountString": s,
    })
}

fn mint_decimals(chain: &Chain, mint: &Pubkey) -> Result<u8, RpcError> {
    let account = chain
        .rollup
        .get_account(mint)
        .filter(|a| is_token_program(a.owner()) && a.data().len() >= 82)
        .ok_or_else(|| RpcError::invalid_params("Invalid param: could not find mint"))?;
    Ok(account.data()[44])
}

fn get_token_account_balance(chain: &Chain, p: Params) -> RpcResult {
    let pubkey = p.pubkey_at(0)?;
    let account = chain
        .rollup
        .get_account(&pubkey)
        .filter(|a| is_token_program(a.owner()) && a.data().len() >= 165)
        .ok_or_else(|| RpcError::invalid_params("Invalid param: not a Token account"))?;
    let data = account.data();
    let mint = Pubkey::try_from(&data[0..32]).unwrap();
    let amount = u64::from_le_bytes(data[64..72].try_into().unwrap());
    Ok(with_context(chain, ui_token_amount(amount, mint_decimals(chain, &mint)?)))
}

fn get_token_supply(chain: &Chain, p: Params) -> RpcResult {
    let mint = p.pubkey_at(0)?;
    let account = chain
        .rollup
        .get_account(&mint)
        .filter(|a| is_token_program(a.owner()) && a.data().len() >= 82)
        .ok_or_else(|| RpcError::invalid_params("Invalid param: not a Token mint"))?;
    let data = account.data();
    let supply = u64::from_le_bytes(data[36..44].try_into().unwrap());
    Ok(with_context(chain, ui_token_amount(supply, data[44])))
}

fn get_token_accounts_by_owner(node: &Node, p: Params) -> RpcResult {
    let owner = p.pubkey_at(0)?;
    let filter = p.at(1).ok_or_else(|| RpcError::invalid_params("Invalid params: missing mint or programId"))?;
    let mint = filter.get("mint").map(parse_pubkey).transpose()?;
    let program = filter.get("programId").map(parse_pubkey).transpose()?;
    if mint.is_none() && program.is_none() {
        return Err(RpcError::invalid_params("Invalid params: expected mint or programId"));
    }
    let enc = AccountEncoding::from_config(p.config(2))?;
    let _permit = node.heavy_permit().map_err(busy)?;
    let chain = node.chain();
    let mut budget = ResponseBudget::new(node);
    let mut out = Vec::new();
    let mut result = Ok(());
    chain.rollup.scan_accounts_while(|pubkey, account| {
        let data = account.data();
        if !is_token_program(account.owner()) || data.len() < 165 || data[32..64] != owner.to_bytes() {
            return true;
        }
        if program.is_some_and(|p| &p != account.owner()) || mint.is_some_and(|m| data[0..32] != m.to_bytes()) {
            return true;
        }
        // Mints and multisigs are not 165+ bytes with an owner at 32..64 and state at 108.
        if data[108] == 0 {
            return true;
        }
        if let Err(e) = budget.charge(enc.data_len(account)) {
            result = Err(e);
            return false;
        }
        out.push(json!({"pubkey": pubkey.to_string(), "account": encode_account(account, &enc)}));
        true
    });
    result?;
    Ok(with_context(&chain, Value::Array(out)))
}

// ---------- transactions ----------

/// Decode a wire transaction. Sizes are checked before decoding: the encoded length,
/// then the decoded length (`MAX_TRANSACTION_SIZE`).
fn decode_transaction(encoded: &str, encoding: &str) -> Result<Transaction, RpcError> {
    let too_large = |what: &str, len: usize, max: usize| {
        RpcError::invalid_params(format!("{what} transaction too large: {len} bytes (max: {what} {max} bytes)"))
    };
    let bytes = match encoding {
        "base58" if encoded.len() > MAX_BASE58_SIZE => {
            return Err(RpcError::invalid_params(format!(
                "base58 encoded transaction too large: {} bytes (max: encoded/raw {MAX_BASE58_SIZE}/1232); use base64 for larger transactions",
                encoded.len()
            )))
        }
        "base58" => bs58::decode(encoded)
            .into_vec()
            .map_err(|e| RpcError::invalid_params(format!("invalid base58 encoding: {e}")))?,
        "base64" if encoded.len() > MAX_BASE64_SIZE => return Err(too_large("base64 encoded", encoded.len(), MAX_BASE64_SIZE)),
        "base64" => unb64(encoded).map_err(|e| RpcError::invalid_params(format!("invalid base64 encoding: {e}")))?,
        other => return Err(RpcError::invalid_params(format!("unsupported encoding: {other}. Supported encodings: base58, base64"))),
    };
    if bytes.len() > MAX_TRANSACTION_SIZE {
        return Err(too_large("decoded", bytes.len(), MAX_TRANSACTION_SIZE));
    }
    let versioned: VersionedTransaction = bincode::deserialize(&bytes)
        .map_err(|e| RpcError::invalid_params(format!("failed to deserialize VersionedTransaction: {e}")))?;
    versioned
        .into_legacy_transaction()
        .ok_or_else(|| RpcError::invalid_params("Transaction version (0) is not supported: the Neuron rollup accepts legacy transactions"))
}

fn return_data_json(sim: &Simulation) -> Value {
    match &sim.outcome.return_data {
        Some(r) => json!({"programId": r.program_id.to_string(), "data": [b64(&r.data), "base64"]}),
        None => Value::Null,
    }
}

fn simulation_json(sim: &Simulation, accounts: Value, replacement: Value, inner: Value) -> Value {
    let o = &sim.outcome;
    json!({
        "err": err_value(&o.status),
        "logs": o.logs,
        "accounts": accounts,
        "unitsConsumed": o.compute_units,
        "returnData": return_data_json(sim),
        "innerInstructions": inner,
        "replacementBlockhash": replacement,
        "fee": if o.processed { json!(o.fee) } else { Value::Null },
        "preBalances": o.pre_balances,
        "postBalances": o.post_balances,
    })
}

/// A signature that is wrong or missing: Agave's code and message, then the rollup's reason
/// when it has one (a post-quantum attestation the signer's key requires, say).
fn signature_failure(detail: Option<&str>) -> RpcError {
    let message = "Transaction signature verification failure";
    match detail {
        Some(detail) => RpcError::new(TRANSACTION_SIGNATURE_VERIFICATION_FAILURE, format!("{message}: {detail}")),
        None => RpcError::new(TRANSACTION_SIGNATURE_VERIFICATION_FAILURE, message),
    }
}

/// The reason a simulated transaction was refused before execution, when the rollup gave
/// one: it is such an outcome's one log line.
fn refusal_detail(logs: &[String]) -> Option<&str> {
    logs.first().and_then(|line| line.strip_prefix("Transaction rejected: "))
}

/// A transaction refused by the admission checks, as Agave reports each kind: bad
/// signatures -32003, malformed -32602, anything else -32002 with simulation-shaped data.
fn rejection_error(r: &Rejection) -> RpcError {
    match &r.error {
        TransactionError::SignatureFailure => signature_failure(r.detail.as_deref()),
        TransactionError::SanitizeFailure => RpcError::invalid_params(format!("invalid transaction: {r}")),
        e => RpcError {
            code: SEND_TRANSACTION_PREFLIGHT_FAILURE,
            message: format!("Transaction rejected: {r}"),
            data: Some(json!({
                "err": error_json(e),
                "logs": r.detail.iter().map(|d| format!("Transaction rejected: {d}")).collect::<Vec<_>>(),
                "accounts": null,
                "unitsConsumed": 0,
                "returnData": null,
                "innerInstructions": null,
                "replacementBlockhash": null,
            })),
        },
    }
}

/// sendTransaction. Whatever `skipPreflight` says, the transaction passes the same
/// admission checks a block applies before it is queued (`Node::submit`); preflight
/// additionally simulates it.
fn send_transaction(node: &Node, p: Params) -> RpcResult {
    let config = p.config(1);
    let tx = decode_transaction(p.str_at(0)?, config.str("encoding").unwrap_or("base58"))?;
    if tx.signatures.len() != tx.message.header.num_required_signatures as usize {
        return Err(RpcError::new(TRANSACTION_SIGNATURE_LEN_MISMATCH, "Transaction signature length mismatch"));
    }
    sanitize_transaction(&tx).map_err(|r| rejection_error(&r))?;
    if !config.bool("skipPreflight") {
        let sim = node.simulate(&tx, true).map_err(busy)?;
        match &sim.outcome.status {
            Ok(()) => {}
            Err(TransactionError::SignatureFailure) => return Err(signature_failure(refusal_detail(&sim.outcome.logs))),
            Err(e) => {
                return Err(RpcError {
                    code: SEND_TRANSACTION_PREFLIGHT_FAILURE,
                    message: format!("Transaction simulation failed: {e}"),
                    data: Some(json!({
                        "err": error_json(e),
                        "logs": sim.outcome.logs,
                        "accounts": null,
                        "unitsConsumed": sim.outcome.compute_units,
                        "returnData": null,
                        "innerInstructions": null,
                        "replacementBlockhash": null,
                    })),
                })
            }
        }
    }
    let signature = node.submit(tx).map_err(|e| match e {
        SubmitError::Rejected(r) => rejection_error(&r),
        e @ SubmitError::MempoolFull => RpcError::new(INTERNAL_ERROR, e.to_string()),
    })?;
    Ok(json!(signature.to_string()))
}

fn simulate_transaction(node: &Node, p: Params) -> RpcResult {
    let config = p.config(1);
    let mut tx = decode_transaction(p.str_at(0)?, config.str("encoding").unwrap_or("base58"))?;
    let sig_verify = config.bool("sigVerify");
    let replace = config.bool("replaceRecentBlockhash");
    if sig_verify && replace {
        return Err(RpcError::invalid_params("sigVerify may not be used with replaceRecentBlockhash"));
    }
    let account_addrs = match config.get("accounts") {
        Some(a) => {
            let addrs = a
                .get("addresses")
                .and_then(Value::as_array)
                .ok_or_else(|| RpcError::invalid_params("Invalid accounts config: expected addresses"))?
                .iter()
                .map(parse_pubkey)
                .collect::<Result<Vec<_>, _>>()?;
            let enc = AccountEncoding::from_config(Config(Some(a)))?;
            Some((addrs, enc))
        }
        None => None,
    };

    let _permit = node.heavy_permit().map_err(busy)?;
    let chain = node.chain();
    let replacement = if replace {
        tx.message.recent_blockhash = chain.rollup.latest_blockhash();
        json!({"blockhash": tx.message.recent_blockhash.to_string(), "lastValidBlockHeight": last_valid_block_height(chain.slot())})
    } else {
        Value::Null
    };
    let sim = chain.rollup.simulate(&tx, sig_verify);
    if sig_verify && sim.outcome.status == Err(TransactionError::SignatureFailure) {
        return Err(signature_failure(refusal_detail(&sim.outcome.logs)));
    }
    let accounts = match account_addrs {
        Some((addrs, enc)) => Value::Array(
            addrs
                .iter()
                .map(|addr| {
                    let account = match sim.post_accounts.iter().find(|(k, _)| k == addr) {
                        Some((_, a)) => a.clone(),
                        None => chain.rollup.get_account(addr),
                    };
                    account.map(|a| encode_account(&a, &enc)).unwrap_or(Value::Null)
                })
                .collect(),
        ),
        None => Value::Null,
    };
    let inner = if config.bool("innerInstructions") {
        inner_instructions_json(&sim.outcome.inner_instructions, &tx.message, false)
    } else {
        Value::Null
    };
    Ok(with_context(&chain, simulation_json(&sim, accounts, replacement, inner)))
}

fn get_signature_statuses(chain: &Chain, p: Params) -> RpcResult {
    let sigs = p.array_at(0)?;
    if sigs.len() > 256 {
        return Err(RpcError::invalid_params("Too many inputs provided; max 256"));
    }
    let mut values = Vec::with_capacity(sigs.len());
    for s in sigs {
        let signature = parse_signature(s)?;
        values.push(match chain.status(&signature) {
            Some(st) => {
                let status: Result<(), TransactionError> = st.err.clone().map_or(Ok(()), Err);
                json!({
                    "slot": st.slot,
                    "confirmations": null,
                    "err": err_value(&status),
                    "status": status_value(&status),
                    "confirmationStatus": "finalized",
                })
            }
            None => Value::Null,
        });
    }
    Ok(with_context(chain, Value::Array(values)))
}

fn get_transaction(chain: &Chain, p: Params) -> RpcResult {
    let signature = parse_signature(p.at(0).unwrap_or(&Value::Null))?;
    // The second param may be a config object or (deprecated) an encoding string.
    let encoding = match p.at(1) {
        Some(Value::String(s)) => s.as_str(),
        _ => p.config(1).str("encoding").unwrap_or("json"),
    };
    match chain.get_transaction(&signature) {
        Some(t) => transaction_json(&t, encoding),
        None => Ok(Value::Null),
    }
}

/// `getTransaction` shape (what web3.js's `GetTransactionRpcResult` expects).
pub fn transaction_json(t: &IndexedTx, encoding: &str) -> RpcResult {
    let mut v = transaction_with_meta_json(t, encoding)?;
    v["slot"] = json!(t.slot);
    v["blockTime"] = json!(t.block_time);
    Ok(v)
}

/// One transaction as getTransaction and getBlock show it: `{transaction, meta, version}`.
pub fn transaction_with_meta_json(t: &IndexedTx, encoding: &str) -> RpcResult {
    let o = &t.outcome;
    let message = &t.tx.message;
    let inner = inner_instructions_json(&o.inner_instructions, message, encoding == "jsonParsed");
    let transaction = match encoding {
        "json" => json!({
            "signatures": t.tx.signatures.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            "message": message_json(message),
        }),
        "jsonParsed" => json!({
            "signatures": t.tx.signatures.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            "message": parsed_message_json(message),
        }),
        "base64" => json!([b64(&bincode::serialize(&t.tx).unwrap()), "base64"]),
        "base58" => json!([bs58::encode(bincode::serialize(&t.tx).unwrap()).into_string(), "base58"]),
        other => return Err(RpcError::invalid_params(format!("Invalid encoding: {other}"))),
    };
    let mut meta = json!({
        "err": err_value(&o.status),
        "status": status_value(&o.status),
        "fee": o.fee,
        "preBalances": o.pre_balances,
        "postBalances": o.post_balances,
        "innerInstructions": inner,
        "logMessages": o.logs,
        "preTokenBalances": [],
        "postTokenBalances": [],
        "rewards": [],
        "loadedAddresses": {"writable": [], "readonly": []},
        "computeUnitsConsumed": o.compute_units,
    });
    if let Some(r) = &o.return_data {
        meta["returnData"] = json!({"programId": r.program_id.to_string(), "data": [b64(&r.data), "base64"]});
    }
    Ok(json!({
        "version": "legacy",
        "transaction": transaction,
        "meta": meta,
    }))
}

/// Solana's `meta.innerInstructions`: one entry per top-level instruction that made
/// CPIs, `[{index, instructions: [{programIdIndex, accounts, data, stackHeight}]}]`
/// (or, for jsonParsed, partially decoded with pubkeys).
pub fn inner_instructions_json(list: &InnerInstructionsList, m: &Message, parsed: bool) -> Value {
    let key = |i: u8| m.account_keys.get(i as usize).map(|k| k.to_string()).unwrap_or_default();
    Value::Array(
        list.iter()
            .enumerate()
            .filter(|(_, ixs)| !ixs.is_empty())
            .map(|(index, ixs)| {
                let instructions: Vec<Value> = ixs
                    .iter()
                    .map(|inner| {
                        let ix = &inner.instruction;
                        let data = bs58::encode(&ix.data).into_string();
                        if parsed {
                            json!({
                                "programId": key(ix.program_id_index),
                                "accounts": ix.accounts.iter().map(|&a| key(a)).collect::<Vec<_>>(),
                                "data": data,
                                "stackHeight": inner.stack_height,
                            })
                        } else {
                            json!({
                                "programIdIndex": ix.program_id_index,
                                "accounts": ix.accounts,
                                "data": data,
                                "stackHeight": inner.stack_height,
                            })
                        }
                    })
                    .collect();
                json!({"index": index, "instructions": instructions})
            })
            .collect(),
    )
}

fn message_json(m: &Message) -> Value {
    json!({
        "accountKeys": m.account_keys.iter().map(|k| k.to_string()).collect::<Vec<_>>(),
        "header": {
            "numRequiredSignatures": m.header.num_required_signatures,
            "numReadonlySignedAccounts": m.header.num_readonly_signed_accounts,
            "numReadonlyUnsignedAccounts": m.header.num_readonly_unsigned_accounts,
        },
        "instructions": m.instructions.iter().map(|ix| json!({
            "programIdIndex": ix.program_id_index,
            "accounts": ix.accounts,
            "data": bs58::encode(&ix.data).into_string(),
            "stackHeight": null,
        })).collect::<Vec<_>>(),
        "recentBlockhash": m.recent_blockhash.to_string(),
    })
}

/// `[{pubkey, signer, writable, source}]`, as jsonParsed and getBlock's accounts mode show keys.
fn annotated_account_keys(m: &Message) -> Value {
    Value::Array(
        m.account_keys
            .iter()
            .enumerate()
            .map(|(i, k)| {
                json!({
                    "pubkey": k.to_string(),
                    "signer": m.is_signer(i),
                    "writable": m.is_maybe_writable(i, Some(reserved_account_keys())),
                    "source": "transaction",
                })
            })
            .collect(),
    )
}

/// jsonParsed without program-specific parsers: every instruction partially decoded.
fn parsed_message_json(m: &Message) -> Value {
    json!({
        "accountKeys": annotated_account_keys(m),
        "instructions": m.instructions.iter().map(|ix| json!({
            "programId": m.account_keys[ix.program_id_index as usize].to_string(),
            "accounts": ix.accounts.iter().map(|&a| m.account_keys[a as usize].to_string()).collect::<Vec<_>>(),
            "data": bs58::encode(&ix.data).into_string(),
            "stackHeight": null,
        })).collect::<Vec<_>>(),
        "recentBlockhash": m.recent_blockhash.to_string(),
    })
}

// ---------- blocks ----------

#[derive(Clone, Copy, PartialEq)]
enum TransactionDetails {
    Full,
    Accounts,
    Signatures,
    None,
}

fn block_cleaned_up(slot: u64, first_available: u64) -> RpcError {
    RpcError::new(
        BLOCK_CLEANED_UP,
        format!("Block {slot} cleaned up, does not exist on node. First available block: {first_available}"),
    )
}

/// getBlock, shaped like Agave's (and what web3.js's getBlock / getParsedBlock /
/// getBlockSignatures parse), plus `neuron: {stateRoot, txRoot}` (hex): with them the
/// blockhash can be recomputed as sha256("neuron-block-v2" || previousBlockhash ||
/// slot LE || blockTime LE || stateRoot || txRoot). Every slot from genesis to the tip
/// is a block, empty heartbeat blocks included.
fn get_block(node: &Node, p: Params) -> RpcResult {
    let slot = p.u64_at(0)?;
    // A config object, or (deprecated) an encoding string.
    let (encoding, config) = match p.at(1) {
        Some(Value::String(s)) => (s.as_str(), Config(None)),
        _ => {
            let c = p.config(1);
            (c.str("encoding").unwrap_or("json"), c)
        }
    };
    if !matches!(encoding, "json" | "jsonParsed" | "base64" | "base58") {
        return Err(RpcError::invalid_params(format!("Invalid encoding: {encoding}. Supported: json, jsonParsed, base58, base64")));
    }
    let details = match config.str("transactionDetails").unwrap_or("full") {
        "full" => TransactionDetails::Full,
        "accounts" => TransactionDetails::Accounts,
        "signatures" => TransactionDetails::Signatures,
        "none" => TransactionDetails::None,
        other => {
            return Err(RpcError::invalid_params(format!(
                "Invalid transactionDetails: {other}. Supported: full, accounts, signatures, none"
            )))
        }
    };
    let rewards = config.get("rewards").and_then(Value::as_bool).unwrap_or(true);

    // Take what's needed under the chain lock; encode after releasing it.
    let (header, txs) = {
        let chain = node.chain();
        if slot > chain.slot() {
            return Err(RpcError::new(BLOCK_NOT_AVAILABLE, format!("Block not available for slot {slot}")));
        }
        let first = chain.first_available_slot();
        if slot < first {
            return Err(block_cleaned_up(slot, first));
        }
        let header = chain.header(slot).cloned().expect("a header for every slot up to the tip");
        let txs = if details == TransactionDetails::None { Vec::new() } else { chain.block_transactions(slot) };
        (header, txs)
    };

    let mut block = json!({
        "blockhash": header.blockhash.to_string(),
        "previousBlockhash": header.parent_blockhash.to_string(),
        "parentSlot": slot.saturating_sub(1),
        "blockHeight": slot,
        "blockTime": header.unix_timestamp,
        "neuron": {
            "stateRoot": hex::encode(header.state_root),
            "txRoot": hex::encode(header.transactions_root),
        },
    });
    match details {
        TransactionDetails::Full => {
            // A block can hold 2,000 transactions of up to 64 KiB each: bound the response.
            let limit = node.options.rpc.max_response_bytes;
            let size: usize = txs
                .iter()
                .map(|t| {
                    let wire = bincode::serialized_size(&t.tx).unwrap_or(0) as usize;
                    let logs: usize = t.outcome.logs.iter().map(String::len).sum();
                    wire + logs + TX_RESPONSE_OVERHEAD
                })
                .sum();
            if size > limit {
                return Err(RpcError::new(
                    SCAN_ERROR,
                    format!(
                        "Block {slot} is too large to return with transactionDetails \"full\" (over {limit} bytes); \
                         use \"signatures\" and getTransaction"
                    ),
                ));
            }
            let transactions = txs.iter().map(|t| transaction_with_meta_json(t, encoding)).collect::<Result<Vec<_>, _>>()?;
            block["transactions"] = Value::Array(transactions);
        }
        TransactionDetails::Accounts => {
            block["transactions"] = Value::Array(txs.iter().map(|t| accounts_mode_json(t)).collect());
        }
        TransactionDetails::Signatures => {
            block["signatures"] = json!(txs.iter().map(|t| t.outcome.signature.to_string()).collect::<Vec<_>>());
        }
        TransactionDetails::None => {}
    }
    if rewards {
        block["rewards"] = json!([]);
    }
    Ok(block)
}

/// getBlock's `transactionDetails: "accounts"`: keys and balances, no instructions.
fn accounts_mode_json(t: &IndexedTx) -> Value {
    let o = &t.outcome;
    json!({
        "transaction": {
            "accountKeys": annotated_account_keys(&t.tx.message),
            "signatures": t.tx.signatures.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        },
        "meta": {
            "err": err_value(&o.status),
            "status": status_value(&o.status),
            "fee": o.fee,
            "preBalances": o.pre_balances,
            "postBalances": o.post_balances,
            "preTokenBalances": [],
            "postTokenBalances": [],
        },
        "version": "legacy",
    })
}

/// getBlocks(start, end?) and getBlocksWithLimit(start, limit): the slots with a block,
/// which here is every slot from `first_available_slot` to the tip.
fn get_blocks(chain: &Chain, p: Params, with_limit: bool) -> RpcResult {
    let start = p.u64_at(0)?;
    let end = if with_limit {
        BlocksEnd::Limit(p.u64_at(1)?)
    } else {
        // The second param is the end slot, or the config object when it's omitted.
        match p.at(1) {
            Some(v) if v.is_number() => BlocksEnd::Slot(Some(
                v.as_u64().ok_or_else(|| RpcError::invalid_params("Invalid params: expected an integer at position 1"))?,
            )),
            _ => BlocksEnd::Slot(None),
        }
    };
    Ok(match block_range(start, end, chain.slot(), chain.first_available_slot())? {
        Some((first, last)) => json!((first..=last).collect::<Vec<u64>>()),
        None => json!([]),
    })
}

#[derive(Clone, Copy, Debug)]
pub enum BlocksEnd {
    /// getBlocks' end slot (inclusive); `None`: start + 500,000.
    Slot(Option<u64>),
    /// getBlocksWithLimit's limit.
    Limit(u64),
}

/// The inclusive slot range getBlocks / getBlocksWithLimit return (`None`: empty), with
/// Agave's checks: `end` is clamped to the tip *before* the 500,000-slot range check,
/// and a limit over 500,000 is refused. Slots before `first` (pruned) are left out.
pub fn block_range(start: u64, end: BlocksEnd, tip: u64, first: u64) -> Result<Option<(u64, u64)>, RpcError> {
    let end = match end {
        BlocksEnd::Limit(limit) => {
            if limit > MAX_BLOCKS_RANGE {
                return Err(RpcError::invalid_params(format!("Limit too large; max {MAX_BLOCKS_RANGE}")));
            }
            if limit == 0 {
                return Ok(None);
            }
            start.max(first).saturating_add(limit - 1).min(tip)
        }
        BlocksEnd::Slot(end) => {
            let end = end.unwrap_or_else(|| start.saturating_add(MAX_BLOCKS_RANGE)).min(tip);
            if end < start {
                return Ok(None);
            }
            if end - start > MAX_BLOCKS_RANGE {
                return Err(RpcError::invalid_params(format!("Slot range too large; max {MAX_BLOCKS_RANGE}")));
            }
            end
        }
    };
    let start = start.max(first);
    Ok((start <= end).then_some((start, end)))
}

/// getSignaturesForAddress: landed transactions with `address` among their account
/// keys, newest first. `memo` is always null (memo program instructions aren't parsed).
fn get_signatures_for_address(chain: &Chain, p: Params) -> RpcResult {
    let address = p.pubkey_at(0)?;
    let config = p.config(1);
    let limit = match config.get("limit") {
        None => MAX_SIGNATURES_FOR_ADDRESS,
        Some(v) => v.as_u64().ok_or_else(|| RpcError::invalid_params(format!("Invalid limit; max {MAX_SIGNATURES_FOR_ADDRESS}")))?,
    };
    if limit == 0 || limit > MAX_SIGNATURES_FOR_ADDRESS {
        return Err(RpcError::invalid_params(format!("Invalid limit; max {MAX_SIGNATURES_FOR_ADDRESS}")));
    }
    let before = config.get("before").map(parse_signature).transpose()?;
    let until = config.get("until").map(parse_signature).transpose()?;
    let txs = chain.signatures_for_address(&address, limit as usize, before.as_ref(), until.as_ref());
    Ok(Value::Array(
        txs.iter()
            .map(|t| {
                json!({
                    "signature": t.outcome.signature.to_string(),
                    "slot": t.slot,
                    "err": err_value(&t.outcome.status),
                    "memo": null,
                    "blockTime": t.block_time,
                    "confirmationStatus": "finalized",
                })
            })
            .collect(),
    ))
}

fn request_airdrop(node: &Node, p: Params) -> RpcResult {
    let to = p.pubkey_at(0)?;
    let lamports = p.u64_at(1)?;
    match node.request_airdrop(&to, lamports) {
        Ok(signature) => Ok(json!(signature.to_string())),
        Err(e @ AirdropError::TooLarge { .. }) => Err(RpcError::invalid_params(e.to_string())),
        Err(e @ (AirdropError::Failed(..) | AirdropError::Busy)) => Err(RpcError::new(INTERNAL_ERROR, e.to_string())),
        Err(e) => Err(RpcError::new(INVALID_REQUEST, e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_amounts_are_trimmed_like_solana() {
        assert_eq!(ui_token_amount(1_500_000, 6)["uiAmountString"], "1.5");
        assert_eq!(ui_token_amount(1_000_000, 6)["uiAmountString"], "1");
        assert_eq!(ui_token_amount(5, 6)["uiAmountString"], "0.000005");
        assert_eq!(ui_token_amount(0, 2)["uiAmountString"], "0");
        assert_eq!(ui_token_amount(42, 0)["uiAmountString"], "42");
        assert_eq!(ui_token_amount(1_500_000, 6)["amount"], "1500000");
    }

    #[test]
    fn block_ranges_follow_agave() {
        let tip = 2_000_000;
        let range = |start, end| block_range(start, BlocksEnd::Slot(end), tip, 0);
        assert_eq!(range(10, Some(20)).unwrap(), Some((10, 20)));
        assert_eq!(range(10, Some(10)).unwrap(), Some((10, 10)));
        assert_eq!(range(20, Some(10)).unwrap(), None);
        // The cap: at most 500,000 slots past start (500,001 slots), else -32602.
        assert_eq!(range(0, Some(500_000)).unwrap(), Some((0, 500_000)));
        let err = range(0, Some(500_001)).unwrap_err();
        assert_eq!((err.code, err.message.as_str()), (INVALID_PARAMS, "Slot range too large; max 500000"));
        // No end: start + 500,000.
        assert_eq!(range(7, None).unwrap(), Some((7, 500_007)));
        // `end` is clamped to the tip before the check, as Agave does.
        assert_eq!(block_range(0, BlocksEnd::Slot(Some(u64::MAX)), 100, 0).unwrap(), Some((0, 100)));
        assert_eq!(block_range(1_999_000, BlocksEnd::Slot(Some(5_000_000)), tip, 0).unwrap(), Some((1_999_000, tip)));
        assert!(block_range(0, BlocksEnd::Slot(Some(5_000_000)), tip, 0).is_err());
        assert_eq!(block_range(tip + 1, BlocksEnd::Slot(None), tip, 0).unwrap(), None);
        // Pruned slots are left out.
        assert_eq!(block_range(0, BlocksEnd::Slot(Some(50)), 100, 40).unwrap(), Some((40, 50)));
        assert_eq!(block_range(0, BlocksEnd::Slot(Some(30)), 100, 40).unwrap(), None);

        let limit = |start, limit| block_range(start, BlocksEnd::Limit(limit), tip, 0);
        assert_eq!(limit(5, 3).unwrap(), Some((5, 7)));
        assert_eq!(limit(5, 0).unwrap(), None);
        assert_eq!(limit(tip - 1, 10).unwrap(), Some((tip - 1, tip)));
        assert_eq!(limit(0, 500_000).unwrap(), Some((0, 499_999)));
        let err = limit(0, 500_001).unwrap_err();
        assert_eq!((err.code, err.message.as_str()), (INVALID_PARAMS, "Limit too large; max 500000"));
        assert_eq!(block_range(0, BlocksEnd::Limit(5), 100, 40).unwrap(), Some((40, 44)));
    }

    #[test]
    fn transaction_errors_use_solana_json() {
        use solana_instruction::error::InstructionError;
        let e = TransactionError::InstructionError(0, InstructionError::Custom(6002));
        assert_eq!(error_json(&e), json!({"InstructionError": [0, {"Custom": 6002}]}));
        assert_eq!(error_json(&TransactionError::BlockhashNotFound), json!("BlockhashNotFound"));
        assert_eq!(e.to_string(), "Error processing Instruction 0: custom program error: 0x1772");
    }
}

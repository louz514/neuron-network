//! Checkpoints to the `neuron_settlement` Anchor program on Solana.
//!
//! The poster runs beside block production, never in its path: it watches the
//! latest block and, every `every_blocks` blocks, posts `(slot, blockhash,
//! state_root)` linked to the previous checkpoint. A slow or unreachable Solana
//! only delays checkpoints. It retries with backoff and resyncs from the on-chain
//! `RollupState` after restarts and `WrongParent`/`SlotNotIncreasing` errors.
//!
//! `solana_rpc_url` is usually a private provider URL with an API key. It is never
//! logged with its credentials: every log line and error from here goes through a
//! `Redactor` (client errors embed the request URL).

use {
    crate::{config::SettlementConfig, node::Tip, util::Redactor},
    anyhow::{anyhow, bail, Result},
    log::{error, info, warn},
    sha2::{Digest, Sha256},
    solana_commitment_config::CommitmentConfig,
    solana_hash::Hash,
    solana_instruction::{error::InstructionError, AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_loader_v3_interface::get_program_data_address,
    solana_pubkey::Pubkey,
    solana_rpc_client::{http_sender::HttpSender, nonblocking::rpc_client::RpcClient, rpc_client::RpcClientConfig},
    solana_rpc_client_api::client_error::Error as ClientError,
    solana_sdk_ids::system_program,
    solana_signature::Signature,
    solana_signer::Signer,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{fmt::Display, sync::Arc, time::Duration},
    tokio::sync::watch,
};

pub const PROGRAM_ID: Pubkey = Pubkey::from_str_const("GkewMsEjtawJfjikMb3EajZFgfSQdZpLXBxxVKTv3yqu");
pub const ROLLUP_SEED: &[u8] = b"rollup";

pub const ERR_PAUSED: u32 = 6000;
pub const ERR_SLOT_NOT_INCREASING: u32 = 6001;
pub const ERR_WRONG_PARENT: u32 = 6002;
pub const ERR_UNKNOWN_CHECKPOINT: u32 = 6003;
pub const ERR_SLOT_GAP_TOO_LARGE: u32 = 6004;
pub const ERR_LATEST_INVALIDATED: u32 = 6010;
/// A checkpoint may be at most this many slots past the latest one.
pub const MAX_SLOT_GAP: u64 = 1_000_000;

/// Anchor instruction discriminator: `sha256("global:<name>")[..8]`.
pub fn discriminator(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

/// Anchor account discriminator: `sha256("account:<Name>")[..8]`.
pub fn account_discriminator(name: &str) -> [u8; 8] {
    Sha256::digest(format!("account:{name}").as_bytes())[..8].try_into().unwrap()
}

/// The rollup's state PDA: `["rollup", chain_id as u64 LE]`.
pub fn rollup_pda(chain_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[ROLLUP_SEED, &chain_id.to_le_bytes()], &PROGRAM_ID)
}

/// Only the program's upgrade authority may initialize, so `initialize` also takes the
/// program and its programdata account (loader-v3) to check `admin` against.
pub fn initialize_ix(
    admin: &Pubkey,
    chain_id: u64,
    sequencer: &Pubkey,
    genesis_blockhash: [u8; 32],
    genesis_state_root: [u8; 32],
) -> Instruction {
    let mut data = discriminator("initialize").to_vec();
    data.extend_from_slice(&chain_id.to_le_bytes());
    data.extend_from_slice(sequencer.as_ref());
    data.extend_from_slice(&genesis_blockhash);
    data.extend_from_slice(&genesis_state_root);
    Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*admin, true),
            AccountMeta::new(rollup_pda(chain_id).0, false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
            AccountMeta::new_readonly(get_program_data_address(&PROGRAM_ID), false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
        data,
    }
}

pub fn post_checkpoint_ix(
    sequencer: &Pubkey,
    chain_id: u64,
    slot: u64,
    blockhash: [u8; 32],
    state_root: [u8; 32],
    prev_blockhash: [u8; 32],
) -> Instruction {
    let mut data = discriminator("post_checkpoint").to_vec();
    data.extend_from_slice(&slot.to_le_bytes());
    data.extend_from_slice(&blockhash);
    data.extend_from_slice(&state_root);
    data.extend_from_slice(&prev_blockhash);
    Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![AccountMeta::new_readonly(*sequencer, true), AccountMeta::new(rollup_pda(chain_id).0, false)],
        data,
    }
}

/// The fields of the on-chain `RollupState` the poster uses, at fixed offsets
/// (8..233). Later fields are appended, so the account may be longer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollupState {
    pub admin: Pubkey,
    pub sequencer: Pubkey,
    pub chain_id: u64,
    pub genesis_blockhash: [u8; 32],
    pub latest_slot: u64,
    pub latest_blockhash: [u8; 32],
    pub latest_state_root: [u8; 32],
    pub checkpoint_count: u64,
    pub chain: [u8; 32],
    pub last_posted_at: i64,
    pub paused: bool,
}

impl RollupState {
    pub const MIN_LEN: usize = 233;

    pub fn parse(data: &[u8]) -> Result<Self> {
        if data.len() < Self::MIN_LEN {
            bail!("RollupState account is {} bytes, expected at least {}", data.len(), Self::MIN_LEN);
        }
        if data[..8] != account_discriminator("RollupState") {
            bail!("account is not a RollupState (discriminator mismatch)");
        }
        let b32 = |r: std::ops::Range<usize>| -> [u8; 32] { data[r].try_into().unwrap() };
        let u64_at = |o: usize| u64::from_le_bytes(data[o..o + 8].try_into().unwrap());
        Ok(RollupState {
            admin: Pubkey::new_from_array(b32(8..40)),
            sequencer: Pubkey::new_from_array(b32(40..72)),
            chain_id: u64_at(72),
            genesis_blockhash: b32(80..112),
            latest_slot: u64_at(112),
            latest_blockhash: b32(120..152),
            latest_state_root: b32(152..184),
            checkpoint_count: u64_at(184),
            chain: b32(192..224),
            last_posted_at: u64_at(224) as i64,
            paused: data[232] != 0,
        })
    }
}

/// The settlement program's custom error code in a failed send, if any.
pub fn custom_error(err: &ClientError) -> Option<u32> {
    match err.get_transaction_error() {
        Some(TransactionError::InstructionError(_, InstructionError::Custom(code))) => Some(code),
        _ => None,
    }
}

pub struct Settlement {
    pub client: RpcClient,
    pub chain_id: u64,
    pub rollup: Pubkey,
    /// Strips `solana_rpc_url`'s credentials (and header values) from text.
    pub redactor: Redactor,
    url: String,
}

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

impl Settlement {
    /// A client for `solana_rpc_url`, sending `headers` with every request (the
    /// config has validated them).
    pub fn new(config: &SettlementConfig) -> Self {
        let mut headers = HttpSender::default_headers();
        for (name, value) in &config.headers {
            if let (Ok(name), Ok(mut value)) =
                (reqwest::header::HeaderName::from_bytes(name.as_bytes()), reqwest::header::HeaderValue::from_str(value))
            {
                value.set_sensitive(true);
                headers.insert(name, value);
            }
        }
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(RPC_TIMEOUT)
            .pool_idle_timeout(RPC_TIMEOUT)
            .build()
            .expect("build the settlement RPC client");
        let redactor = Redactor::new([config.solana_rpc_url.as_str()], config.headers.values().cloned());
        Settlement {
            client: RpcClient::new_sender(
                HttpSender::new_with_client(config.solana_rpc_url.clone(), http),
                RpcClientConfig::with_commitment(CommitmentConfig::confirmed()),
            ),
            chain_id: config.chain_id,
            rollup: rollup_pda(config.chain_id).0,
            url: redactor.redact(&config.solana_rpc_url),
            redactor,
        }
    }

    /// The Solana RPC URL, without credentials (safe to log).
    pub fn url(&self) -> &str {
        &self.url
    }

    /// `text` without credentials (safe to log).
    pub fn redact(&self, text: impl Display) -> String {
        self.redactor.redact(&text.to_string())
    }

    /// `None` if the rollup isn't initialized on Solana yet. Errors are redacted.
    pub async fn fetch_state(&self) -> Result<Option<RollupState>> {
        let response = self
            .client
            .get_account_with_commitment(&self.rollup, CommitmentConfig::confirmed())
            .await
            .map_err(|e| anyhow!(self.redact(format!("fetching RollupState: {e}"))))?;
        response.value.map(|a| RollupState::parse(&a.data)).transpose()
    }

    async fn send(&self, payer: &Keypair, ixs: &[Instruction]) -> Result<Signature, ClientError> {
        let blockhash = self.client.get_latest_blockhash().await?;
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &[payer], blockhash);
        self.client.send_and_confirm_transaction(&tx).await
    }

    pub async fn initialize(
        &self,
        admin: &Keypair,
        sequencer: &Pubkey,
        genesis_blockhash: [u8; 32],
        genesis_state_root: [u8; 32],
    ) -> Result<Signature, ClientError> {
        let ix = initialize_ix(&admin.pubkey(), self.chain_id, sequencer, genesis_blockhash, genesis_state_root);
        self.send(admin, &[ix]).await
    }

    pub async fn post_checkpoint(&self, sequencer: &Keypair, tip: &Tip, prev_blockhash: [u8; 32]) -> Result<Signature, ClientError> {
        let ix = post_checkpoint_ix(
            &sequencer.pubkey(),
            self.chain_id,
            tip.slot,
            tip.blockhash.to_bytes(),
            tip.state_root,
            prev_blockhash,
        );
        self.send(sequencer, &[ix]).await
    }
}

/// Our block at `slot`: (blockhash, state root). Used to check the on-chain checkpoint
/// is on our chain, and to post an earlier block when the tip is too far ahead.
pub type LocalBlock = Arc<dyn Fn(u64) -> Option<(Hash, [u8; 32])> + Send + Sync>;

const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// Post checkpoints until the tip channel closes. `sequencer` is read at startup
/// (`neuron-node` refuses to start if it can't be), so settlement never silently
/// turns itself off.
pub async fn run_poster(config: SettlementConfig, sequencer: Keypair, mut tips: watch::Receiver<Tip>, local_block: LocalBlock) {
    let settlement = Settlement::new(&config);
    info!(
        "settlement: posting every {} blocks to {} (rollup state {}, sequencer {})",
        config.every_blocks,
        settlement.url(),
        settlement.rollup,
        sequencer.pubkey()
    );

    // (latest_slot, latest_blockhash) as last seen on Solana; None = resync first.
    let mut onchain: Option<(u64, [u8; 32])> = None;
    let mut backoff = MIN_BACKOFF;
    let sleep_then = |backoff: &mut Duration| {
        let d = *backoff;
        *backoff = (*backoff * 2).min(MAX_BACKOFF);
        tokio::time::sleep(d)
    };

    loop {
        let (latest_slot, latest_blockhash) = match onchain {
            Some(s) => s,
            None => match settlement.fetch_state().await {
                Ok(Some(state)) => {
                    if state.sequencer != sequencer.pubkey() {
                        warn!(
                            "settlement: on-chain sequencer is {}, this node signs as {}; posts will fail",
                            state.sequencer,
                            sequencer.pubkey()
                        );
                    }
                    if state.paused {
                        warn!("settlement: checkpoints are paused by the admin; retrying");
                        sleep_then(&mut backoff).await;
                        continue;
                    }
                    // Refuse to extend a checkpoint chain that isn't ours.
                    match local_block(state.latest_slot).map(|(hash, _)| hash) {
                        Some(ours) if ours.to_bytes() != state.latest_blockhash => {
                            error!(
                                "settlement: on-chain checkpoint at slot {} has blockhash {}, ours is {}: \
                                 this data dir diverged from the settled chain; not posting",
                                state.latest_slot,
                                Hash::new_from_array(state.latest_blockhash),
                                ours
                            );
                            sleep_then(&mut backoff).await;
                            continue;
                        }
                        Some(_) => {}
                        None => {
                            // Settled past our tip: wait until we have that block, then
                            // resync so it gets checked before we extend it.
                            info!(
                                "settlement: on-chain checkpoint is at slot {}, local tip {}; waiting",
                                state.latest_slot,
                                tips.borrow().slot
                            );
                            while tips.borrow_and_update().slot < state.latest_slot {
                                if tips.changed().await.is_err() {
                                    return;
                                }
                            }
                            continue;
                        }
                    }
                    info!(
                        "settlement: synced, {} checkpoints, latest slot {}",
                        state.checkpoint_count, state.latest_slot
                    );
                    onchain = Some((state.latest_slot, state.latest_blockhash));
                    (state.latest_slot, state.latest_blockhash)
                }
                Ok(None) => {
                    warn!(
                        "settlement: rollup {} (chain_id {}) is not initialized; run `neuron-node init-settlement`",
                        settlement.rollup, config.chain_id
                    );
                    sleep_then(&mut backoff).await;
                    continue;
                }
                Err(e) => {
                    // fetch_state's errors are already redacted.
                    warn!("settlement: {e:#}; retrying in {backoff:?}");
                    sleep_then(&mut backoff).await;
                    continue;
                }
            },
        };

        // Wait until the tip is `every_blocks` past the last checkpoint.
        let tip = loop {
            let tip = *tips.borrow_and_update();
            if tip.slot >= latest_slot.saturating_add(config.every_blocks) {
                break Some(tip);
            }
            if tips.changed().await.is_err() {
                break None;
            }
        };
        let Some(mut tip) = tip else { return };
        // Post the latest block at a multiple of every_blocks: the node keeps proof
        // snapshots there (getAccountProof, bridge withdrawals). It is past the last
        // checkpoint, since the tip is at least every_blocks past it.
        let aligned = tip.slot - tip.slot % config.every_blocks;
        if aligned != tip.slot {
            match local_block(aligned) {
                Some((blockhash, state_root)) => tip = Tip { slot: aligned, blockhash, state_root },
                None => {
                    error!("settlement: no local block at slot {aligned}");
                    sleep_then(&mut backoff).await;
                    continue;
                }
            }
        }
        // The program rejects a checkpoint too far past the last one (after a long
        // outage): post the furthest block it accepts, then catch up from there.
        if tip.slot - latest_slot > MAX_SLOT_GAP {
            let slot = latest_slot + MAX_SLOT_GAP;
            match local_block(slot) {
                Some((blockhash, state_root)) => tip = Tip { slot, blockhash, state_root },
                None => {
                    error!("settlement: no local block at slot {slot}");
                    sleep_then(&mut backoff).await;
                    continue;
                }
            }
        }

        match settlement.post_checkpoint(&sequencer, &tip, latest_blockhash).await {
            Ok(signature) => {
                info!("settlement: checkpoint slot {} posted ({signature})", tip.slot);
                onchain = Some((tip.slot, tip.blockhash.to_bytes()));
                backoff = MIN_BACKOFF;
            }
            Err(e) => {
                let message = settlement.redact(&e);
                match custom_error(&e) {
                    Some(ERR_WRONG_PARENT) | Some(ERR_SLOT_NOT_INCREASING) => {
                        warn!("settlement: checkpoint slot {} rejected ({message}); resyncing in {backoff:?}", tip.slot);
                    }
                    Some(ERR_PAUSED) => warn!("settlement: paused by the admin"),
                    Some(ERR_SLOT_GAP_TOO_LARGE) => warn!("settlement: checkpoint slot {} is too far ahead; resyncing", tip.slot),
                    Some(ERR_LATEST_INVALIDATED) => {
                        warn!("settlement: the admin invalidated the latest checkpoint; nothing is posted until the admin rewinds")
                    }
                    _ => warn!("settlement: posting slot {} failed: {message}; retrying in {backoff:?}", tip.slot),
                }
                // The send may have landed despite the error: always resync. Back off
                // first, resyncs included: an RPC node whose view lags keeps answering
                // WrongParent, and resyncing at once against it would spin.
                onchain = None;
                sleep_then(&mut backoff).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(url: &str) -> SettlementConfig {
        SettlementConfig {
            solana_rpc_url: url.to_string(),
            chain_id: 1,
            sequencer_keypair: "unused.json".into(),
            every_blocks: 10,
            headers: [("x-api-key".to_string(), "HEADER-SECRET-9876".to_string())].into(),
            proof_snapshots: 32,
        }
    }

    #[test]
    fn the_rpc_url_is_logged_without_its_credentials() {
        let s = Settlement::new(&config("https://mainnet.helius-rpc.com/?api-key=0f2c9e4a-SECRET-1234"));
        assert_eq!(s.url(), "https://mainnet.helius-rpc.com/?api-key=***");
        let s = Settlement::new(&config("https://solana-mainnet.g.alchemy.com/v2/AbCdEf0123456789AbCdEf0123456789"));
        assert_eq!(s.url(), "https://solana-mainnet.g.alchemy.com/v2/***");
        assert_eq!(s.redact("x-api-key was HEADER-SECRET-9876"), "x-api-key was ***");
    }

    /// A real client error (connection refused) embeds the request URL; what we log doesn't.
    #[tokio::test]
    async fn client_errors_are_redacted() {
        let url = "http://127.0.0.1:1/?api-key=0f2c9e4a-SECRET-1234";
        let s = Settlement::new(&config(url));
        let raw = s.client.get_slot().await.unwrap_err().to_string();
        assert!(raw.contains("SECRET-1234"), "the raw error carries the key: {raw}");
        let redacted = s.redact(&raw);
        assert!(!redacted.contains("SECRET-1234") && redacted.contains("api-key=***"), "{redacted}");
        let err = format!("{:#}", s.fetch_state().await.unwrap_err());
        assert!(!err.contains("SECRET-1234") && err.contains("fetching RollupState"), "{err}");
    }

    #[test]
    fn discriminators_match_the_idl() {
        // From target/idl/neuron_settlement.json.
        assert_eq!(discriminator("initialize"), [175, 175, 109, 31, 13, 152, 155, 237]);
        assert_eq!(discriminator("post_checkpoint"), [185, 167, 107, 161, 228, 175, 244, 98]);
    }

    #[test]
    fn instruction_layouts() {
        let (admin, sequencer) = (Pubkey::new_unique(), Pubkey::new_unique());
        let ix = initialize_ix(&admin, 7, &sequencer, [1; 32], [2; 32]);
        assert_eq!(ix.program_id, PROGRAM_ID);
        assert_eq!(ix.data.len(), 8 + 8 + 32 + 32 + 32);
        assert_eq!(&ix.data[8..16], &7u64.to_le_bytes());
        assert_eq!(&ix.data[16..48], sequencer.as_ref());
        assert_eq!(&ix.data[48..80], &[1; 32]);
        assert_eq!(&ix.data[80..112], &[2; 32]);
        let pda = Pubkey::find_program_address(&[b"rollup", &7u64.to_le_bytes()], &PROGRAM_ID).0;
        let program_data =
            Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &solana_sdk_ids::bpf_loader_upgradeable::id()).0;
        assert_eq!(
            ix.accounts,
            vec![
                AccountMeta::new(admin, true),
                AccountMeta::new(pda, false),
                AccountMeta::new_readonly(PROGRAM_ID, false),
                AccountMeta::new_readonly(program_data, false),
                AccountMeta::new_readonly(system_program::id(), false),
            ]
        );

        let ix = post_checkpoint_ix(&sequencer, 7, 42, [3; 32], [4; 32], [5; 32]);
        assert_eq!(ix.data.len(), 8 + 8 + 32 * 3);
        assert_eq!(&ix.data[..8], &discriminator("post_checkpoint"));
        assert_eq!(&ix.data[8..16], &42u64.to_le_bytes());
        assert_eq!(&ix.data[16..48], &[3; 32]);
        assert_eq!(&ix.data[48..80], &[4; 32]);
        assert_eq!(&ix.data[80..112], &[5; 32]);
        assert_eq!(ix.accounts, vec![AccountMeta::new_readonly(sequencer, true), AccountMeta::new(pda, false)]);
    }

    #[test]
    fn parses_rollup_state_at_the_documented_offsets() {
        let mut data = vec![0u8; 8 + 233 + 8 * 80];
        data[..8].copy_from_slice(&account_discriminator("RollupState"));
        data[8..40].fill(1);
        data[40..72].fill(2);
        data[72..80].copy_from_slice(&9u64.to_le_bytes());
        data[80..112].fill(3);
        data[112..120].copy_from_slice(&120u64.to_le_bytes());
        data[120..152].fill(4);
        data[152..184].fill(5);
        data[184..192].copy_from_slice(&12u64.to_le_bytes());
        data[192..224].fill(6);
        data[224..232].copy_from_slice(&1_790_000_000i64.to_le_bytes());
        data[232] = 1;
        let s = RollupState::parse(&data).unwrap();
        assert_eq!(s.admin, Pubkey::new_from_array([1; 32]));
        assert_eq!(s.sequencer, Pubkey::new_from_array([2; 32]));
        assert_eq!(s.chain_id, 9);
        assert_eq!(s.genesis_blockhash, [3; 32]);
        assert_eq!(s.latest_slot, 120);
        assert_eq!(s.latest_blockhash, [4; 32]);
        assert_eq!(s.latest_state_root, [5; 32]);
        assert_eq!(s.checkpoint_count, 12);
        assert_eq!(s.chain, [6; 32]);
        assert_eq!(s.last_posted_at, 1_790_000_000);
        assert!(s.paused);

        data[0] ^= 1;
        assert!(RollupState::parse(&data).is_err());
    }
}

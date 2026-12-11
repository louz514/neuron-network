//! Node configuration: a TOML (`.toml`) or JSON file, plus CLI overrides.
//!
//! Relative paths in the file are resolved against the file's directory. Secrets
//! can come from the environment: `${NAME}` is expanded in `rpc_auth_token`,
//! `settlement.solana_rpc_url`, `settlement.headers` values and every keypair path.

use {
    crate::util::{expand_env, expand_env_path, resolve_path},
    anyhow::{bail, Context, Result},
    serde::Deserialize,
    std::{
        collections::BTreeMap,
        net::SocketAddr,
        path::{Path, PathBuf},
    },
};

pub const DEFAULT_RPC_ADDR: &str = "127.0.0.1:8999";
pub const DEFAULT_BLOCK_TIME_MS: u64 = 400;
pub const DEFAULT_EMPTY_BLOCK_MS: u64 = 2_000;
/// Largest `requestAirdrop`: 10 SOL.
pub const DEFAULT_AIRDROP_MAX_LAMPORTS: u64 = 10_000_000_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub data_dir: PathBuf,
    #[serde(default = "default_rpc_addr")]
    pub rpc_addr: SocketAddr,
    /// Mempool is drained into a block this often (when it has transactions).
    #[serde(default = "default_block_time_ms")]
    pub block_time_ms: u64,
    /// An empty block is produced when nothing else happened for this long, so slots
    /// and blockhashes keep advancing.
    #[serde(default = "default_empty_block_ms")]
    pub empty_block_ms: u64,
    /// When set, every JSON-RPC and PubSub request needs `Authorization: Bearer <token>`
    /// (or `?token=<token>` in the URL, for clients that can't set headers).
    #[serde(default)]
    pub rpc_auth_token: Option<String>,
    /// Browser origins allowed to call the RPC (CORS), e.g. `["https://app.example.com"]`.
    /// Empty (the default): no CORS headers, and browser WebSocket connections are refused.
    #[serde(default)]
    pub rpc_cors_origins: Vec<String>,
    /// Largest `requestAirdrop` in lamports; 0 disables airdrops.
    #[serde(default = "default_airdrop_max_lamports")]
    pub airdrop_max_lamports: u64,
    /// Keep transactions (getTransaction, getSignatureStatuses) for this many slots in
    /// memory; unset keeps all of them. The block log on disk always has everything.
    #[serde(default)]
    pub tx_history_slots: Option<u64>,
    #[serde(default)]
    pub genesis: GenesisConfig,
    #[serde(default)]
    pub settlement: Option<SettlementConfig>,
    /// The deposit relayer for `neuron_bridge` (needs `[settlement]`: same Solana RPC and chain id).
    #[serde(default)]
    pub bridge: Option<BridgeConfig>,
    /// Snapshots and a bounded block log. Unset: neither, and a restart re-executes every
    /// block since genesis.
    #[serde(default)]
    pub storage: Option<StorageConfig>,
    /// Rule changes this chain takes on.
    #[serde(default)]
    pub upgrades: UpgradesConfig,
}

/// Rule changes to switch on. A chain created with one has it from genesis. A chain that
/// already exists takes it on from the block after its tip the next time the node starts,
/// and records that slot in its `genesis.json`, because replaying the chain needs it. Once
/// on, an upgrade stays on: taking it out of this file afterwards changes nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpgradesConfig {
    /// Post-quantum keys (`neuron_sequencer::pq`): an account can register an ML-DSA-44 key
    /// and require its signature, next to the Ed25519 one, on everything it signs.
    #[serde(default)]
    pub post_quantum_keys: bool,
    /// Room for big models (`neuron_sequencer::RollupConfig::big_models`): a model placed at
    /// genesis may keep a layer that's too big for a 10 MiB account in an account of its
    /// own, and a transaction may ask for more compute and load more data than on Solana.
    /// Only a new chain can have it: it is part of what the genesis state may hold.
    #[serde(default)]
    pub big_models: bool,
}

/// How a long-running chain keeps restarts quick and its disk bounded. Every
/// `snapshot_every_slots` slots, and when the node stops, it writes a snapshot
/// (`data_dir/snapshots`) and rolls the block log over into an archive (`data_dir/blocks`),
/// which is then gzipped. A restart restores the newest snapshot and re-executes only the
/// blocks after it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StorageConfig {
    #[serde(default = "default_snapshot_every_slots")]
    pub snapshot_every_slots: u64,
    /// Snapshots kept, newest first (at least 1).
    #[serde(default = "default_snapshots_keep")]
    pub snapshots_keep: usize,
    /// Bytes of archived blocks kept on disk: past this, the oldest archives are deleted,
    /// but never one that the oldest kept snapshot doesn't cover yet. 0 keeps every block.
    #[serde(default)]
    pub archive_max_bytes: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenesisConfig {
    /// Unix seconds. Defaults to the time the data dir is first created.
    pub genesis_time: Option<i64>,
    #[serde(default)]
    pub accounts: Vec<GenesisAccount>,
    #[serde(default)]
    pub programs: Vec<GenesisProgram>,
    /// Signs `requestAirdrop` transfers. Must be one of the funded accounts.
    pub faucet_keypair: Option<PathBuf>,
    /// Language models in the genesis state, finalized: their accounts are part of slot 0, so
    /// nothing is uploaded and the genesis state root commits to every weight.
    #[serde(default)]
    pub models: Vec<GenesisModel>,
}

/// A model placed at genesis (see `neuron_sequencer::models`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenesisModel {
    /// The model blob (`NLM1`, from `neuron-llm convert`).
    pub path: PathBuf,
    /// The model account's address (base58). Its parts' addresses follow from it.
    pub address: String,
    /// The Neuron LLM program (one of the genesis programs), which owns the accounts.
    pub program_id: String,
    /// Recorded as the model's authority (base58). A finalized model can't be changed by anyone.
    pub authority: String,
}

/// A funded system account, given by pubkey or by a keypair file.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenesisAccount {
    pub pubkey: Option<String>,
    pub keypair: Option<PathBuf>,
    pub lamports: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenesisProgram {
    pub program_id: String,
    pub path: PathBuf,
    /// Recorded as the program's upgrade authority (base58 pubkey). The rollup
    /// refuses upgrades, so it only lets that key run the program's one-time setup
    /// (e.g. `neuron_bridge`'s `rollup_initialize`), as the upgrade authority can on Solana.
    #[serde(default)]
    pub upgrade_authority: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementConfig {
    /// Usually a private provider URL with an API key: write it as
    /// `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`. Never logged
    /// with its credentials.
    pub solana_rpc_url: String,
    pub chain_id: u64,
    /// Signs (and pays for) `post_checkpoint`. Must be the sequencer set at `initialize`.
    pub sequencer_keypair: PathBuf,
    #[serde(default = "default_every_blocks")]
    pub every_blocks: u64,
    /// Extra HTTP headers for every request to `solana_rpc_url` (header-auth
    /// providers), e.g. `{ "x-api-key" = "${PROVIDER_KEY}" }`. Values are never logged.
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// Keep the state root's leaves at this many recent checkpoint slots (multiples
    /// of `every_blocks`), so accounts can be proven against them (`getAccountProof`).
    /// Memory: 64 bytes per account per snapshot.
    #[serde(default = "default_proof_snapshots")]
    pub proof_snapshots: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeConfig {
    /// Signs `rollup_relay_deposit` on the rollup and pays for wrapped mints and
    /// recipients' token accounts there: fund it at genesis. Must be the relayer
    /// set by `rollup_initialize`. Its own key, not the sequencer's or the faucet's.
    pub relayer_keypair: PathBuf,
    /// How often to look for new deposits on Solana (read at finalized commitment).
    #[serde(default = "default_bridge_poll_ms")]
    pub poll_ms: u64,
}

fn default_rpc_addr() -> SocketAddr {
    DEFAULT_RPC_ADDR.parse().unwrap()
}
fn default_block_time_ms() -> u64 {
    DEFAULT_BLOCK_TIME_MS
}
fn default_empty_block_ms() -> u64 {
    DEFAULT_EMPTY_BLOCK_MS
}
fn default_airdrop_max_lamports() -> u64 {
    DEFAULT_AIRDROP_MAX_LAMPORTS
}
fn default_every_blocks() -> u64 {
    10
}
fn default_proof_snapshots() -> usize {
    32
}
fn default_bridge_poll_ms() -> u64 {
    2_000
}
fn default_snapshot_every_slots() -> u64 {
    1_000
}
fn default_snapshots_keep() -> usize {
    3
}

impl Config {
    pub fn load(path: &Path) -> Result<Config> {
        let text = std::fs::read_to_string(path).with_context(|| format!("reading config {}", path.display()))?;
        let mut config: Config = if path.extension().is_some_and(|e| e == "toml") {
            toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?
        } else {
            serde_json::from_str(&text).with_context(|| format!("parsing {}", path.display()))?
        };
        config.expand_env().with_context(|| format!("expanding environment variables in {}", path.display()))?;
        let base = path.parent().map(Path::to_path_buf).unwrap_or_default();
        config.resolve_paths(&base);
        config.validate()?;
        Ok(config)
    }

    fn expand_env(&mut self) -> Result<()> {
        if let Some(token) = &mut self.rpc_auth_token {
            *token = expand_env(token).context("rpc_auth_token")?;
        }
        if let Some(p) = &mut self.genesis.faucet_keypair {
            *p = expand_env_path(p).context("genesis.faucet_keypair")?;
        }
        for a in &mut self.genesis.accounts {
            if let Some(p) = &mut a.keypair {
                *p = expand_env_path(p).context("genesis.accounts keypair")?;
            }
        }
        if let Some(s) = &mut self.settlement {
            s.solana_rpc_url = expand_env(&s.solana_rpc_url).context("settlement.solana_rpc_url")?;
            s.sequencer_keypair = expand_env_path(&s.sequencer_keypair).context("settlement.sequencer_keypair")?;
            for (name, value) in &mut s.headers {
                *value = expand_env(value).with_context(|| format!("settlement.headers.{name}"))?;
            }
        }
        if let Some(b) = &mut self.bridge {
            b.relayer_keypair = expand_env_path(&b.relayer_keypair).context("bridge.relayer_keypair")?;
        }
        Ok(())
    }

    fn resolve_paths(&mut self, base: &Path) {
        self.data_dir = resolve_path(base, &self.data_dir);
        if let Some(p) = &mut self.genesis.faucet_keypair {
            *p = resolve_path(base, p);
        }
        for a in &mut self.genesis.accounts {
            if let Some(p) = &mut a.keypair {
                *p = resolve_path(base, p);
            }
        }
        for p in &mut self.genesis.programs {
            p.path = resolve_path(base, &p.path);
        }
        if let Some(s) = &mut self.settlement {
            s.sequencer_keypair = resolve_path(base, &s.sequencer_keypair);
        }
        if let Some(b) = &mut self.bridge {
            b.relayer_keypair = resolve_path(base, &b.relayer_keypair);
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.block_time_ms == 0 {
            bail!("block_time_ms must be > 0");
        }
        if self.rpc_addr.port() == u16::MAX {
            bail!("rpc_addr port must leave room for the websocket port (port + 1)");
        }
        if let Some(token) = &self.rpc_auth_token {
            if token.len() < 16 {
                bail!("rpc_auth_token must be at least 16 characters");
            }
        }
        for origin in &self.rpc_cors_origins {
            if origin != "*" && axum::http::HeaderValue::from_str(origin).is_err() {
                bail!("rpc_cors_origins: invalid origin {origin:?}");
            }
        }
        for a in &self.genesis.accounts {
            if a.pubkey.is_some() == a.keypair.is_some() {
                bail!("each genesis account needs exactly one of `pubkey` or `keypair`");
            }
        }
        if let Some(s) = &self.storage {
            if s.snapshot_every_slots == 0 || s.snapshots_keep == 0 {
                bail!("storage.snapshot_every_slots and storage.snapshots_keep must be > 0");
            }
        }
        if let Some(b) = &self.bridge {
            if self.settlement.is_none() {
                bail!("[bridge] needs a [settlement] section (it uses its solana_rpc_url and chain_id)");
            }
            if b.poll_ms == 0 {
                bail!("bridge.poll_ms must be > 0");
            }
        }
        if let Some(s) = &self.settlement {
            if s.every_blocks == 0 {
                bail!("settlement.every_blocks must be > 0");
            }
            for (name, value) in &s.headers {
                if reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_err() {
                    bail!("settlement.headers: invalid header name {name:?}");
                }
                // The value may be a secret: don't echo it.
                if reqwest::header::HeaderValue::from_str(value).is_err() {
                    bail!("settlement.headers.{name}: invalid header value");
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_come_from_the_environment() {
        let dir = std::env::temp_dir().join(format!("neuron-config-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("NEURON_TEST_CFG_KEY", "abc-123");
        std::env::set_var("NEURON_TEST_CFG_TOKEN", "0123456789abcdef0123");
        std::env::set_var("NEURON_TEST_CFG_KEYDIR", "/keys");
        let path = dir.join("node.toml");
        std::fs::write(
            &path,
            r#"
data_dir = "data"
rpc_auth_token = "${NEURON_TEST_CFG_TOKEN}"
rpc_cors_origins = ["https://app.example.com"]
airdrop_max_lamports = 0

[settlement]
solana_rpc_url = "https://mainnet.helius-rpc.com/?api-key=${NEURON_TEST_CFG_KEY}"
chain_id = 1
sequencer_keypair = "${NEURON_TEST_CFG_KEYDIR}/sequencer.json"
headers = { "x-api-key" = "${NEURON_TEST_CFG_KEY}" }
"#,
        )
        .unwrap();
        let config = Config::load(&path).unwrap();
        let s = config.settlement.unwrap();
        assert_eq!(s.solana_rpc_url, "https://mainnet.helius-rpc.com/?api-key=abc-123");
        assert_eq!(s.sequencer_keypair, PathBuf::from("/keys/sequencer.json"));
        assert_eq!(s.headers["x-api-key"], "abc-123");
        assert_eq!(config.rpc_auth_token.as_deref(), Some("0123456789abcdef0123"));
        assert_eq!(config.airdrop_max_lamports, 0);

        std::fs::write(&path, "data_dir = \"data\"\nrpc_auth_token = \"${NEURON_TEST_CFG_UNSET_XYZ}\"\n").unwrap();
        let err = format!("{:#}", Config::load(&path).unwrap_err());
        assert!(err.contains("NEURON_TEST_CFG_UNSET_XYZ is not set"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrades_are_off_unless_asked_for() {
        let dir = std::env::temp_dir().join(format!("neuron-config-upgrades-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("node.toml");
        std::fs::write(&path, "data_dir = \"data\"\n").unwrap();
        assert_eq!(Config::load(&path).unwrap().upgrades, UpgradesConfig::default());
        assert!(!UpgradesConfig::default().post_quantum_keys);
        std::fs::write(&path, "data_dir = \"data\"\n\n[upgrades]\npost_quantum_keys = true\n").unwrap();
        assert!(Config::load(&path).unwrap().upgrades.post_quantum_keys);
        // The same file as JSON, which is what the story's terminal writes.
        let json = dir.join("node.json");
        std::fs::write(&json, r#"{ "data_dir": "data", "upgrades": { "post_quantum_keys": true } }"#).unwrap();
        assert!(Config::load(&json).unwrap().upgrades.post_quantum_keys);
        // A misspelt upgrade is an error, not an upgrade quietly left off.
        std::fs::write(&path, "data_dir = \"data\"\n\n[upgrades]\npost_quantum = true\n").unwrap();
        assert!(format!("{:#}", Config::load(&path).unwrap_err()).contains("post_quantum"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

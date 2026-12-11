//! Genesis: the resolved, self-contained starting state written to `data_dir`.
//!
//! Program ELFs are copied into `data_dir/programs/` and pinned by sha256, so the
//! data dir alone is enough to replay the chain. Everything is fsynced (files and
//! directories) before `genesis.json` appears.

use {
    crate::{
        config::{GenesisConfig, UpgradesConfig},
        util::{now_unix, read_keypair},
    },
    anyhow::{bail, Context, Result},
    neuron_sequencer::{Rollup, RollupConfig},
    serde::{Deserialize, Serialize},
    sha2::{Digest, Sha256},
    solana_hash::Hash,
    solana_pubkey::Pubkey,
    solana_signer::Signer,
    std::{path::Path, str::FromStr},
};

pub const GENESIS_FILE: &str = "genesis.json";
pub const PROGRAMS_DIR: &str = "programs";
pub const MODELS_DIR: &str = "models";
/// Version 2: the genesis hash commits to the genesis state and blockhashes to each
/// block's transactions. Version 1 data dirs are a different chain.
pub const GENESIS_VERSION: u32 = 2;
/// Version 3 is version 2 with `upgrades`: the same chain rules, plus the rule changes listed
/// there. A chain is written as version 3 from the moment it has an upgrade, because a
/// neuron-node from before upgrades existed reads only version 2: it refuses the data dir,
/// where it would otherwise carry the chain on under the old rules.
pub const GENESIS_VERSION_UPGRADED: u32 = 3;

/// fsync a directory, so entries created or renamed in it survive a crash.
pub fn sync_dir(dir: &Path) -> Result<()> {
    std::fs::File::open(dir)
        .and_then(|d| d.sync_all())
        .with_context(|| format!("syncing directory {}", dir.display()))
}

/// Write `bytes` to `path` and fsync it.
fn write_synced(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut f = std::fs::File::create(path).with_context(|| format!("creating {}", path.display()))?;
    f.write_all(bytes)?;
    f.sync_all().with_context(|| format!("syncing {}", path.display()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Genesis {
    pub version: u32,
    pub genesis_time: i64,
    pub accounts: Vec<FundedAccount>,
    pub programs: Vec<ProgramRecord>,
    /// Pubkey of the faucet (a funded account) that signs `requestAirdrop` transfers.
    pub faucet: Option<String>,
    /// Blockhash at slot 0 (base58), what the settlement program starts from.
    pub genesis_blockhash: String,
    /// State root at slot 0 (hex).
    pub genesis_state_root: String,
    /// Models in the genesis state. Absent in older genesis files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ModelRecord>,
    /// Rule changes this chain has taken on, and from which slot. Absent: none.
    #[serde(default, skip_serializing_if = "Upgrades::is_empty")]
    pub upgrades: Upgrades,
}

/// The rule changes a chain has taken on, each with the slot whose block is the first under
/// it. Like the genesis state they are part of what the chain is: re-executing its blocks
/// needs the same slots, and with another slot the block there no longer hashes to its
/// record. An upgrade this neuron-node doesn't know is an error, not something to skip.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Upgrades {
    /// Post-quantum keys (`neuron_sequencer::pq`). 0: from genesis, where the program's
    /// account is part of the genesis state. Later: the genesis state, blockhash and state
    /// root are what they were, and the program's account appears in that slot's block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_quantum_keys: Option<u64>,
    /// Room for big models (`neuron_sequencer::RollupConfig::big_models`). Always 0: it says
    /// what the genesis state may hold, so a chain has it from genesis or not at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub big_models: Option<u64>,
}

impl Upgrades {
    pub fn is_empty(&self) -> bool {
        *self == Upgrades::default()
    }

    /// What a new chain starts with: everything asked for, from genesis.
    fn from_genesis(config: UpgradesConfig) -> Upgrades {
        Upgrades { post_quantum_keys: config.post_quantum_keys.then_some(0), big_models: config.big_models.then_some(0) }
    }

    fn rollup_config(&self) -> RollupConfig {
        RollupConfig { post_quantum_activation_slot: self.post_quantum_keys, big_models: self.big_models.is_some() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelRecord {
    pub address: String,
    pub program_id: String,
    pub authority: String,
    /// Where the blob came from (informational).
    pub source: String,
    /// The copy inside the data dir, relative to it.
    pub file: String,
    pub sha256: String,
    /// Each part's length (the first is in the model account itself).
    pub parts: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FundedAccount {
    pub pubkey: String,
    pub lamports: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProgramRecord {
    pub program_id: String,
    /// Where the ELF came from (informational).
    pub source: String,
    /// The copy inside the data dir, relative to it.
    pub file: String,
    pub sha256: String,
    /// Upgrade authority recorded in its programdata (base58). Absent in older
    /// genesis files, which means none: their state root is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upgrade_authority: Option<String>,
}

impl Genesis {
    pub fn path(data_dir: &Path) -> std::path::PathBuf {
        data_dir.join(GENESIS_FILE)
    }

    pub fn load(data_dir: &Path) -> Result<Option<Genesis>> {
        let path = Self::path(data_dir);
        if !path.exists() {
            return Ok(None);
        }
        let text = std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
        // The version is read first: a file from a neuron-node with other rules may not
        // even have this one's fields.
        let version = serde_json::from_str::<serde_json::Value>(&text)
            .with_context(|| format!("parsing {}", path.display()))?
            .get("version")
            .and_then(serde_json::Value::as_u64);
        if version != Some(GENESIS_VERSION as u64) && version != Some(GENESIS_VERSION_UPGRADED as u64) {
            bail!(
                "{} is genesis version {}, this neuron-node uses versions {GENESIS_VERSION} and \
                 {GENESIS_VERSION_UPGRADED} (blockhashes commit to transactions and the genesis state, so it is a \
                 different chain, or one with rules this neuron-node doesn't have): replay it with the \
                 neuron-node that wrote it, or start a new data dir",
                path.display(),
                version.map_or("unknown".into(), |v| v.to_string())
            );
        }
        let genesis: Genesis = serde_json::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        if let Some(slot) = genesis.upgrades.big_models.filter(|&slot| slot != 0) {
            bail!("{} says big models start at slot {slot}: a chain has them from genesis (slot 0) or not at all", path.display());
        }
        if genesis.version != genesis.version_for_upgrades() {
            bail!(
                "{} says version {} but {}: the file was edited, or written by something else",
                path.display(),
                genesis.version,
                if genesis.upgrades.is_empty() { "lists no upgrades (that is version 2)" } else { "lists upgrades (that is version 3)" }
            );
        }
        Ok(Some(genesis))
    }

    /// The version a genesis with these upgrades is written as.
    fn version_for_upgrades(&self) -> u32 {
        if self.upgrades.is_empty() {
            GENESIS_VERSION
        } else {
            GENESIS_VERSION_UPGRADED
        }
    }

    /// The data dir's genesis, created from `config` (with `upgrades` from genesis) if the
    /// data dir is new. An existing chain's upgrades are whatever its genesis says: the node
    /// adds one after replaying (`Chain::start_post_quantum_keys`).
    pub fn load_or_create(data_dir: &Path, config: Option<&GenesisConfig>, upgrades: UpgradesConfig) -> Result<(Genesis, bool)> {
        if let Some(genesis) = Self::load(data_dir)? {
            return Ok((genesis, false));
        }
        let Some(config) = config else {
            bail!("{} has no {GENESIS_FILE}; pass --config to create a chain", data_dir.display());
        };
        Ok((Self::create(data_dir, config, upgrades)?, true))
    }

    /// Resolve `config`, copy program ELFs into the data dir and write `genesis.json`.
    pub fn create(data_dir: &Path, config: &GenesisConfig, upgrades: UpgradesConfig) -> Result<Genesis> {
        let blocks = crate::store::blocks_path(data_dir);
        if blocks.exists() {
            bail!(
                "{} has a block log but no {GENESIS_FILE}; refusing to create a new genesis under existing blocks",
                data_dir.display()
            );
        }
        std::fs::create_dir_all(data_dir.join(PROGRAMS_DIR))
            .with_context(|| format!("creating {}", data_dir.display()))?;

        let mut accounts = Vec::new();
        for a in &config.accounts {
            let pubkey = match (&a.pubkey, &a.keypair) {
                (Some(p), _) => Pubkey::from_str(p).with_context(|| format!("genesis account pubkey {p}"))?,
                (None, Some(path)) => read_keypair(path)?.pubkey(),
                (None, None) => bail!("genesis account needs `pubkey` or `keypair`"),
            };
            accounts.push(FundedAccount { pubkey: pubkey.to_string(), lamports: a.lamports });
        }

        let faucet = match &config.faucet_keypair {
            Some(path) => {
                let pubkey = read_keypair(path)?.pubkey().to_string();
                if !accounts.iter().any(|a| a.pubkey == pubkey && a.lamports > 0) {
                    bail!(
                        "faucet {pubkey} ({}) must be funded at genesis: add it to genesis.accounts",
                        path.display()
                    );
                }
                Some(pubkey)
            }
            None => None,
        };

        let mut programs = Vec::new();
        for p in &config.programs {
            let program_id = Pubkey::from_str(&p.program_id).with_context(|| format!("program_id {}", p.program_id))?;
            let upgrade_authority = match &p.upgrade_authority {
                Some(a) => Some(Pubkey::from_str(a).with_context(|| format!("upgrade_authority {a}"))?.to_string()),
                None => None,
            };
            let elf = std::fs::read(&p.path).with_context(|| format!("reading program {}", p.path.display()))?;
            let file = format!("{PROGRAMS_DIR}/{program_id}.so");
            write_synced(&data_dir.join(&file), &elf)?;
            programs.push(ProgramRecord {
                program_id: program_id.to_string(),
                source: p.path.display().to_string(),
                file,
                sha256: hex::encode(Sha256::digest(&elf)),
                upgrade_authority,
            });
        }

        sync_dir(&data_dir.join(PROGRAMS_DIR))?;

        let mut models = Vec::new();
        for m in &config.models {
            let address = Pubkey::from_str(&m.address).with_context(|| format!("model address {}", m.address))?;
            Pubkey::from_str(&m.authority).with_context(|| format!("model authority {}", m.authority))?;
            if !programs.iter().any(|p| p.program_id == m.program_id) {
                bail!("model {address}: its program {} isn't a genesis program", m.program_id);
            }
            let blob = std::fs::read(&m.path).with_context(|| format!("reading model {}", m.path.display()))?;
            let parts = neuron_sequencer::models::part_lens(&blob, upgrades.big_models).map_err(|e| anyhow::anyhow!("model {}: {e}", m.path.display()))?;
            std::fs::create_dir_all(data_dir.join(MODELS_DIR))?;
            let file = format!("{MODELS_DIR}/{address}.nllm");
            write_synced(&data_dir.join(&file), &blob)?;
            models.push(ModelRecord {
                address: address.to_string(),
                program_id: m.program_id.clone(),
                authority: m.authority.clone(),
                source: m.path.display().to_string(),
                file,
                sha256: hex::encode(Sha256::digest(&blob)),
                parts,
            });
        }
        if !models.is_empty() {
            sync_dir(&data_dir.join(MODELS_DIR))?;
        }

        let mut genesis = Genesis {
            version: GENESIS_VERSION,
            genesis_time: config.genesis_time.unwrap_or_else(now_unix),
            accounts,
            programs,
            faucet,
            genesis_blockhash: String::new(),
            genesis_state_root: String::new(),
            models,
            upgrades: Upgrades::from_genesis(upgrades),
        };
        genesis.version = genesis.version_for_upgrades();
        let rollup = genesis.build(data_dir)?;
        genesis.genesis_blockhash = rollup.latest_blockhash().to_string();
        genesis.genesis_state_root = hex::encode(rollup.state_root());

        genesis.write(data_dir)?;
        if let Some(parent) = data_dir.parent().filter(|p| !p.as_os_str().is_empty()) {
            // The data dir itself may be new.
            let _ = sync_dir(parent);
        }
        Ok(genesis)
    }

    /// Write `genesis.json`, replacing the one there in a single step: after a crash the
    /// file is the old one or the new one, whole.
    fn write(&self, data_dir: &Path) -> Result<()> {
        let path = Self::path(data_dir);
        let tmp = path.with_extension("json.tmp");
        write_synced(&tmp, (serde_json::to_string_pretty(self)? + "\n").as_bytes())?;
        std::fs::rename(&tmp, &path).with_context(|| format!("replacing {}", path.display()))?;
        sync_dir(data_dir)
    }

    /// This genesis with post-quantum keys from the block at `slot` (after genesis: the
    /// genesis state stays what it is), written to the data dir. For a chain that has been
    /// running without them; see `Chain::start_post_quantum_keys`, which is what calls this.
    pub fn with_post_quantum_keys_from(&self, data_dir: &Path, slot: u64) -> Result<Genesis> {
        if let Some(at) = self.upgrades.post_quantum_keys {
            bail!("this chain already has post-quantum keys from slot {at}");
        }
        if slot == 0 {
            bail!("only a new chain can have post-quantum keys from genesis");
        }
        let mut genesis = self.clone();
        genesis.upgrades.post_quantum_keys = Some(slot);
        genesis.version = genesis.version_for_upgrades();
        genesis.write(data_dir)?;
        Ok(genesis)
    }

    fn build(&self, data_dir: &Path) -> Result<Rollup> {
        let mut rollup = Rollup::with_config(self.genesis_time, self.upgrades.rollup_config());
        let mut programs = Vec::new();
        for p in &self.programs {
            let program_id = Pubkey::from_str(&p.program_id)?;
            let path = data_dir.join(&p.file);
            let elf = std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
            let sha = hex::encode(Sha256::digest(&elf));
            if sha != p.sha256 {
                bail!("{} has sha256 {sha}, genesis says {}", path.display(), p.sha256);
            }
            let authority = p.upgrade_authority.as_deref().map(Pubkey::from_str).transpose()?;
            programs.push((program_id, elf, authority));
        }
        rollup.deploy_programs_with_authority(programs.iter().map(|(id, elf, authority)| (*id, elf.as_slice(), *authority)));
        for a in &self.accounts {
            rollup.airdrop(&Pubkey::from_str(&a.pubkey)?, a.lamports);
        }
        for m in &self.models {
            let path = data_dir.join(&m.file);
            let blob = std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
            let sha = hex::encode(Sha256::digest(&blob));
            if sha != m.sha256 {
                bail!("{} has sha256 {sha}, genesis says {}", path.display(), m.sha256);
            }
            let (program, address, authority) = (Pubkey::from_str(&m.program_id)?, Pubkey::from_str(&m.address)?, Pubkey::from_str(&m.authority)?);
            let accounts = neuron_sequencer::models::model_accounts(&program, &address, &authority, &blob, &m.parts, self.upgrades.big_models.is_some())
                .map_err(|e| anyhow::anyhow!("model {address}: {e}"))?;
            drop(blob);
            for (key, account) in accounts {
                rollup.set_account(key, account);
            }
        }
        Ok(rollup)
    }

    /// The slot-0 rollup, checked against the recorded genesis blockhash and state root.
    pub fn rollup(&self, data_dir: &Path) -> Result<Rollup> {
        let rollup = self.build(data_dir)?;
        let (hash, root) = (rollup.latest_blockhash().to_string(), hex::encode(rollup.state_root()));
        if hash != self.genesis_blockhash || root != self.genesis_state_root {
            bail!(
                "genesis mismatch: rebuilt blockhash {hash} / state root {root}, recorded {} / {}",
                self.genesis_blockhash,
                self.genesis_state_root
            );
        }
        Ok(rollup)
    }

    pub fn blockhash(&self) -> Result<Hash> {
        Ok(Hash::from_str(&self.genesis_blockhash)?)
    }

    pub fn state_root(&self) -> Result<[u8; 32]> {
        crate::util::parse_hex32(&self.genesis_state_root)
    }

    pub fn faucet_pubkey(&self) -> Result<Option<Pubkey>> {
        self.faucet.as_deref().map(Pubkey::from_str).transpose().context("genesis faucet pubkey")
    }
}

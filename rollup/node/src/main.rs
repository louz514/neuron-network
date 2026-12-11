//! `neuron-node`: run the Neuron rollup, replay it, inspect genesis, set up settlement.

use {
    anyhow::{bail, Context, Result},
    clap::{Args, Parser, Subcommand},
    log::{error, info},
    neuron_node::{
        bridge,
        chain::ProofSnapshotOptions,
        config::Config,
        genesis::Genesis,
        chain::replay_data_dir_from,
        replay_data_dir,
        server::{self, Listeners},
        settlement::{self, rollup_pda, Settlement},
        snapshot::{self, Snapshot},
        store,
        node::RpcOptions,
        util::read_keypair,
        Mismatch, Node, NodeOptions,
    },
    solana_hash::Hash,
    solana_signer::Signer,
    std::{
        net::SocketAddr,
        path::PathBuf,
        str::FromStr,
        sync::{atomic::AtomicBool, Arc},
        time::Instant,
    },
};

#[derive(Parser)]
#[command(name = "neuron-node", version, about = "Neuron rollup node", args_conflicts_with_subcommands = true)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    #[command(flatten)]
    run: RunArgs,
}

#[derive(Subcommand)]
enum Command {
    /// Run the node (the default).
    Run(RunArgs),
    /// Re-execute every block from genesis with the recorded timestamps and check
    /// each blockhash and state root. Exits non-zero on the first mismatch.
    Replay {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Print the genesis blockhash and state root (creating the data dir's genesis
    /// from the config if it doesn't exist yet).
    Info(ChainArgs),
    /// Send `initialize` to the neuron_settlement program for this chain.
    InitSettlement {
        #[command(flatten)]
        chain: ChainArgs,
        /// Admin keypair: signs and pays for the rollup state account.
        #[arg(long)]
        admin: PathBuf,
        /// The chain's genesis blockhash (base58), for a chain whose data dir is on another
        /// machine (its `neuron-node info`, or the terminal's /rpc/info). Without it and
        /// --genesis-state-root, both come from the data dir.
        #[arg(long, requires = "genesis_state_root")]
        genesis_blockhash: Option<String>,
        /// The chain's genesis state root (hex), with --genesis-blockhash.
        #[arg(long, requires = "genesis_blockhash")]
        genesis_state_root: Option<String>,
    },
}

#[derive(Args, Default)]
struct RunArgs {
    /// Config file (.toml, or JSON).
    #[arg(long, short)]
    config: Option<PathBuf>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    rpc_addr: Option<SocketAddr>,
    #[arg(long)]
    block_time_ms: Option<u64>,
    #[arg(long)]
    empty_block_ms: Option<u64>,
    /// Don't start the settlement poster even if the config has a settlement section.
    #[arg(long)]
    no_settlement: bool,
    /// Refuse requestAirdrop (same as airdrop_max_lamports = 0).
    #[arg(long)]
    no_airdrop: bool,
    /// Don't start the bridge's deposit relayer even if the config has a bridge section.
    #[arg(long)]
    no_bridge: bool,
}

#[derive(Args)]
struct ChainArgs {
    #[arg(long, short)]
    config: Option<PathBuf>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

impl ChainArgs {
    fn load(&self) -> Result<(Option<Config>, PathBuf)> {
        let config = self.config.as_deref().map(Config::load).transpose()?;
        let data_dir = match (&self.data_dir, &config) {
            (Some(d), _) => d.clone(),
            (None, Some(c)) => c.data_dir.clone(),
            (None, None) => bail!("pass --config or --data-dir"),
        };
        Ok((config, data_dir))
    }
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let cli = Cli::parse();
    let result = match cli.command {
        None => run(cli.run),
        Some(Command::Run(args)) => run(args),
        Some(Command::Replay { data_dir }) => replay(data_dir),
        Some(Command::Info(args)) => print_info(args),
        Some(Command::InitSettlement { chain, admin, genesis_blockhash, genesis_state_root }) => {
            init_settlement(chain, admin, genesis_blockhash.zip(genesis_state_root))
        }
    };
    if let Err(e) = result {
        eprintln!("error: {e:#}");
        std::process::exit(1);
    }
}

fn run(args: RunArgs) -> Result<()> {
    let config = args.config.as_deref().map(Config::load).transpose()?;
    let data_dir = match (&args.data_dir, &config) {
        (Some(d), _) => d.clone(),
        (None, Some(c)) => c.data_dir.clone(),
        (None, None) => bail!("pass --config (or --data-dir for an existing chain)"),
    };
    let rpc_addr = args
        .rpc_addr
        .or(config.as_ref().map(|c| c.rpc_addr))
        .unwrap_or_else(|| neuron_node::config::DEFAULT_RPC_ADDR.parse().unwrap());
    let airdrop_max_lamports = match (args.no_airdrop, &config) {
        (true, _) => 0,
        (false, Some(c)) => c.airdrop_max_lamports,
        (false, None) => neuron_node::config::DEFAULT_AIRDROP_MAX_LAMPORTS,
    };
    let options = NodeOptions {
        data_dir,
        block_time_ms: args
            .block_time_ms
            .or(config.as_ref().map(|c| c.block_time_ms))
            .unwrap_or(neuron_node::config::DEFAULT_BLOCK_TIME_MS),
        empty_block_ms: args
            .empty_block_ms
            .or(config.as_ref().map(|c| c.empty_block_ms))
            .unwrap_or(neuron_node::config::DEFAULT_EMPTY_BLOCK_MS),
        airdrop_max_lamports,
        tx_history_slots: config.as_ref().and_then(|c| c.tx_history_slots),
        proof_snapshots: config
            .as_ref()
            .and_then(|c| c.settlement.as_ref())
            .map(|s| ProofSnapshotOptions { every: s.every_blocks, keep: s.proof_snapshots }),
        storage: config.as_ref().and_then(|c| c.storage.clone()),
        upgrades: config.as_ref().map(|c| c.upgrades).unwrap_or_default(),
        rpc: RpcOptions {
            auth_token: config.as_ref().and_then(|c| c.rpc_auth_token.clone()),
            cors_origins: config.as_ref().map(|c| c.rpc_cors_origins.clone()).unwrap_or_default(),
            ..RpcOptions::default()
        },
    };
    if options.block_time_ms == 0 {
        bail!("block_time_ms must be > 0");
    }
    // Settlement configured: its key must be readable now, not fail later in the
    // background with settlement quietly off.
    let settlement = match config.as_ref().and_then(|c| c.settlement.clone()) {
        Some(_) if args.no_settlement => {
            info!("settlement poster disabled (--no-settlement)");
            None
        }
        Some(s) => {
            let sequencer = read_keypair(&s.sequencer_keypair).context("settlement.sequencer_keypair")?;
            Some((s, sequencer))
        }
        None => None,
    };
    let relayer = match config.as_ref().and_then(|c| c.bridge.clone().zip(c.settlement.clone())) {
        Some(_) if args.no_bridge => {
            info!("bridge relayer disabled (--no-bridge)");
            None
        }
        Some((b, s)) => {
            let relayer = read_keypair(&b.relayer_keypair).context("bridge.relayer_keypair")?;
            Some((s, b, relayer))
        }
        None => None,
    };
    let faucet = config
        .as_ref()
        .and_then(|c| c.genesis.faucet_keypair.as_deref())
        .map(read_keypair)
        .transpose()?;

    let node = Arc::new(Node::open(options, config.as_ref().map(|c| &c.genesis), faucet)?);
    info!(
        "chain at slot {}, genesis {}, data dir {}",
        node.chain().slot(),
        node.chain().genesis_hash(),
        node.data_dir().display()
    );

    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    runtime.block_on(async move {
        let listeners = Listeners::bind(rpc_addr).await?;
        let stop = Arc::new(AtomicBool::new(false));
        let block_loop = node.spawn_block_loop(stop.clone());

        if let Some((settlement, sequencer)) = settlement {
            let lookup_node = node.clone();
            let lookup: settlement::LocalBlock =
                Arc::new(move |slot| lookup_node.chain().header(slot).map(|h| (h.blockhash, h.state_root)));
            tokio::spawn(settlement::run_poster(settlement, sequencer, node.subscribe_tip(), lookup));
        }
        if let Some((settlement, bridge_config, relayer)) = relayer {
            tokio::spawn(bridge::run_relayer(settlement, bridge_config, relayer, node.clone()));
        }

        // Ctrl-C or a kill (SIGTERM: what a host sends before stopping the process).
        let shutdown = async {
            let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("a SIGTERM handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
            info!("shutting down");
        };
        let served = server::serve(node.clone(), listeners, shutdown).await;
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = tokio::task::spawn_blocking(move || block_loop.join()).await;
        // With snapshots on, stop at a snapshot: the next start re-executes nothing.
        let saved = tokio::task::spawn_blocking({
            let node = node.clone();
            move || node.save_snapshot()
        })
        .await;
        match saved {
            Ok(Ok(Some(slot))) => info!("saved a snapshot at slot {slot}"),
            Ok(Ok(None)) => {}
            Ok(Err(e)) => error!("couldn't save a snapshot on the way out: {e:#}"),
            Err(e) => error!("couldn't save a snapshot on the way out: {e}"),
        }
        info!("stopped at slot {}", node.chain().slot());
        served
    })
}

fn replay(data_dir: PathBuf) -> Result<()> {
    let started = Instant::now();
    let mut count = 0u64;
    let progress = |block: &neuron_sequencer::Block| {
        count += 1;
        if count % 10_000 == 0 {
            eprintln!("  ... slot {}", block.slot);
        }
    };
    // From genesis while the log has every block; once old blocks were pruned, from the
    // oldest snapshot (its accounts must hash to its state root) and every block after it.
    let first_logged = store::list_archives(&data_dir)?.first().map(|a| a.first);
    let result = match first_logged.filter(|&slot| slot > 1) {
        None => replay_data_dir(&data_dir, progress),
        Some(first) => {
            let oldest = snapshot::list(&data_dir)?.into_iter().find(|(slot, _)| *slot + 1 >= first);
            let Some((slot, path)) = oldest else {
                bail!("the block log starts at slot {first} (older blocks were pruned) and no snapshot covers them")
            };
            println!("the block log starts at slot {first}: replaying from the snapshot at slot {slot}");
            replay_data_dir_from(&data_dir, Snapshot::read(&path)?, progress)
        }
    };
    match result {
        Ok(replayed) => {
            let tip = replayed.chain.tip();
            println!(
                "replayed {} blocks in {:.2?}: every blockhash and state root matches",
                replayed.blocks,
                started.elapsed()
            );
            println!("tip slot {} blockhash {} state root {}", tip.slot, tip.blockhash, hex::encode(tip.state_root));
            if let Some(reason) = replayed.torn_tail {
                println!("note: the last line of blocks.jsonl is incomplete ({reason}); the node drops it on start");
            }
            Ok(())
        }
        Err(e) => {
            match e.downcast_ref::<Mismatch>() {
                Some(m) => eprintln!("replay FAILED: {m}"),
                None => eprintln!("replay FAILED: {e:#}"),
            }
            std::process::exit(1);
        }
    }
}

fn load_genesis(args: &ChainArgs) -> Result<(Option<Config>, PathBuf, Genesis)> {
    let (config, data_dir) = args.load()?;
    let (genesis, created) = Genesis::load_or_create(
        &data_dir,
        config.as_ref().map(|c| &c.genesis),
        config.as_ref().map(|c| c.upgrades).unwrap_or_default(),
    )?;
    if created {
        eprintln!("created genesis in {}", data_dir.display());
    }
    Ok((config, data_dir, genesis))
}

fn print_info(args: ChainArgs) -> Result<()> {
    let (config, data_dir, genesis) = load_genesis(&args)?;
    let blockhash = genesis.blockhash()?;
    let root = genesis.state_root()?;
    println!("data dir            {}", data_dir.display());
    println!("genesis time        {}", genesis.genesis_time);
    println!("genesis blockhash   hex {}  base58 {}", hex::encode(blockhash.to_bytes()), blockhash);
    println!("genesis state root  hex {}  base58 {}", hex::encode(root), bs58::encode(root).into_string());
    if let Some(faucet) = &genesis.faucet {
        println!("faucet              {faucet}");
    }
    match genesis.upgrades.post_quantum_keys {
        Some(0) => println!("post-quantum keys   from genesis"),
        Some(slot) => println!("post-quantum keys   from slot {slot}"),
        None => println!("post-quantum keys   off"),
    }
    println!("big models          {}", if genesis.upgrades.big_models.is_some() { "from genesis" } else { "off" });
    if let Some(s) = config.as_ref().and_then(|c| c.settlement.as_ref()) {
        println!("settlement program  {}", settlement::PROGRAM_ID);
        println!("rollup state (PDA)  {} (chain_id {})", rollup_pda(s.chain_id).0, s.chain_id);
        if config.as_ref().is_some_and(|c| c.bridge.is_some()) {
            println!("bridge program      {}", bridge::PROGRAM_ID);
            println!("bridge (Solana)     {}", bridge::bridge_pda(s.chain_id));
            println!("rollup bridge       {}", bridge::rollup_bridge_pda(s.chain_id));
        }
    }
    Ok(())
}

fn init_settlement(args: ChainArgs, admin: PathBuf, given: Option<(String, String)>) -> Result<()> {
    let (genesis_blockhash, genesis_root, config) = match given {
        Some((hash, root)) => {
            let config = args.config.as_deref().map(Config::load).transpose()?;
            let hash = Hash::from_str(&hash).with_context(|| format!("--genesis-blockhash {hash}"))?;
            (hash, neuron_node::util::parse_hex32(&root).context("--genesis-state-root")?, config)
        }
        None => {
            let (config, _, genesis) = load_genesis(&args)?;
            (genesis.blockhash()?, genesis.state_root()?, config)
        }
    };
    let config = config.context("init-settlement needs --config with a [settlement] section")?;
    let s = config.settlement.context("the config has no [settlement] section")?;
    let admin = read_keypair(&admin)?;
    let sequencer = read_keypair(&s.sequencer_keypair)?.pubkey();

    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        let settlement = Settlement::new(&s);
        if let Some(state) = settlement.fetch_state().await? {
            println!(
                "rollup {} (chain_id {}) is already initialized: sequencer {}, {} checkpoints, latest slot {}",
                settlement.rollup, s.chain_id, state.sequencer, state.checkpoint_count, state.latest_slot
            );
            if state.genesis_blockhash != genesis_blockhash.to_bytes() {
                bail!(
                    "its genesis blockhash {} is not this chain's {}",
                    Hash::new_from_array(state.genesis_blockhash),
                    genesis_blockhash
                );
            }
            return Ok(());
        }
        match settlement.initialize(&admin, &sequencer, genesis_blockhash.to_bytes(), genesis_root).await {
            Ok(signature) => {
                println!("initialized rollup {} (chain_id {})", settlement.rollup, s.chain_id);
                println!("  sequencer {sequencer}, admin {}", admin.pubkey());
                println!("  genesis blockhash {genesis_blockhash}, state root {}", hex::encode(genesis_root));
                println!("  signature {signature}");
                Ok(())
            }
            Err(e) => {
                let e = settlement.redact(&e);
                error!("initialize failed: {e}");
                bail!("initialize failed: {e}")
            }
        }
    })
}

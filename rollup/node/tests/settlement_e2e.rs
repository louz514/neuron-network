//! End to end against the real `neuron_settlement` program on solana-test-validator:
//! `info`, `init-settlement` (upgrade-authority only), the poster in a running
//! `neuron-node`, a restart (resync from RollupState), and the program's
//! WrongParent / SlotNotIncreasing errors as the poster classifies them.
//!
//! Needs `target/deploy/neuron_settlement.so` (anchor build) and Solana CLI 3.0.13.
//! Ignored by default (it starts a validator):
//!   cargo test --manifest-path rollup/Cargo.toml -p neuron-node --test settlement_e2e -- --ignored --nocapture
//! or `npm run rollup:settlement-e2e`.

mod common;

use {
    common::*,
    neuron_node::{
        node::Tip,
        settlement::{self, custom_error, RollupState, Settlement, ERR_SLOT_NOT_INCREASING, ERR_WRONG_PARENT},
        store::read_blocks,
    },
    solana_commitment_config::CommitmentConfig,
    solana_hash::Hash,
    solana_keypair::Keypair,
    solana_rpc_client::nonblocking::rpc_client::RpcClient,
    solana_signer::Signer,
    std::{
        net::TcpListener,
        path::{Path, PathBuf},
        process::{Child, Command, Stdio},
        str::FromStr,
        time::{Duration, Instant},
    },
};

const VALIDATOR_RPC_PORT: u16 = 18_899; // websocket 18_900; another validator may hold 8899
const CHAIN_ID: u64 = 42;
const EVERY_BLOCKS: u64 = 5;

struct Kill(Child);
impl Drop for Kill {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn solana_bin(name: &str) -> PathBuf {
    let dir = std::env::var_os("SOLANA_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap()).join(".local/share/solana/install/active_release/bin"));
    dir.join(name)
}

/// A free port P with P + 1 also free (RPC + websocket).
fn free_port_pair() -> u16 {
    for _ in 0..50 {
        let a = TcpListener::bind("127.0.0.1:0").unwrap();
        let p = a.local_addr().unwrap().port();
        if p < u16::MAX && TcpListener::bind(("127.0.0.1", p + 1)).is_ok() {
            return p;
        }
    }
    panic!("no free port pair");
}

fn write_keypair(dir: &Path, name: &str, kp: &Keypair) -> PathBuf {
    let path = dir.join(name);
    solana_keypair::write_keypair_file(kp, &path).unwrap();
    path
}

async fn wait_for<T, F: std::future::Future<Output = Option<T>>>(what: &str, timeout: Duration, mut f: impl FnMut() -> F) -> T {
    let start = Instant::now();
    loop {
        if let Some(v) = f().await {
            return v;
        }
        if start.elapsed() > timeout {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn node_cmd(args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_neuron-node"));
    c.args(args);
    c
}

fn local_block(data_dir: &Path, slot: u64) -> (String, String) {
    let blocks = read_blocks(data_dir).unwrap().blocks;
    let b = blocks.iter().find(|b| b.slot == slot).unwrap_or_else(|| panic!("no local block {slot}"));
    (b.blockhash.clone(), b.state_root.clone())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts solana-test-validator; run with --ignored"]
async fn checkpoints_land_on_the_settlement_program() {
    let so = rollup_dir().join("../target/deploy/neuron_settlement.so");
    assert!(so.exists(), "{} missing: run `anchor build` at the repo root", so.display());
    let dir = rollup_dir().join("target/settlement-e2e");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let admin = Keypair::new();
    let sequencer = Keypair::new();
    let intruder = Keypair::new();
    let admin_path = write_keypair(&dir, "admin.json", &admin);
    let sequencer_path = write_keypair(&dir, "sequencer.json", &sequencer);
    let intruder_path = write_keypair(&dir, "intruder.json", &intruder);

    // 1. Validator with the program upgradeable by `admin`.
    let log = std::fs::File::create(dir.join("validator.log")).unwrap();
    let _validator = Kill(
        Command::new(solana_bin("solana-test-validator"))
            .args(["--reset", "--quiet", "--ledger"])
            .arg(dir.join("ledger"))
            .args(["--rpc-port", &VALIDATOR_RPC_PORT.to_string()])
            .args(["--faucet-port", "19900", "--gossip-port", "18001", "--dynamic-port-range", "18010-18060"])
            .arg("--upgradeable-program")
            .arg(settlement::PROGRAM_ID.to_string())
            .arg(&so)
            .arg(admin.pubkey().to_string())
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .expect("start solana-test-validator (set SOLANA_BIN to its directory)"),
    );
    let solana_url = format!("http://127.0.0.1:{VALIDATOR_RPC_PORT}");
    let solana = RpcClient::new_with_commitment(solana_url.clone(), CommitmentConfig::confirmed());
    wait_for("validator", Duration::from_secs(90), || async { solana.get_latest_blockhash().await.ok() }).await;
    for kp in [&admin, &sequencer, &intruder] {
        let sig = solana.request_airdrop(&kp.pubkey(), 10 * SOL).await.unwrap();
        wait_for("airdrop", Duration::from_secs(30), || async { solana.confirm_transaction(&sig).await.ok().filter(|ok| *ok) }).await;
    }
    println!("validator up at {solana_url}, program {}", settlement::PROGRAM_ID);

    // 2. Rollup config with a settlement section.
    let port = free_port_pair();
    let faucet_path = write_keypair(&dir, "faucet.json", &faucet());
    let config = format!(
        r#"data_dir = "data"
rpc_addr = "127.0.0.1:{port}"
block_time_ms = 100
empty_block_ms = 200

[genesis]
genesis_time = {GENESIS}
faucet_keypair = "{faucet}"
accounts = [{{ keypair = "{faucet}", lamports = {lamports} }}]

[settlement]
solana_rpc_url = "{solana_url}"
chain_id = {CHAIN_ID}
sequencer_keypair = "{sequencer}"
every_blocks = {EVERY_BLOCKS}
"#,
        faucet = faucet_path.display(),
        sequencer = sequencer_path.display(),
        lamports = 1_000 * SOL,
    );
    let config_path = dir.join("rollup.toml");
    std::fs::write(&config_path, config).unwrap();
    let config_arg = config_path.to_str().unwrap();
    let data_dir = dir.join("data");

    // 3. `info` creates the genesis and prints it.
    let out = node_cmd(&["info", "--config", config_arg]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let info = String::from_utf8_lossy(&out.stdout).to_string();
    println!("{info}");
    let genesis = neuron_node::Genesis::load(&data_dir).unwrap().unwrap();
    assert!(info.contains(&genesis.genesis_blockhash));
    assert!(info.contains(&genesis.genesis_state_root));

    // 4. Only the upgrade authority may initialize.
    let out = node_cmd(&["init-settlement", "--config", config_arg, "--admin", intruder_path.to_str().unwrap()]).output().unwrap();
    assert!(!out.status.success(), "a non-authority initialize must fail");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("0x1776") || stderr.contains("6006"), "expected NotUpgradeAuthority (6006): {stderr}");

    let out = node_cmd(&["init-settlement", "--config", config_arg, "--admin", admin_path.to_str().unwrap()]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    println!("{}", String::from_utf8_lossy(&out.stdout));
    // Idempotent: a second run reports the existing state.
    let out = node_cmd(&["init-settlement", "--config", config_arg, "--admin", admin_path.to_str().unwrap()]).output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("already initialized"));

    let settlement = Settlement::new(&neuron_node::Config::load(&config_path).unwrap().settlement.unwrap());
    let state = settlement.fetch_state().await.unwrap().expect("initialized");
    assert_eq!(state.sequencer, sequencer.pubkey());
    assert_eq!(state.admin, admin.pubkey());
    assert_eq!(state.chain_id, CHAIN_ID);
    assert_eq!(Hash::new_from_array(state.genesis_blockhash).to_string(), genesis.genesis_blockhash);
    assert_eq!(state.latest_slot, 0);
    assert_eq!(state.checkpoint_count, 0);

    // 5. Run the node: the poster checkpoints every 5 blocks.
    let fetch = || async { settlement.fetch_state().await.ok().flatten() };
    let run_node = |name: &str| {
        let log = std::fs::File::create(dir.join(name)).unwrap();
        Kill(
            node_cmd(&["--config", config_arg])
                .env("RUST_LOG", "info")
                .stdout(Stdio::null())
                .stderr(log)
                .spawn()
                .unwrap(),
        )
    };
    let node = run_node("node-1.log");
    let first = wait_for("3 checkpoints", Duration::from_secs(90), || async {
        fetch().await.filter(|s: &RollupState| s.checkpoint_count >= 3)
    })
    .await;
    drop(node);
    let (hash, root) = local_block(&data_dir, first.latest_slot);
    assert_eq!(Hash::new_from_array(first.latest_blockhash).to_string(), hash, "posted blockhash is the local block's");
    assert_eq!(hex::encode(first.latest_state_root), root, "posted state root is the local block's");
    assert!(first.latest_slot >= 3 * EVERY_BLOCKS);
    println!("{} checkpoints, latest slot {} matches the rollup's block", first.checkpoint_count, first.latest_slot);

    // 6. Restart: the node replays, the poster resyncs from RollupState and continues.
    let node = run_node("node-2.log");
    let second = wait_for("2 more checkpoints", Duration::from_secs(90), || async {
        fetch().await.filter(|s: &RollupState| s.checkpoint_count >= first.checkpoint_count + 2)
    })
    .await;
    drop(node);
    let (hash, root) = local_block(&data_dir, second.latest_slot);
    assert_eq!(Hash::new_from_array(second.latest_blockhash).to_string(), hash);
    assert_eq!(hex::encode(second.latest_state_root), root);
    let log2 = std::fs::read_to_string(dir.join("node-2.log")).unwrap();
    assert!(log2.contains("replayed"), "restart replays the data dir:\n{log2}");
    assert!(log2.contains("settlement: synced"), "poster resyncs:\n{log2}");
    println!("after restart: {} checkpoints, latest slot {}", second.checkpoint_count, second.latest_slot);

    // 7. The program's ordering errors, as the poster sees them.
    let blocks = read_blocks(&data_dir).unwrap().blocks;
    let tip = blocks.last().unwrap();
    let tip = Tip {
        slot: tip.slot,
        blockhash: Hash::from_str(&tip.blockhash).unwrap(),
        state_root: neuron_node::util::parse_hex32(&tip.state_root).unwrap(),
    };
    assert!(tip.slot > second.latest_slot);
    let err = settlement.post_checkpoint(&sequencer, &tip, [9; 32]).await.unwrap_err();
    assert_eq!(custom_error(&err), Some(ERR_WRONG_PARENT), "{err}");
    let stale = Tip { slot: second.latest_slot, ..tip };
    let err = settlement.post_checkpoint(&sequencer, &stale, second.latest_blockhash).await.unwrap_err();
    assert_eq!(custom_error(&err), Some(ERR_SLOT_NOT_INCREASING), "{err}");
    // And the right parent works.
    settlement.post_checkpoint(&sequencer, &tip, second.latest_blockhash).await.unwrap();
    let third = settlement.fetch_state().await.unwrap().unwrap();
    assert_eq!(third.latest_slot, tip.slot);
    assert_eq!(third.checkpoint_count, second.checkpoint_count + 1);
    println!("WrongParent / SlotNotIncreasing classified; manual post at slot {} accepted", tip.slot);

    // 8. Snapshots on, for the chain as it is: a graceful stop saves one, a restart starts from
    // it (re-executing nothing), and the poster checks Solana's latest checkpoint against the
    // history the restart brought back from the archived blocks, then carries on.
    let with_storage = std::fs::read_to_string(&config_path).unwrap() + "\n[storage]\nsnapshot_every_slots = 7\nsnapshots_keep = 2\n";
    std::fs::write(&config_path, with_storage).unwrap();
    let mut node = run_node("node-3.log");
    let fourth = wait_for("2 more checkpoints with snapshots on", Duration::from_secs(90), || async {
        fetch().await.filter(|s: &RollupState| s.checkpoint_count >= third.checkpoint_count + 2)
    })
    .await;
    let stopped = Command::new("kill").args(["-INT", &node.0.id().to_string()]).status().unwrap();
    assert!(stopped.success());
    let exit = node.0.wait().unwrap();
    assert!(exit.success(), "a graceful stop: {exit}");
    let log3 = std::fs::read_to_string(dir.join("node-3.log")).unwrap();
    assert!(log3.contains("saved a snapshot at slot"), "a stop saves a snapshot:\n{log3}");
    assert!(!neuron_node::snapshot::list(&data_dir).unwrap().is_empty());

    let node = run_node("node-4.log");
    let fifth = wait_for("2 more checkpoints after a restart from the snapshot", Duration::from_secs(90), || async {
        fetch().await.filter(|s: &RollupState| s.checkpoint_count >= fourth.checkpoint_count + 2)
    })
    .await;
    drop(node);
    let log4 = std::fs::read_to_string(dir.join("node-4.log")).unwrap();
    assert!(log4.contains("started from the snapshot at slot"), "restores the snapshot:\n{log4}");
    assert!(log4.contains("replayed 0 blocks"), "re-executes nothing after a graceful stop:\n{log4}");
    assert!(log4.contains("settlement: synced"), "poster resyncs:\n{log4}");
    let (hash, root) = local_block(&data_dir, fifth.latest_slot);
    assert_eq!(Hash::new_from_array(fifth.latest_blockhash).to_string(), hash);
    assert_eq!(hex::encode(fifth.latest_state_root), root);
    println!("snapshots on: {} checkpoints, latest slot {}, across a restart from a snapshot", fifth.checkpoint_count, fifth.latest_slot);
}

//! The deposit relayer for `neuron_bridge`: copies Solana deposits to the rollup.
//!
//! Every `poll_ms` it compares the Solana bridge's `deposit_count` (read at
//! **finalized** commitment, so a Solana fork can't leave unbacked tokens on the
//! rollup) with the rollup bridge's `next_deposit`, reads the missing `Deposit`
//! records, and submits one `rollup_relay_deposit` per deposit, in order, straight
//! into this node's mempool. The program on the rollup refuses anything out of order
//! or whose fields don't fold to the Solana bridge's deposit chain value.
//!
//! Withdrawals need nothing from here: the poster checkpoints state roots, the node
//! keeps proof snapshots at those slots, and anyone proves a withdrawal on Solana.

use {
    crate::{
        config::{BridgeConfig, SettlementConfig},
        node::Node,
        settlement::{account_discriminator, discriminator, Settlement},
    },
    anyhow::{bail, Result},
    log::{error, info, warn},
    solana_commitment_config::CommitmentConfig,
    solana_instruction::{AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_pubkey::Pubkey,
    solana_sdk_ids::system_program,
    solana_signature::Signature,
    solana_signer::Signer,
    solana_transaction::Transaction,
    std::{
        sync::Arc,
        time::{Duration, Instant},
    },
};

pub const PROGRAM_ID: Pubkey = Pubkey::from_str_const("3a9bnLetTB5TRzRmLW3c6tcKQ6Qcb9cU73BhaS4Qc4ji");
pub const TOKEN_PROGRAM_ID: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM_ID: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub const BRIDGE_SEED: &[u8] = b"bridge";
pub const DEPOSIT_SEED: &[u8] = b"deposit";
pub const ROLLUP_BRIDGE_SEED: &[u8] = b"rollup-bridge";
pub const WRAPPED_SEED: &[u8] = b"wrapped";
pub const WITHDRAWAL_SEED: &[u8] = b"withdrawal";

/// Deposits relayed per round.
pub const MAX_BATCH: u64 = 16;

pub fn bridge_pda(chain_id: u64) -> Pubkey {
    Pubkey::find_program_address(&[BRIDGE_SEED, &chain_id.to_le_bytes()], &PROGRAM_ID).0
}
pub fn deposit_pda(bridge: &Pubkey, index: u64) -> Pubkey {
    Pubkey::find_program_address(&[DEPOSIT_SEED, bridge.as_ref(), &index.to_le_bytes()], &PROGRAM_ID).0
}
pub fn rollup_bridge_pda(chain_id: u64) -> Pubkey {
    Pubkey::find_program_address(&[ROLLUP_BRIDGE_SEED, &chain_id.to_le_bytes()], &PROGRAM_ID).0
}
pub fn wrapped_mint_pda(rollup_bridge: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[WRAPPED_SEED, rollup_bridge.as_ref(), mint.as_ref()], &PROGRAM_ID).0
}
pub fn withdrawal_pda(chain_id: u64, index: u64) -> Pubkey {
    Pubkey::find_program_address(&[WITHDRAWAL_SEED, &chain_id.to_le_bytes(), &index.to_le_bytes()], &PROGRAM_ID).0
}
pub fn associated_token(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID).0
}

fn check_discriminator(data: &[u8], name: &str, min_len: usize) -> Result<()> {
    if data.len() < min_len {
        bail!("{name} account is {} bytes, expected at least {min_len}", data.len());
    }
    if data[..8] != account_discriminator(name) {
        bail!("account is not a {name} (discriminator mismatch)");
    }
    Ok(())
}
fn u64_at(data: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(data[o..o + 8].try_into().unwrap())
}
fn b32_at(data: &[u8], o: usize) -> [u8; 32] {
    data[o..o + 32].try_into().unwrap()
}

/// The Solana `Bridge` fields the relayer needs (offsets documented in the program).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeState {
    pub chain_id: u64,
    pub paused: bool,
    pub deposit_count: u64,
    pub deposit_chain: [u8; 32],
}

impl BridgeState {
    pub fn parse(data: &[u8]) -> Result<Self> {
        check_discriminator(data, "Bridge", 162)?;
        Ok(BridgeState {
            chain_id: u64_at(data, 72),
            paused: data[112] != 0,
            deposit_count: u64_at(data, 113),
            deposit_chain: b32_at(data, 121),
        })
    }
}

/// A Solana `Deposit` record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepositRecord {
    pub index: u64,
    pub depositor: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub decimals: u8,
    pub chain: [u8; 32],
}

impl DepositRecord {
    pub fn parse(data: &[u8]) -> Result<Self> {
        check_discriminator(data, "Deposit", 162)?;
        Ok(DepositRecord {
            index: u64_at(data, 8),
            depositor: Pubkey::new_from_array(b32_at(data, 16)),
            recipient: Pubkey::new_from_array(b32_at(data, 48)),
            mint: Pubkey::new_from_array(b32_at(data, 80)),
            amount: u64_at(data, 112),
            decimals: data[120],
            chain: b32_at(data, 121),
        })
    }
}

/// The rollup's `RollupBridge`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollupBridgeState {
    pub admin: Pubkey,
    pub relayer: Pubkey,
    pub chain_id: u64,
    pub next_deposit: u64,
    pub deposit_chain: [u8; 32],
    pub withdrawal_count: u64,
}

impl RollupBridgeState {
    pub fn parse(data: &[u8]) -> Result<Self> {
        check_discriminator(data, "RollupBridge", 129)?;
        Ok(RollupBridgeState {
            admin: Pubkey::new_from_array(b32_at(data, 8)),
            relayer: Pubkey::new_from_array(b32_at(data, 40)),
            chain_id: u64_at(data, 72),
            next_deposit: u64_at(data, 80),
            deposit_chain: b32_at(data, 88),
            withdrawal_count: u64_at(data, 120),
        })
    }
}

/// `rollup_relay_deposit(RelayedDeposit)` on the rollup.
pub fn relay_deposit_ix(relayer: &Pubkey, chain_id: u64, d: &DepositRecord) -> Instruction {
    let rollup_bridge = rollup_bridge_pda(chain_id);
    let wrapped_mint = wrapped_mint_pda(&rollup_bridge, &d.mint);
    let mut data = discriminator("rollup_relay_deposit").to_vec();
    data.extend_from_slice(&d.index.to_le_bytes());
    data.extend_from_slice(d.depositor.as_ref());
    data.extend_from_slice(d.recipient.as_ref());
    data.extend_from_slice(d.mint.as_ref());
    data.extend_from_slice(&d.amount.to_le_bytes());
    data.push(d.decimals);
    data.extend_from_slice(&d.chain);
    Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*relayer, true),
            AccountMeta::new(rollup_bridge, false),
            AccountMeta::new(wrapped_mint, false),
            AccountMeta::new_readonly(d.recipient, false),
            AccountMeta::new(associated_token(&d.recipient, &wrapped_mint), false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(ATA_PROGRAM_ID, false),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
        data,
    }
}

/// Logs a warning once per distinct reason, then stays quiet until it changes.
#[derive(Default)]
struct Quiet(Option<String>);
impl Quiet {
    fn warn(&mut self, msg: String) {
        if self.0.as_deref() != Some(msg.as_str()) {
            warn!("{msg}");
            self.0 = Some(msg);
        }
    }
    fn clear(&mut self) {
        self.0 = None;
    }
}

const LAND_TIMEOUT: Duration = Duration::from_secs(30);

/// Relay deposits until the process exits. `relayer` is read at startup
/// (`neuron-node` refuses to start if it can't be).
pub async fn run_relayer(settlement_config: SettlementConfig, config: BridgeConfig, relayer: Keypair, node: Arc<Node>) {
    let chain_id = settlement_config.chain_id;
    let solana = Settlement::new(&settlement_config);
    let bridge = bridge_pda(chain_id);
    let rollup_bridge = rollup_bridge_pda(chain_id);
    info!(
        "bridge: relaying deposits from {} (bridge {bridge}) to rollup bridge {rollup_bridge} as {}",
        solana.url(),
        relayer.pubkey()
    );
    let poll = Duration::from_millis(config.poll_ms);
    let mut quiet = Quiet::default();
    let mut first = true;
    loop {
        if !first {
            tokio::time::sleep(poll).await;
        }
        first = false;

        // Rollup side: where we are.
        let Some(account) = node.chain().rollup.get_account(&rollup_bridge) else {
            quiet.warn(format!(
                "bridge: rollup bridge {rollup_bridge} isn't initialized yet (rollup_initialize, signed by the \
                 program's genesis upgrade_authority); waiting"
            ));
            continue;
        };
        let rb = match RollupBridgeState::parse(solana_account::ReadableAccount::data(&account)) {
            Ok(rb) => rb,
            Err(e) => {
                quiet.warn(format!("bridge: rollup bridge {rollup_bridge}: {e:#}"));
                continue;
            }
        };
        if rb.relayer != relayer.pubkey() {
            quiet.warn(format!(
                "bridge: the rollup bridge's relayer is {}, this node signs as {}; not relaying",
                rb.relayer,
                relayer.pubkey()
            ));
            continue;
        }

        // Solana side: how many deposits are final.
        let state = match solana.client.get_account_with_commitment(&bridge, CommitmentConfig::finalized()).await {
            Ok(r) => match r.value.map(|a| BridgeState::parse(&a.data)).transpose() {
                Ok(Some(state)) => state,
                Ok(None) => {
                    quiet.warn(format!("bridge: Solana bridge {bridge} (chain_id {chain_id}) isn't initialized; waiting"));
                    continue;
                }
                Err(e) => {
                    quiet.warn(format!("bridge: Solana bridge {bridge}: {e:#}"));
                    continue;
                }
            },
            Err(e) => {
                quiet.warn(solana.redact(format!("bridge: reading the Solana bridge: {e}")));
                continue;
            }
        };
        quiet.clear();
        if state.deposit_count <= rb.next_deposit {
            continue;
        }

        let end = state.deposit_count.min(rb.next_deposit + MAX_BATCH);
        let keys: Vec<Pubkey> = (rb.next_deposit..end).map(|i| deposit_pda(&bridge, i)).collect();
        let accounts = match solana.client.get_multiple_accounts_with_commitment(&keys, CommitmentConfig::finalized()).await {
            Ok(r) => r.value,
            Err(e) => {
                warn!("{}", solana.redact(format!("bridge: reading deposits: {e}")));
                continue;
            }
        };
        let mut deposits = Vec::new();
        for (i, account) in (rb.next_deposit..end).zip(accounts) {
            match account.map(|a| DepositRecord::parse(&a.data)) {
                Some(Ok(d)) if d.index == i => deposits.push(d),
                Some(Ok(d)) => {
                    error!("bridge: deposit record {} says index {}; not relaying", deposit_pda(&bridge, i), d.index);
                    break;
                }
                Some(Err(e)) => {
                    error!("bridge: deposit {i}: {e:#}");
                    break;
                }
                None => break, // not visible at finalized yet
            }
        }
        if deposits.is_empty() {
            continue;
        }

        let blockhash = node.chain().rollup.latest_blockhash();
        let mut sent: Vec<(u64, Signature)> = Vec::new();
        for d in &deposits {
            let ix = relay_deposit_ix(&relayer.pubkey(), chain_id, d);
            let tx = Transaction::new_signed_with_payer(&[ix], Some(&relayer.pubkey()), &[&relayer], blockhash);
            match node.submit(tx) {
                Ok(signature) => sent.push((d.index, signature)),
                Err(e) => {
                    error!("bridge: submitting deposit {}: {e}", d.index);
                    break;
                }
            }
        }

        // Wait for them to land before the next round reads `next_deposit`.
        let started = Instant::now();
        for (index, signature) in sent {
            loop {
                if let Some(status) = node.chain().status(&signature) {
                    match status.err {
                        None => info!(
                            "bridge: relayed deposit {index} at rollup slot {} ({signature})",
                            status.slot
                        ),
                        Some(err) => error!("bridge: deposit {index} failed on the rollup: {err} ({signature})"),
                    }
                    break;
                }
                if started.elapsed() > LAND_TIMEOUT {
                    warn!("bridge: deposit {index} ({signature}) hasn't landed after {LAND_TIMEOUT:?}");
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discriminators_match_the_idl() {
        // From target/idl/neuron_bridge.json.
        let idl: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/idl/neuron_bridge.json"))
                .expect("target/idl/neuron_bridge.json: run `anchor build` at the repo root"),
        )
        .unwrap();
        let disc = |section: &str, name: &str| -> Vec<u8> {
            let entry = idl[section].as_array().unwrap().iter().find(|e| e["name"] == name).unwrap();
            entry["discriminator"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u8).collect()
        };
        assert_eq!(disc("instructions", "rollup_relay_deposit"), discriminator("rollup_relay_deposit"));
        assert_eq!(disc("accounts", "Bridge"), account_discriminator("Bridge"));
        assert_eq!(disc("accounts", "Deposit"), account_discriminator("Deposit"));
        assert_eq!(disc("accounts", "RollupBridge"), account_discriminator("RollupBridge"));
    }

    #[test]
    fn parses_the_documented_layouts() {
        let mut data = vec![0u8; 162];
        data[..8].copy_from_slice(&account_discriminator("Bridge"));
        data[72..80].copy_from_slice(&7u64.to_le_bytes());
        data[112] = 1;
        data[113..121].copy_from_slice(&42u64.to_le_bytes());
        data[121..153].fill(5);
        assert_eq!(
            BridgeState::parse(&data).unwrap(),
            BridgeState { chain_id: 7, paused: true, deposit_count: 42, deposit_chain: [5; 32] }
        );

        let mut data = vec![0u8; 162];
        data[..8].copy_from_slice(&account_discriminator("Deposit"));
        data[8..16].copy_from_slice(&3u64.to_le_bytes());
        data[16..48].fill(1);
        data[48..80].fill(2);
        data[80..112].fill(3);
        data[112..120].copy_from_slice(&1_000u64.to_le_bytes());
        data[120] = 6;
        data[121..153].fill(9);
        let d = DepositRecord::parse(&data).unwrap();
        assert_eq!(d.index, 3);
        assert_eq!(d.depositor, Pubkey::new_from_array([1; 32]));
        assert_eq!(d.recipient, Pubkey::new_from_array([2; 32]));
        assert_eq!(d.mint, Pubkey::new_from_array([3; 32]));
        assert_eq!((d.amount, d.decimals, d.chain), (1_000, 6, [9; 32]));
        data[0] ^= 1;
        assert!(DepositRecord::parse(&data).is_err());

        let mut data = vec![0u8; 129];
        data[..8].copy_from_slice(&account_discriminator("RollupBridge"));
        data[40..72].fill(4);
        data[72..80].copy_from_slice(&7u64.to_le_bytes());
        data[80..88].copy_from_slice(&11u64.to_le_bytes());
        let rb = RollupBridgeState::parse(&data).unwrap();
        assert_eq!((rb.relayer, rb.chain_id, rb.next_deposit), (Pubkey::new_from_array([4; 32]), 7, 11));
    }

    #[test]
    fn relay_instruction_layout() {
        let d = DepositRecord {
            index: 5,
            depositor: Pubkey::new_unique(),
            recipient: Pubkey::new_unique(),
            mint: Pubkey::new_unique(),
            amount: 77,
            decimals: 6,
            chain: [8; 32],
        };
        let relayer = Pubkey::new_unique();
        let ix = relay_deposit_ix(&relayer, 9, &d);
        assert_eq!(ix.data.len(), 8 + 8 + 32 * 3 + 8 + 1 + 32);
        assert_eq!(&ix.data[8..16], &5u64.to_le_bytes());
        assert_eq!(&ix.data[112..120], &77u64.to_le_bytes());
        assert_eq!(ix.data[120], 6);
        let rb = rollup_bridge_pda(9);
        let wrapped = wrapped_mint_pda(&rb, &d.mint);
        assert_eq!(ix.accounts[1].pubkey, rb);
        assert_eq!(ix.accounts[2].pubkey, wrapped);
        assert_eq!(ix.accounts[4].pubkey, associated_token(&d.recipient, &wrapped));
        assert!(ix.accounts[0].is_signer && ix.accounts[0].is_writable);
    }
}

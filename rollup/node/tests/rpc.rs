//! JSON-RPC handlers: response shapes that web3.js / Anchor / solana-rpc-client parse.

mod common;

use {
    common::*,
    futures_util::{SinkExt, StreamExt},
    neuron_node::{
        server::{self, Listeners},
        util::b64,
        Node,
    },
    serde_json::{json, Value},
    solana_commitment_config::CommitmentConfig,
    solana_instruction::error::InstructionError,
    solana_keypair::Keypair,
    solana_message::Message,
    solana_pubkey::Pubkey,
    solana_rpc_client::nonblocking::rpc_client::RpcClient,
    solana_signer::Signer,
    solana_system_interface::instruction::{create_account, transfer},
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::{
        net::SocketAddr,
        sync::{atomic::AtomicBool, Arc},
        time::Duration,
    },
    tokio_tungstenite::tungstenite::Message as WsMessage,
};

fn encode(tx: &Transaction) -> String {
    b64(&bincode::serialize(tx).unwrap())
}

fn started_node(name: &str) -> (Node, std::path::PathBuf) {
    let dir = temp_dir(name);
    let node = open_node(&dir);
    node.produce_block(GENESIS + 1);
    (node, dir)
}

fn latest_blockhash(node: &Node) -> solana_hash::Hash {
    node.chain().rollup.latest_blockhash()
}

#[test]
fn chain_info_methods() {
    let (node, _dir) = started_node("info");
    let v = result(&node, "getLatestBlockhash", json!([{"commitment": "finalized"}]));
    assert_eq!(v["context"]["slot"], 1);
    assert_eq!(v["value"]["blockhash"], latest_blockhash(&node).to_string());
    assert_eq!(v["value"]["lastValidBlockHeight"], 1 + 150);
    assert_eq!(result(&node, "getBlockHeight", json!([])), 1);
    assert_eq!(result(&node, "getSlot", json!([{"commitment": "processed"}])), 1);
    assert_eq!(result(&node, "getHealth", json!([])), "ok");
    assert_eq!(result(&node, "getVersion", json!([]))["solana-core"], "3.0.13");
    assert_eq!(result(&node, "getGenesisHash", json!([])), node.chain().genesis.genesis_blockhash);
    let epoch = result(&node, "getEpochInfo", json!([]));
    assert_eq!((epoch["absoluteSlot"].clone(), epoch["blockHeight"].clone(), epoch["epoch"].clone()), (json!(1), json!(1), json!(0)));
    assert_eq!(result(&node, "getMinimumBalanceForRentExemption", json!([165])), 2_039_280);
    assert_eq!(result(&node, "getRecentPrioritizationFees", json!([])), json!([]));
    let valid = result(&node, "isBlockhashValid", json!([latest_blockhash(&node).to_string()]));
    assert_eq!(valid["value"], true);
    let invalid = result(&node, "isBlockhashValid", json!([Pubkey::new_unique().to_string()]));
    assert_eq!(invalid["value"], false);

    let alice = alice();
    let message = Message::new_with_blockhash(
        &[
            solana_compute_budget_interface::ComputeBudgetInstruction::set_compute_unit_price(1_000_000),
            solana_compute_budget_interface::ComputeBudgetInstruction::set_compute_unit_limit(10_000),
            transfer(&alice.pubkey(), &Pubkey::new_unique(), 1),
        ],
        Some(&alice.pubkey()),
        &latest_blockhash(&node),
    );
    let fee = result(&node, "getFeeForMessage", json!([b64(&bincode::serialize(&message).unwrap())]));
    assert_eq!(fee["value"], 5_000 + 10_000, "signature fee plus 1 lamport/CU × 10k CU");

    let missing = call(&node, "getBlockProduction", json!([]));
    assert_eq!(missing["error"]["code"], -32601);
}

#[test]
fn send_preflight_failure_carries_the_error_and_logs() {
    let (node, _dir) = started_node("preflight");
    let alice = alice();
    let tx = Transaction::new_signed_with_payer(
        &[transfer(&alice.pubkey(), &Pubkey::new_unique(), 1_000_000 * SOL)],
        Some(&alice.pubkey()),
        &[&alice],
        latest_blockhash(&node),
    );
    let response = call(&node, "sendTransaction", json!([encode(&tx), {"encoding": "base64"}]));
    let error = &response["error"];
    assert_eq!(error["code"], -32002);
    assert_eq!(
        error["message"],
        "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1"
    );
    assert_eq!(error["data"]["err"], json!({"InstructionError": [0, {"Custom": 1}]}));
    let logs: Vec<&str> = error["data"]["logs"].as_array().unwrap().iter().map(|l| l.as_str().unwrap()).collect();
    assert_eq!(logs[0], "Program 11111111111111111111111111111111 invoke [1]");
    assert!(logs.iter().any(|l| l.contains("insufficient lamports")), "{logs:?}");
    assert!(error["data"]["unitsConsumed"].as_u64().unwrap() > 0);
    assert_eq!(error["data"]["accounts"], Value::Null);
    assert_eq!(error["data"]["returnData"], Value::Null);
    assert_eq!(node.mempool_len(), 0, "a failed preflight queues nothing");

    // Stale blockhash: also a preflight failure, as on Solana.
    let stale = Transaction::new_signed_with_payer(
        &[transfer(&alice.pubkey(), &Pubkey::new_unique(), 1)],
        Some(&alice.pubkey()),
        &[&alice],
        solana_hash::Hash::new_unique(),
    );
    let response = call(&node, "sendTransaction", json!([encode(&stale), {"encoding": "base64"}]));
    assert_eq!(response["error"]["message"], "Transaction simulation failed: Blockhash not found");
    assert_eq!(response["error"]["data"]["err"], "BlockhashNotFound");

    // A bad signature.
    let mut forged = tx.clone();
    forged.message.instructions[0].data[4] ^= 1;
    let response = call(&node, "sendTransaction", json!([encode(&forged), {"encoding": "base64"}]));
    assert_eq!(response["error"]["code"], -32003);

    // skipPreflight queues it; the block records the failure and the status reports it.
    let sig = result(&node, "sendTransaction", json!([encode(&tx), {"encoding": "base64", "skipPreflight": true}]));
    node.produce_block(GENESIS + 2);
    let status = result(&node, "getSignatureStatuses", json!([[sig]]));
    assert_eq!(status["value"][0]["err"], json!({"InstructionError": [0, {"Custom": 1}]}));
    assert_eq!(status["value"][0]["status"], json!({"Err": {"InstructionError": [0, {"Custom": 1}]}}));
    let t = result(&node, "getTransaction", json!([sig]));
    assert_eq!(t["meta"]["fee"], 5_000);
    assert!(t["meta"]["logMessages"].as_array().unwrap().len() >= 2);
}

#[test]
fn send_confirm_and_get_transaction() {
    let (node, _dir) = started_node("send");
    let alice = alice();
    let bob = Pubkey::new_unique();
    let bh = latest_blockhash(&node);
    let t1 = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, SOL)], Some(&alice.pubkey()), &[&alice], bh);
    let t2 = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob, 2 * SOL)], Some(&alice.pubkey()), &[&alice], bh);

    // base58 (the default) and base64.
    let s1 = result(&node, "sendTransaction", json!([bs58::encode(bincode::serialize(&t1).unwrap()).into_string()]));
    let s2 = result(&node, "sendTransaction", json!([encode(&t2), {"encoding": "base64"}]));
    assert_eq!(s1, t1.signatures[0].to_string());
    // Resending a pending transaction is idempotent.
    assert_eq!(result(&node, "sendTransaction", json!([encode(&t2), {"encoding": "base64"}])), s2);
    assert_eq!(node.mempool_len(), 2);
    assert_eq!(result(&node, "getSignatureStatuses", json!([[s1]]))["value"][0], Value::Null);

    let block = node.produce_block(GENESIS + 10);
    let statuses = result(&node, "getSignatureStatuses", json!([[s1, s2, Keypair::new().sign_message(b"x").to_string()], {"searchTransactionHistory": true}]));
    for i in 0..2 {
        let s = &statuses["value"][i];
        assert_eq!(s["slot"], block.slot);
        assert_eq!(s["err"], Value::Null);
        assert_eq!(s["status"], json!({"Ok": null}));
        assert_eq!(s["confirmationStatus"], "finalized");
        assert_eq!(s["confirmations"], Value::Null);
    }
    assert_eq!(statuses["value"][2], Value::Null);

    // Balances, the second transfer sees the first one's effect (same block).
    let t = result(&node, "getTransaction", json!([s2, {"encoding": "json", "maxSupportedTransactionVersion": 0}]));
    assert_eq!(t["slot"], block.slot);
    assert_eq!(t["blockTime"], GENESIS + 10);
    assert_eq!(t["version"], "legacy");
    let msg = &t["transaction"]["message"];
    assert_eq!(msg["accountKeys"], json!([alice.pubkey().to_string(), bob.to_string(), "11111111111111111111111111111111"]));
    assert_eq!(msg["header"], json!({"numRequiredSignatures": 1, "numReadonlySignedAccounts": 0, "numReadonlyUnsignedAccounts": 1}));
    assert_eq!(msg["recentBlockhash"], bh.to_string());
    assert_eq!(msg["instructions"][0]["programIdIndex"], 2);
    assert_eq!(msg["instructions"][0]["accounts"], json!([0, 1]));
    assert_eq!(msg["instructions"][0]["data"], bs58::encode(&t2.message.instructions[0].data).into_string());
    assert_eq!(t["transaction"]["signatures"], json!([s2]));
    let meta = &t["meta"];
    let alice_start = 100 * SOL - SOL - 5_000;
    assert_eq!(meta["preBalances"], json!([alice_start, SOL, 1]));
    assert_eq!(meta["postBalances"], json!([alice_start - 2 * SOL - 5_000, 3 * SOL, 1]));
    assert_eq!(meta["fee"], 5_000);
    assert_eq!(meta["err"], Value::Null);
    assert_eq!(meta["innerInstructions"], json!([]));
    assert_eq!(meta["preTokenBalances"], json!([]));
    assert_eq!(meta["postTokenBalances"], json!([]));
    assert_eq!(meta["loadedAddresses"], json!({"writable": [], "readonly": []}));
    assert_eq!(meta["computeUnitsConsumed"], 150);
    assert_eq!(meta["logMessages"], json!(["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success"]));

    let parsed = result(&node, "getTransaction", json!([s2, {"encoding": "jsonParsed"}]));
    assert_eq!(parsed["transaction"]["message"]["accountKeys"][0], json!({"pubkey": alice.pubkey().to_string(), "signer": true, "writable": true, "source": "transaction"}));
    assert_eq!(parsed["transaction"]["message"]["instructions"][0]["programId"], "11111111111111111111111111111111");
    let raw = result(&node, "getTransaction", json!([s2, {"encoding": "base64"}]));
    assert_eq!(raw["transaction"], json!([encode(&t2), "base64"]));
    assert_eq!(result(&node, "getTransaction", json!([Keypair::new().sign_message(b"y").to_string()])), Value::Null);

    // A duplicate in a later block is rejected without hiding the original status.
    node.submit(t2.clone()).unwrap();
    node.produce_block(GENESIS + 11);
    assert_eq!(result(&node, "getSignatureStatuses", json!([[s2]]))["value"][0]["err"], Value::Null);
    assert_eq!(result(&node, "getBalance", json!([bob.to_string()]))["value"], 3 * SOL);
}

#[test]
fn tokens_program_accounts_and_inner_instructions() {
    let (node, _dir) = started_node("tokens");
    let alice = alice();
    let mint = Keypair::new();
    let bob = Pubkey::new_unique();
    let rent = solana_rent::Rent::default().minimum_balance(82);
    let tx = Transaction::new_signed_with_payer(
        &[
            create_account(&alice.pubkey(), &mint.pubkey(), rent, 82, &TOKEN),
            initialize_mint2(&mint.pubkey(), &alice.pubkey(), 6),
            create_ata(&alice.pubkey(), &alice.pubkey(), &mint.pubkey()),
            create_ata(&alice.pubkey(), &bob, &mint.pubkey()),
            mint_to(&mint.pubkey(), &ata(&alice.pubkey(), &mint.pubkey()), &alice.pubkey(), 1_500_000),
        ],
        Some(&alice.pubkey()),
        &[&alice, &mint],
        latest_blockhash(&node),
    );
    let sig = result(&node, "sendTransaction", json!([encode(&tx), {"encoding": "base64"}]));
    node.produce_block(GENESIS + 5);
    let alice_ata = ata(&alice.pubkey(), &mint.pubkey());

    let balance = result(&node, "getTokenAccountBalance", json!([alice_ata.to_string()]));
    assert_eq!(balance["value"], json!({"amount": "1500000", "decimals": 6, "uiAmount": 1.5, "uiAmountString": "1.5"}));
    let supply = result(&node, "getTokenSupply", json!([mint.pubkey().to_string()]));
    assert_eq!(supply["value"]["amount"], "1500000");
    assert_eq!(call(&node, "getTokenAccountBalance", json!([alice.pubkey().to_string()]))["error"]["code"], -32602);

    // getProgramAccounts: all Token accounts, then filtered to this mint's token accounts.
    let all = result(&node, "getProgramAccounts", json!([TOKEN.to_string(), {"encoding": "base64"}]));
    assert_eq!(all.as_array().unwrap().len(), 3, "the mint and two token accounts");
    let filtered = result(
        &node,
        "getProgramAccounts",
        json!([TOKEN.to_string(), {"encoding": "base64", "withContext": true, "filters": [
            {"dataSize": 165},
            {"memcmp": {"offset": 0, "bytes": mint.pubkey().to_string()}},
        ]}]),
    );
    let accounts = filtered["value"].as_array().unwrap();
    assert_eq!(accounts.len(), 2);
    assert_eq!(filtered["context"]["slot"], 2);
    let by_owner = result(
        &node,
        "getProgramAccounts",
        json!([TOKEN.to_string(), {"filters": [{"memcmp": {"offset": 32, "bytes": b64(bob.as_ref()), "encoding": "base64"}}]}]),
    );
    assert_eq!(by_owner.as_array().unwrap().len(), 1);
    assert_eq!(by_owner[0]["pubkey"], ata(&bob, &mint.pubkey()).to_string());
    assert_eq!(by_owner[0]["account"]["owner"], TOKEN.to_string());
    assert_eq!(by_owner[0]["account"]["space"], 165);
    let owned = result(&node, "getTokenAccountsByOwner", json!([bob.to_string(), {"mint": mint.pubkey().to_string()}, {"encoding": "base64"}]));
    assert_eq!(owned["value"].as_array().unwrap().len(), 1);

    // getAccountInfo encodings and getMultipleAccounts.
    let info = result(&node, "getAccountInfo", json!([alice_ata.to_string(), {"encoding": "base64", "dataSlice": {"offset": 64, "length": 8}}]));
    assert_eq!(info["value"]["data"], json!([b64(&1_500_000u64.to_le_bytes()), "base64"]));
    let parsed = result(&node, "getAccountInfo", json!([alice_ata.to_string(), {"encoding": "jsonParsed"}]));
    assert_eq!(parsed["value"]["data"][1], "base64");
    let multi = result(&node, "getMultipleAccounts", json!([[alice_ata.to_string(), Pubkey::new_unique().to_string()], {"encoding": "base64"}]));
    assert_eq!(multi["value"][0]["lamports"], 2_039_280);
    assert_eq!(multi["value"][1], Value::Null);
    assert_eq!(result(&node, "getAccountInfo", json!([Pubkey::new_unique().to_string()]))["value"], Value::Null);

    // Inner instructions: the ATA program's CPIs (system + token) under instructions 2 and 3.
    let t = result(&node, "getTransaction", json!([sig, {"encoding": "json"}]));
    let inner = t["meta"]["innerInstructions"].as_array().unwrap();
    assert_eq!(inner.iter().map(|i| i["index"].as_u64().unwrap()).collect::<Vec<_>>(), vec![2, 3]);
    let keys: Vec<String> = t["transaction"]["message"]["accountKeys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect();
    let programs: Vec<&str> = inner[0]["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ix| {
            assert_eq!(ix["stackHeight"], 2);
            assert!(ix["data"].is_string() && ix["accounts"].is_array());
            keys[ix["programIdIndex"].as_u64().unwrap() as usize].as_str()
        })
        .collect();
    assert!(programs.contains(&"11111111111111111111111111111111"), "{programs:?}");
    assert!(programs.contains(&TOKEN.to_string().as_str()), "{programs:?}");
    let parsed = result(&node, "getTransaction", json!([sig, {"encoding": "jsonParsed"}]));
    assert!(parsed["meta"]["innerInstructions"][0]["instructions"][0]["programId"].is_string());

    // A failing token transfer: the preflight error carries the Token program's logs.
    let tx = Transaction::new_signed_with_payer(
        &[token_transfer(&alice_ata, &ata(&bob, &mint.pubkey()), &alice.pubkey(), 2_000_000)],
        Some(&alice.pubkey()),
        &[&alice],
        latest_blockhash(&node),
    );
    let response = call(&node, "sendTransaction", json!([encode(&tx), {"encoding": "base64"}]));
    assert_eq!(response["error"]["data"]["err"], json!({"InstructionError": [0, {"Custom": 1}]}));
    let logs = response["error"]["data"]["logs"].to_string();
    assert!(logs.contains("Error: insufficient funds"), "{logs}");
}

#[test]
fn simulate_transaction() {
    let (node, _dir) = started_node("simulate");
    let alice = alice();
    let bob = Pubkey::new_unique();
    let root = node.chain().rollup.state_root();

    // Unsigned, with a junk blockhash, replaced by the node.
    let message = Message::new_with_blockhash(&[transfer(&alice.pubkey(), &bob, SOL)], Some(&alice.pubkey()), &solana_hash::Hash::new_unique());
    let unsigned = Transaction::new_unsigned(message);
    let v = result(
        &node,
        "simulateTransaction",
        json!([encode(&unsigned), {"encoding": "base64", "replaceRecentBlockhash": true, "sigVerify": false,
               "accounts": {"addresses": [bob.to_string()], "encoding": "base64"}}]),
    );
    let value = &v["value"];
    assert_eq!(value["err"], Value::Null);
    assert_eq!(value["unitsConsumed"], 150);
    assert_eq!(value["accounts"][0]["lamports"], SOL);
    assert_eq!(value["replacementBlockhash"]["blockhash"], latest_blockhash(&node).to_string());
    assert_eq!(value["logs"][0], "Program 11111111111111111111111111111111 invoke [1]");
    assert_eq!(node.chain().rollup.state_root(), root, "simulation commits nothing");
    assert_eq!(result(&node, "getBalance", json!([bob.to_string()]))["value"], 0);

    // Without replacement, the junk blockhash is reported, not an RPC error.
    let v = result(&node, "simulateTransaction", json!([encode(&unsigned), {"encoding": "base64"}]));
    assert_eq!(v["value"]["err"], "BlockhashNotFound");
    // sigVerify on an unsigned transaction (with a valid blockhash): -32003, as on Solana.
    let mut unsigned_valid = unsigned.clone();
    unsigned_valid.message.recent_blockhash = latest_blockhash(&node);
    let v = call(&node, "simulateTransaction", json!([encode(&unsigned_valid), {"encoding": "base64", "sigVerify": true}]));
    assert_eq!(v["error"]["code"], -32003, "{v}");
    let v = result(&node, "simulateTransaction", json!([encode(&unsigned_valid), {"encoding": "base64"}]));
    assert_eq!(v["value"]["err"], Value::Null, "sigVerify defaults to false");
    let v = call(&node, "simulateTransaction", json!([encode(&unsigned), {"encoding": "base64", "sigVerify": true, "replaceRecentBlockhash": true}]));
    assert_eq!(v["error"]["code"], -32602);
}

#[test]
fn airdrops_are_faucet_transfers_in_blocks() {
    let (node, _dir) = started_node("airdrop");
    let who = Pubkey::new_unique();
    let s1 = result(&node, "requestAirdrop", json!([who.to_string(), 2 * SOL]));
    let s2 = result(&node, "requestAirdrop", json!([who.to_string(), 2 * SOL]));
    assert_ne!(s1, s2, "identical airdrops in one block still get distinct signatures");
    assert_eq!(result(&node, "getBalance", json!([who.to_string()]))["value"], 0, "nothing changes outside a block");
    node.produce_block(GENESIS + 3);
    assert_eq!(result(&node, "getBalance", json!([who.to_string()]))["value"], 4 * SOL);
    let t = result(&node, "getTransaction", json!([s1]));
    assert_eq!(t["transaction"]["message"]["accountKeys"][0], faucet().pubkey().to_string());

    let too_much = call(&node, "requestAirdrop", json!([who.to_string(), 1_000_000 * SOL]));
    assert!(too_much["error"]["message"].as_str().unwrap().contains("airdrop failed"), "{too_much}");
}

// ---------- over the wire ----------

async fn serve(node: Arc<Node>) -> SocketAddr {
    let mut listeners = None;
    for _ in 0..20 {
        // Port P for HTTP and P + 1 for the websocket; retry if P + 1 is taken.
        if let Ok(l) = Listeners::bind("127.0.0.1:0".parse().unwrap()).await {
            listeners = Some(l);
            break;
        }
    }
    let listeners = listeners.expect("bind RPC ports");
    let addr = listeners.http.local_addr().unwrap();
    tokio::spawn(server::serve(node, listeners, std::future::pending()));
    addr
}

#[tokio::test(flavor = "multi_thread")]
async fn solana_rpc_client_works_unchanged() {
    let dir = temp_dir("rpc-client");
    let node = Arc::new(open_node(&dir));
    let stop = Arc::new(AtomicBool::new(false));
    let _loop = node.spawn_block_loop(stop.clone());
    let addr = serve(node.clone()).await;
    let client = RpcClient::new_with_commitment(format!("http://{addr}"), CommitmentConfig::confirmed());

    let alice = alice();
    let bob = Keypair::new();
    assert_eq!(client.get_balance(&alice.pubkey()).await.unwrap(), 100 * SOL);
    let blockhash = client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &bob.pubkey(), SOL)], Some(&alice.pubkey()), &[&alice], blockhash);
    client.send_and_confirm_transaction(&tx).await.unwrap();
    assert_eq!(client.get_balance(&bob.pubkey()).await.unwrap(), SOL);

    // The -32002 data parses as RpcSimulateTransactionResult: the client sees the
    // TransactionError (the settlement poster relies on the same thing against Solana).
    let blockhash = client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&[transfer(&bob.pubkey(), &alice.pubkey(), 50 * SOL)], Some(&bob.pubkey()), &[&bob], blockhash);
    let err = client.send_and_confirm_transaction(&tx).await.unwrap_err();
    assert_eq!(err.get_transaction_error(), Some(TransactionError::InstructionError(0, InstructionError::Custom(1))));

    let sig = client.request_airdrop(&bob.pubkey(), 5 * SOL).await.unwrap();
    for _ in 0..50 {
        if client.confirm_transaction(&sig).await.unwrap() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(client.get_balance(&bob.pubkey()).await.unwrap(), 6 * SOL);
    let account = client.get_account(&TOKEN).await.unwrap();
    assert!(account.executable);
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
}

#[tokio::test(flavor = "multi_thread")]
async fn signature_subscriptions_over_websocket() {
    let dir = temp_dir("ws");
    let node = Arc::new(open_node(&dir));
    node.produce_block(GENESIS + 1);
    let addr = serve(node.clone()).await;
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}", addr.port() + 1)).await.unwrap();

    async fn next(ws: &mut (impl StreamExt<Item = Result<WsMessage, tokio_tungstenite::tungstenite::Error>> + Unpin)) -> Value {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("ws message").unwrap().unwrap();
            if let WsMessage::Text(t) = msg {
                return serde_json::from_str(&t).unwrap();
            }
        }
    }

    let alice = alice();
    let tx = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &Pubkey::new_unique(), SOL)], Some(&alice.pubkey()), &[&alice], latest_blockhash(&node));
    let sig = node.submit(tx).unwrap().to_string();

    // web3.js's heartbeat is a notification (no id): no reply.
    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "method": "ping", "params": null}).to_string())).await.unwrap();
    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 1, "method": "signatureSubscribe", "params": [sig, {"commitment": "confirmed"}]}).to_string())).await.unwrap();
    let sub = next(&mut ws).await;
    assert_eq!(sub["id"], 1);
    let sub_id = sub["result"].as_u64().unwrap();

    let block = node.produce_block(GENESIS + 2);
    let note = next(&mut ws).await;
    assert_eq!(note["method"], "signatureNotification");
    assert_eq!(note["params"]["subscription"], sub_id);
    assert_eq!(note["params"]["result"], json!({"context": {"slot": block.slot}, "value": {"err": null}}));

    // Already processed: the notification follows the subscription id immediately.
    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 2, "method": "signatureSubscribe", "params": [sig]}).to_string())).await.unwrap();
    let sub = next(&mut ws).await;
    assert_eq!(sub["id"], 2);
    let note = next(&mut ws).await;
    assert_eq!(note["params"]["subscription"], sub["result"]);
    assert_eq!(note["params"]["result"]["value"]["err"], Value::Null);

    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 3, "method": "signatureUnsubscribe", "params": [sub_id]}).to_string())).await.unwrap();
    assert_eq!(next(&mut ws).await["result"], true);

    // A failed transaction reports its error; logsSubscribe sees its logs.
    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 4, "method": "logsSubscribe", "params": [{"mentions": ["11111111111111111111111111111111"]}]}).to_string())).await.unwrap();
    assert_eq!(next(&mut ws).await["id"], 4);
    let bad = Transaction::new_signed_with_payer(&[transfer(&alice.pubkey(), &Pubkey::new_unique(), 1_000 * SOL)], Some(&alice.pubkey()), &[&alice], latest_blockhash(&node));
    let bad_sig = node.submit(bad).unwrap().to_string();
    ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 5, "method": "signatureSubscribe", "params": [bad_sig]}).to_string())).await.unwrap();
    assert_eq!(next(&mut ws).await["id"], 5);
    node.produce_block(GENESIS + 3);
    let mut methods = Vec::new();
    for _ in 0..2 {
        let note = next(&mut ws).await;
        match note["method"].as_str().unwrap() {
            "signatureNotification" => assert_eq!(note["params"]["result"]["value"]["err"], json!({"InstructionError": [0, {"Custom": 1}]})),
            "logsNotification" => {
                assert_eq!(note["params"]["result"]["value"]["signature"], bad_sig);
                assert!(note["params"]["result"]["value"]["logs"].as_array().unwrap().len() >= 2);
            }
            other => panic!("unexpected {other}"),
        }
        methods.push(note["method"].as_str().unwrap().to_string());
    }
    methods.sort();
    assert_eq!(methods, ["logsNotification", "signatureNotification"]);
}

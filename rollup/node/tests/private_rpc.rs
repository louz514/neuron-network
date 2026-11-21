//! The node's RPC is private by default: bearer-token auth (HTTP and WebSocket),
//! no CORS unless an origin is allowed, browser WebSockets refused, bounded
//! WebSocket use, and settlement refusing to start without its key.

mod common;

use {
    common::*,
    futures_util::{SinkExt, StreamExt},
    neuron_node::{
        node::RpcOptions,
        server::{self, Listeners},
        Node, NodeOptions,
    },
    serde_json::{json, Value},
    solana_commitment_config::CommitmentConfig,
    solana_rpc_client::{http_sender::HttpSender, nonblocking::rpc_client::RpcClient, rpc_client::RpcClientConfig},
    std::{net::SocketAddr, process::Command, sync::Arc, time::Duration},
    tokio::io::{AsyncReadExt, AsyncWriteExt},
    tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as WsMessage},
};

const TOKEN: &str = "test-token-0123456789abcdef";

async fn serve_node(name: &str, rpc: RpcOptions, f: impl FnOnce(&mut NodeOptions)) -> (Arc<Node>, SocketAddr) {
    let dir = temp_dir(name);
    let mut options = NodeOptions { rpc, ..options(&dir) };
    f(&mut options);
    let node = Arc::new(Node::open(options, Some(&genesis_config(&dir)), Some(faucet())).unwrap());
    node.produce_block(GENESIS + 1);
    let mut listeners = None;
    for _ in 0..20 {
        if let Ok(l) = Listeners::bind("127.0.0.1:0".parse().unwrap()).await {
            listeners = Some(l);
            break;
        }
    }
    let listeners = listeners.expect("bind RPC ports");
    let addr = listeners.http.local_addr().unwrap();
    tokio::spawn(server::serve(node.clone(), listeners, std::future::pending()));
    (node, addr)
}

struct HttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl HttpResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.body))
    }
}

/// One raw HTTP/1.1 request (so every header is under the test's control).
async fn http(addr: SocketAddr, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> HttpResponse {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    if !body.is_empty() {
        request.push_str("Content-Type: application/json\r\n");
    }
    for (k, v) in headers {
        request.push_str(&format!("{k}: {v}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut raw)).await.expect("response").unwrap();
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let mut lines = head.lines();
    let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    HttpResponse { status, headers, body: body.to_string() }
}

const GET_SLOT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#;

#[tokio::test(flavor = "multi_thread")]
async fn requests_without_the_token_are_rejected() {
    let rpc = RpcOptions { auth_token: Some(TOKEN.into()), ..RpcOptions::default() };
    let (_node, addr) = serve_node("auth", rpc, |_| {}).await;
    let bearer = format!("Bearer {TOKEN}");

    let r = http(addr, "POST", "/", &[], GET_SLOT).await;
    assert_eq!(r.status, 401);
    assert_eq!(r.header("www-authenticate"), Some("Bearer"));
    assert!(r.json()["error"]["message"].as_str().unwrap().contains("Unauthorized"));
    assert_eq!(http(addr, "POST", "/", &[("Authorization", "Bearer wrong-token-0123456789")], GET_SLOT).await.status, 401);
    assert_eq!(http(addr, "POST", "/?token=wrong", &[], GET_SLOT).await.status, 401);

    let r = http(addr, "POST", "/", &[("Authorization", &bearer)], GET_SLOT).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["result"], 1);
    assert_eq!(http(addr, "POST", &format!("/?token={TOKEN}"), &[], GET_SLOT).await.json()["result"], 1);
    // Liveness stays open for load balancers.
    let r = http(addr, "GET", "/health", &[], "").await;
    assert_eq!((r.status, r.body.as_str()), (200, "ok"));

    // solana-rpc-client: refused without the header, works with it.
    let url = format!("http://{addr}");
    let anonymous = RpcClient::new_with_commitment(url.clone(), CommitmentConfig::confirmed());
    let err = anonymous.get_slot().await.unwrap_err().to_string();
    assert!(err.contains("401"), "{err}");
    let mut headers = HttpSender::default_headers();
    headers.insert(reqwest::header::AUTHORIZATION, bearer.parse().unwrap());
    let http_client = reqwest::Client::builder().default_headers(headers).build().unwrap();
    let client = RpcClient::new_sender(HttpSender::new_with_client(url, http_client), RpcClientConfig::with_commitment(CommitmentConfig::confirmed()));
    assert_eq!(client.get_slot().await.unwrap(), 1);

    // WebSocket: refused without the token; header or ?token= both work.
    let ws = format!("ws://127.0.0.1:{}", addr.port() + 1);
    match tokio_tungstenite::connect_async(ws.clone()).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => assert_eq!(response.status(), 401),
        other => panic!("expected 401, got {:?}", other.map(|_| ())),
    }
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{ws}/?token={TOKEN}")).await.unwrap();
    socket.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 1, "method": "slotSubscribe"}).to_string())).await.unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.unwrap().unwrap().unwrap();
    assert!(reply.to_text().unwrap().contains("\"result\""), "{reply}");
    let mut request = ws.clone().into_client_request().unwrap();
    request.headers_mut().insert("authorization", bearer.parse().unwrap());
    assert!(tokio_tungstenite::connect_async(request).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn cors_is_off_unless_an_origin_is_allowed() {
    let preflight = [
        ("Origin", "https://app.example.com"),
        ("Access-Control-Request-Method", "POST"),
        ("Access-Control-Request-Headers", "content-type,authorization,solana-client"),
    ];

    // Default: no CORS headers at all, and browser WebSockets are refused.
    let (_node, addr) = serve_node("no-cors", RpcOptions::default(), |_| {}).await;
    let r = http(addr, "POST", "/", &[("Origin", "https://evil.example")], GET_SLOT).await;
    assert_eq!(r.status, 200, "non-browser clients are unaffected");
    assert_eq!(r.header("access-control-allow-origin"), None);
    assert_eq!(http(addr, "OPTIONS", "/", &preflight, "").await.header("access-control-allow-origin"), None);
    let ws = format!("ws://127.0.0.1:{}", addr.port() + 1);
    let mut request = ws.clone().into_client_request().unwrap();
    request.headers_mut().insert("origin", "https://evil.example".parse().unwrap());
    match tokio_tungstenite::connect_async(request).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => assert_eq!(response.status(), 403),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }
    assert!(tokio_tungstenite::connect_async(ws).await.is_ok(), "no Origin: not a browser, allowed");

    // An allowlist: only those origins.
    let rpc = RpcOptions { cors_origins: vec!["https://app.example.com".into()], ..RpcOptions::default() };
    let (_node, addr) = serve_node("cors", rpc, |_| {}).await;
    let r = http(addr, "OPTIONS", "/", &preflight, "").await;
    assert_eq!(r.header("access-control-allow-origin"), Some("https://app.example.com"));
    assert!(r.header("access-control-allow-headers").is_some());
    let r = http(addr, "POST", "/", &[("Origin", "https://app.example.com")], GET_SLOT).await;
    assert_eq!(r.header("access-control-allow-origin"), Some("https://app.example.com"));
    let r = http(addr, "POST", "/", &[("Origin", "https://evil.example")], GET_SLOT).await;
    assert_eq!(r.header("access-control-allow-origin"), None);
    let ws = format!("ws://127.0.0.1:{}", addr.port() + 1);
    let mut request = ws.into_client_request().unwrap();
    request.headers_mut().insert("origin", "https://app.example.com".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(request).await.is_ok());
}

/// The local block explorer (a browser page on :4173) is allowed by `node/dev.toml`:
/// CORS preflight and responses for both of its origins, and its WebSocket origin.
#[tokio::test(flavor = "multi_thread")]
async fn the_dev_config_allows_the_local_explorer() {
    let config = neuron_node::Config::load(&rollup_dir().join("node/dev.toml")).unwrap();
    let explorer = ["http://localhost:4173", "http://127.0.0.1:4173"];
    for origin in explorer {
        assert!(config.rpc_cors_origins.iter().any(|o| o == origin), "dev.toml must allow {origin}");
    }
    let rpc = RpcOptions { cors_origins: config.rpc_cors_origins.clone(), ..RpcOptions::default() };
    let (_node, addr) = serve_node("explorer-cors", rpc, |_| {}).await;
    let get_block = r#"{"jsonrpc":"2.0","id":1,"method":"getBlock","params":[1,{"transactionDetails":"signatures"}]}"#;

    for origin in explorer {
        // What a browser sends before web3.js's POST (content-type + solana-client headers).
        let preflight = [
            ("Origin", origin),
            ("Access-Control-Request-Method", "POST"),
            ("Access-Control-Request-Headers", "content-type,solana-client"),
        ];
        let r = http(addr, "OPTIONS", "/", &preflight, "").await;
        assert!(r.status < 300, "{origin}: preflight status {}", r.status);
        assert_eq!(r.header("access-control-allow-origin"), Some(origin));
        assert!(r.header("access-control-allow-methods").is_some_and(|m| m.contains("POST")), "{origin}: {:?}", r.headers);
        assert!(r.header("access-control-allow-headers").is_some());

        let r = http(addr, "POST", "/", &[("Origin", origin)], get_block).await;
        assert_eq!(r.status, 200);
        assert_eq!(r.header("access-control-allow-origin"), Some(origin));
        assert!(r.json()["result"]["blockhash"].is_string(), "{}", r.body);

        // Browser WebSocket: the Origin is checked against the same list.
        let mut request = format!("ws://127.0.0.1:{}", addr.port() + 1).into_client_request().unwrap();
        request.headers_mut().insert("origin", origin.parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap_or_else(|e| panic!("{origin}: websocket refused: {e}"));
        ws.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": 1, "method": "slotSubscribe"}).to_string())).await.unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.unwrap().unwrap().unwrap();
        let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert!(reply["result"].is_u64(), "{origin}: {reply}");
    }

    // Anything else, e.g. another local dev port, is still refused.
    let other = "http://localhost:5173";
    let r = http(addr, "OPTIONS", "/", &[("Origin", other), ("Access-Control-Request-Method", "POST")], "").await;
    assert_eq!(r.header("access-control-allow-origin"), None);
    let mut request = format!("ws://127.0.0.1:{}", addr.port() + 1).into_client_request().unwrap();
    request.headers_mut().insert("origin", other.parse().unwrap());
    match tokio_tungstenite::connect_async(request).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => assert_eq!(response.status(), 403),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn websocket_use_is_bounded() {
    let rpc = RpcOptions { max_ws_subscriptions: 3, max_ws_message_bytes: 1024, max_ws_connections: 2, ..RpcOptions::default() };
    let (_node, addr) = serve_node("ws-limits", rpc, |_| {}).await;
    let ws = format!("ws://127.0.0.1:{}", addr.port() + 1);
    let (mut socket, _) = tokio_tungstenite::connect_async(ws.clone()).await.unwrap();
    let mut replies = Vec::new();
    for id in 1..=4 {
        socket.send(WsMessage::text(json!({"jsonrpc": "2.0", "id": id, "method": "slotSubscribe"}).to_string())).await.unwrap();
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.unwrap().unwrap().unwrap();
            let v: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if v["id"] == id {
                replies.push(v);
                break;
            }
        }
    }
    assert!(replies[..3].iter().all(|r| r["result"].is_u64()), "{replies:?}");
    assert!(replies[3]["error"]["message"].as_str().unwrap().contains("Too many subscriptions"), "{:?}", replies[3]);

    // A second connection is fine, a third is over the limit.
    let (second, _) = tokio_tungstenite::connect_async(ws.clone()).await.unwrap();
    match tokio_tungstenite::connect_async(ws.clone()).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => assert_eq!(response.status(), 503),
        other => panic!("expected 503, got {:?}", other.map(|_| ())),
    }
    drop(second);

    // An oversized message closes the connection.
    socket.send(WsMessage::text("x".repeat(4096))).await.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await {
                None | Some(Err(_)) | Some(Ok(WsMessage::Close(_))) => return true,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await;
    assert_eq!(closed, Ok(true));
}

#[tokio::test(flavor = "multi_thread")]
async fn health_endpoint_reports_a_stalled_block_loop() {
    let (_node, addr) = serve_node("http-health", RpcOptions::default(), |o| o.empty_block_ms = 100).await;
    assert_eq!(http(addr, "GET", "/health", &[], "").await.status, 200);
    tokio::time::sleep(Duration::from_millis(600)).await;
    let r = http(addr, "GET", "/health", &[], "").await;
    assert_eq!((r.status, r.body.as_str()), (503, "behind"));
    let r = http(addr, "POST", "/", &[], r#"{"jsonrpc":"2.0","id":1,"method":"getHealth"}"#).await;
    assert_eq!(r.json()["error"]["code"], -32005);
}

/// Settlement configured with an unreadable key: the node refuses to start (it used
/// to log one line and run with settlement silently off).
#[test]
fn an_unreadable_sequencer_key_stops_startup() {
    let dir = temp_dir("no-sequencer-key");
    let faucet_path = dir.join("faucet.json");
    solana_keypair::write_keypair_file(&faucet(), &faucet_path).unwrap();
    let config = format!(
        r#"data_dir = "data"
rpc_addr = "127.0.0.1:0"

[genesis]
genesis_time = {GENESIS}
faucet_keypair = "{faucet}"
accounts = [{{ keypair = "{faucet}", lamports = 1000000000 }}]

[settlement]
solana_rpc_url = "https://mainnet.helius-rpc.com/?api-key=SECRET-KEY-DO-NOT-LOG"
chain_id = 1
sequencer_keypair = "{missing}"
"#,
        faucet = faucet_path.display(),
        missing = dir.join("missing-sequencer.json").display(),
    );
    let path = dir.join("node.toml");
    std::fs::write(&path, config).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_neuron-node")).args(["--config"]).arg(&path).output().unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("settlement.sequencer_keypair") && stderr.contains("missing-sequencer.json"), "{stderr}");
    assert!(!stderr.contains("SECRET-KEY-DO-NOT-LOG"), "{stderr}");
}

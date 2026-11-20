//! HTTP JSON-RPC on `rpc_addr` and the PubSub WebSocket on port + 1 (where
//! web3.js looks for it by default).
//!
//! WebSocket methods: signatureSubscribe/Unsubscribe (what `confirmTransaction`
//! uses), slotSubscribe/Unsubscribe and logsSubscribe/Unsubscribe (what Anchor's
//! event listener uses).
//!
//! Private by default: bind to 127.0.0.1, no CORS headers (browsers can't read
//! responses from other origins) and browser WebSocket connections refused, unless
//! `rpc_cors_origins` allows the origin. With `rpc_auth_token`, every JSON-RPC and
//! PubSub request needs `Authorization: Bearer <token>`, or `?token=<token>` in the
//! URL (web3.js's WebSocket client can't send headers; web3.js keeps the query
//! string when it derives the WebSocket URL). `GET /health` stays open.

use {
    crate::{
        node::{BlockEvent, Node},
        rpc::{self, error_json, RpcError, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, PARSE_ERROR},
        util::constant_time_eq,
    },
    axum::{
        body::Bytes,
        extract::{
            ws::{Message, WebSocket, WebSocketUpgrade},
            State,
        },
        http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
        response::{IntoResponse, Response},
        routing::{get, post},
        Json, Router,
    },
    futures_util::{SinkExt, StreamExt},
    log::{debug, info},
    serde_json::{json, Value},
    solana_pubkey::Pubkey,
    solana_signature::Signature,
    std::{
        collections::HashMap,
        future::Future,
        net::SocketAddr,
        str::FromStr,
        sync::{
            atomic::{AtomicU64, Ordering},
            Arc,
        },
    },
    tokio::{net::TcpListener, sync::broadcast::error::RecvError},
    tower_http::cors::{AllowOrigin, Any, CorsLayer},
};

pub fn ws_addr(rpc_addr: SocketAddr) -> SocketAddr {
    SocketAddr::new(rpc_addr.ip(), rpc_addr.port() + 1)
}

pub struct Listeners {
    pub http: TcpListener,
    pub ws: TcpListener,
}

impl Listeners {
    pub async fn bind(rpc_addr: SocketAddr) -> anyhow::Result<Self> {
        let http = TcpListener::bind(rpc_addr).await.map_err(|e| anyhow::anyhow!("binding RPC {rpc_addr}: {e}"))?;
        let rpc_addr = http.local_addr()?;
        let ws_addr = ws_addr(rpc_addr);
        let ws = TcpListener::bind(ws_addr).await.map_err(|e| anyhow::anyhow!("binding websocket {ws_addr}: {e}"))?;
        Ok(Listeners { http, ws })
    }
}

/// Serve HTTP and WebSocket until `shutdown` resolves.
pub async fn serve(node: Arc<Node>, listeners: Listeners, shutdown: impl Future<Output = ()> + Send + 'static) -> anyhow::Result<()> {
    let mut http = Router::new()
        .route("/", post(http_rpc).get(health))
        .route("/health", get(health))
        .fallback(post(http_rpc))
        .with_state(node.clone());
    if let Some(cors) = cors_layer(&node.options.rpc.cors_origins) {
        http = http.layer(cors);
    }
    let ws = Router::new().route("/", get(ws_upgrade)).fallback(get(ws_upgrade)).with_state(node.clone());

    if node.options.rpc.auth_token.is_some() {
        info!("RPC authentication: bearer token required");
    }

    info!("JSON-RPC on http://{}", listeners.http.local_addr()?);
    info!("PubSub on ws://{}", listeners.ws.local_addr()?);

    let (tx, rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        shutdown.await;
        let _ = tx.send(true);
    });
    let wait = |mut rx: tokio::sync::watch::Receiver<bool>| async move {
        let _ = rx.wait_for(|stop| *stop).await;
    };
    let http = axum::serve(listeners.http, http).with_graceful_shutdown(wait(rx.clone()));
    let ws = axum::serve(listeners.ws, ws).with_graceful_shutdown(wait(rx));
    let (a, b) = tokio::join!(http, ws);
    a?;
    b?;
    Ok(())
}

/// CORS for the configured origins only; none configured, no CORS at all.
fn cors_layer(origins: &[String]) -> Option<CorsLayer> {
    if origins.is_empty() {
        return None;
    }
    let allow_origin = if origins.iter().any(|o| o == "*") {
        AllowOrigin::any()
    } else {
        AllowOrigin::list(origins.iter().filter_map(|o| HeaderValue::from_str(o).ok()))
    };
    Some(
        CorsLayer::new()
            .allow_origin(allow_origin)
            .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
            // web3.js sends `solana-client`; authenticated clients send `authorization`.
            .allow_headers(Any)
            .max_age(std::time::Duration::from_secs(24 * 3600)),
    )
}

/// The request carries the configured token (`Authorization: Bearer`, or `?token=`).
fn authorized(node: &Node, headers: &HeaderMap, uri: &Uri) -> bool {
    let Some(expected) = node.options.rpc.auth_token.as_deref() else { return true };
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, token)| token.trim().to_string());
    let query = || {
        uri.query().and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "token").map(|(_, v)| v.into_owned()))
    };
    bearer.or_else(query).is_some_and(|token| constant_time_eq(token.as_bytes(), expected.as_bytes()))
}

fn unauthorized() -> Response {
    let body = rpc::error_response(
        Value::Null,
        &RpcError::new(INVALID_REQUEST, "Unauthorized: this RPC requires `Authorization: Bearer <token>` (or ?token=<token>)"),
    );
    (StatusCode::UNAUTHORIZED, [(header::WWW_AUTHENTICATE, "Bearer")], Json(body)).into_response()
}

/// A browser's WebSocket `Origin` must be allowed explicitly (browsers don't apply
/// CORS to WebSockets). Non-browser clients send no `Origin`.
fn origin_allowed(node: &Node, headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else { return true };
    let allowed = &node.options.rpc.cors_origins;
    allowed.iter().any(|o| o == "*" || o.as_bytes() == origin.as_bytes())
}

/// `ok` while blocks are being produced; 503 `behind` once they stop (see `Node::health`).
async fn health(State(node): State<Arc<Node>>) -> Response {
    match node.health() {
        Ok(()) => "ok".into_response(),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, "behind").into_response(),
    }
}

async fn http_rpc(State(node): State<Arc<Node>>, headers: HeaderMap, uri: Uri, body: Bytes) -> Response {
    if !authorized(&node, &headers, &uri) {
        return unauthorized();
    }
    // Simulation and block reads take the chain lock; keep them off the async workers.
    match tokio::task::spawn_blocking(move || rpc::handle_body(&node, &body)).await {
        Ok(value) => Json(value).into_response(),
        Err(_) => {
            let body = rpc::error_response(Value::Null, &RpcError::new(INTERNAL_ERROR, "Internal error"));
            (StatusCode::INTERNAL_SERVER_ERROR, Json(body)).into_response()
        }
    }
}

/// Holds one of `max_ws_connections` until the session ends.
struct WsSlot(Arc<Node>);

impl Drop for WsSlot {
    fn drop(&mut self) {
        self.0.release_ws_connection();
    }
}

async fn ws_upgrade(State(node): State<Arc<Node>>, headers: HeaderMap, uri: Uri, ws: WebSocketUpgrade) -> Response {
    if !authorized(&node, &headers, &uri) {
        return unauthorized();
    }
    if !origin_allowed(&node, &headers) {
        return (StatusCode::FORBIDDEN, "origin not allowed (rpc_cors_origins)").into_response();
    }
    if !node.try_reserve_ws_connection() {
        return (StatusCode::SERVICE_UNAVAILABLE, "too many websocket connections").into_response();
    }
    let slot = WsSlot(node.clone());
    let max = node.options.rpc.max_ws_message_bytes;
    ws.max_message_size(max).max_frame_size(max).on_upgrade(move |socket| async move {
        let _slot = slot;
        ws_session(node, socket).await
    })
}

static NEXT_SUBSCRIPTION: AtomicU64 = AtomicU64::new(1);

enum Subscription {
    Signature(Signature),
    Slot,
    Logs(LogsFilter),
}

enum LogsFilter {
    All,
    Mentions(Pubkey),
}

fn notification(method: &str, subscription: u64, result: Value) -> Message {
    Message::text(json!({"jsonrpc": "2.0", "method": method, "params": {"result": result, "subscription": subscription}}).to_string())
}

fn signature_notification(subscription: u64, slot: u64, err: Value) -> Message {
    notification("signatureNotification", subscription, json!({"context": {"slot": slot}, "value": {"err": err}}))
}

async fn ws_session(node: Arc<Node>, socket: WebSocket) {
    // Subscribe to blocks before handling any request, so a block produced between a
    // subscription's status check and its registration is still delivered.
    let mut events = node.subscribe_events();
    let (mut sink, mut stream) = socket.split();
    let mut subs: HashMap<u64, Subscription> = HashMap::new();

    loop {
        let mut out: Vec<Message> = Vec::new();
        tokio::select! {
            msg = stream.next() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t.to_string(),
                    Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => continue, // ping/pong are handled by the library
                };
                match serde_json::from_str::<Value>(&text) {
                    Ok(Value::Array(reqs)) if reqs.len() > node.options.rpc.max_batch => {
                        let e = RpcError::new(INVALID_REQUEST, format!("Batch of {} requests exceeds the limit of {}", reqs.len(), node.options.rpc.max_batch));
                        out.push(Message::text(rpc::error_response(Value::Null, &e).to_string()));
                    }
                    Ok(Value::Array(reqs)) => {
                        let mut responses = Vec::new();
                        let mut notes = Vec::new();
                        for r in reqs {
                            if let Some(resp) = handle_ws_request(&node, &mut subs, r, &mut notes) {
                                responses.push(resp);
                            }
                        }
                        if !responses.is_empty() {
                            out.push(Message::text(Value::Array(responses).to_string()));
                        }
                        out.extend(notes);
                    }
                    Ok(req) => {
                        let mut notes = Vec::new();
                        if let Some(resp) = handle_ws_request(&node, &mut subs, req, &mut notes) {
                            out.push(Message::text(resp.to_string()));
                        }
                        out.extend(notes);
                    }
                    Err(_) => out.push(Message::text(rpc::error_response(Value::Null, &RpcError::new(PARSE_ERROR, "Parse error")).to_string())),
                }
            }
            event = events.recv() => {
                match event {
                    Ok(event) => block_notifications(&event, &mut subs, &mut out),
                    Err(RecvError::Lagged(n)) => {
                        debug!("websocket lagged {n} blocks; rechecking signature subscriptions");
                        recheck_signatures(&node, &mut subs, &mut out);
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        }
        for m in out {
            if sink.send(m).await.is_err() {
                return;
            }
        }
    }
}

/// Returns the response, if the message was a request (notifications such as
/// web3.js's heartbeat `ping` have no id and get none).
fn handle_ws_request(node: &Node, subs: &mut HashMap<u64, Subscription>, req: Value, notes: &mut Vec<Message>) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or_default().to_string();
    let params = req.get("params").cloned().unwrap_or(Value::Null);
    let result = ws_call(node, subs, &method, &params, notes);
    let id = id?;
    Some(match result {
        Ok(v) => json!({"jsonrpc": "2.0", "result": v, "id": id}),
        Err(e) => rpc::error_response(id, &e),
    })
}

fn ws_call(
    node: &Node,
    subs: &mut HashMap<u64, Subscription>,
    method: &str,
    params: &Value,
    notes: &mut Vec<Message>,
) -> Result<Value, RpcError> {
    let param = |i: usize| params.as_array().and_then(|a| a.get(i));
    let max = node.options.rpc.max_ws_subscriptions;
    if method.ends_with("Subscribe") && subs.len() >= max {
        return Err(RpcError::new(INVALID_REQUEST, format!("Too many subscriptions on this connection (max {max})")));
    }
    match method {
        "signatureSubscribe" => {
            let s = param(0).and_then(Value::as_str).ok_or_else(|| RpcError::new(INVALID_PARAMS, "Invalid params: expected a signature"))?;
            let signature = Signature::from_str(s).map_err(|_| RpcError::new(INVALID_PARAMS, format!("Invalid param: {s} is not a valid signature")))?;
            let id = NEXT_SUBSCRIPTION.fetch_add(1, Ordering::Relaxed);
            // Already processed: notify right away (after the subscription id), and
            // the subscription ends, as on Solana.
            match node.chain().status(&signature) {
                Some(status) => {
                    let err = status.err.as_ref().map(error_json).unwrap_or(Value::Null);
                    notes.push(signature_notification(id, status.slot, err));
                }
                None => {
                    subs.insert(id, Subscription::Signature(signature));
                }
            }
            Ok(json!(id))
        }
        "slotSubscribe" => {
            let id = NEXT_SUBSCRIPTION.fetch_add(1, Ordering::Relaxed);
            subs.insert(id, Subscription::Slot);
            Ok(json!(id))
        }
        "logsSubscribe" => {
            let filter = match param(0) {
                Some(Value::String(s)) if s == "all" || s == "allWithVotes" => LogsFilter::All,
                Some(Value::Object(o)) => {
                    let key = o
                        .get("mentions")
                        .and_then(Value::as_array)
                        .filter(|a| a.len() == 1)
                        .and_then(|a| a[0].as_str())
                        .ok_or_else(|| RpcError::new(INVALID_PARAMS, "Invalid params: mentions takes exactly one pubkey"))?;
                    LogsFilter::Mentions(Pubkey::from_str(key).map_err(|_| RpcError::new(INVALID_PARAMS, format!("Invalid pubkey: {key}")))?)
                }
                _ => return Err(RpcError::new(INVALID_PARAMS, "Invalid params: expected \"all\" or {\"mentions\": [pubkey]}")),
            };
            let id = NEXT_SUBSCRIPTION.fetch_add(1, Ordering::Relaxed);
            subs.insert(id, Subscription::Logs(filter));
            Ok(json!(id))
        }
        "signatureUnsubscribe" | "slotUnsubscribe" | "logsUnsubscribe" => {
            let id = param(0).and_then(Value::as_u64).ok_or_else(|| RpcError::new(INVALID_PARAMS, "Invalid params: expected a subscription id"))?;
            // A fired signature subscription is already gone; unsubscribing it is fine.
            subs.remove(&id);
            Ok(json!(true))
        }
        "" => Err(RpcError::new(INVALID_REQUEST, "Invalid request")),
        other => Err(RpcError::new(METHOD_NOT_FOUND, format!("Method not found: {other}"))),
    }
}

fn block_notifications(event: &BlockEvent, subs: &mut HashMap<u64, Subscription>, out: &mut Vec<Message>) {
    let mut fired = Vec::new();
    for (&id, sub) in subs.iter() {
        match sub {
            Subscription::Signature(signature) => {
                if let Some(t) = event.landed.iter().find(|t| &t.outcome.signature == signature) {
                    let err = t.outcome.status.as_ref().err().map(error_json).unwrap_or(Value::Null);
                    out.push(signature_notification(id, event.slot, err));
                    fired.push(id);
                } else if let Some((_, e)) = event.rejected.iter().find(|(s, _)| s == signature) {
                    out.push(signature_notification(id, event.slot, error_json(e)));
                    fired.push(id);
                }
            }
            Subscription::Slot => {
                out.push(notification("slotNotification", id, json!({"parent": event.parent, "root": event.slot, "slot": event.slot})));
            }
            Subscription::Logs(filter) => {
                for t in &event.landed {
                    let matches = match filter {
                        LogsFilter::All => true,
                        LogsFilter::Mentions(key) => t.tx.message.account_keys.contains(key),
                    };
                    if matches {
                        let err = t.outcome.status.as_ref().err().map(error_json).unwrap_or(Value::Null);
                        out.push(notification(
                            "logsNotification",
                            id,
                            json!({"context": {"slot": event.slot}, "value": {"signature": t.outcome.signature.to_string(), "err": err, "logs": t.outcome.logs}}),
                        ));
                    }
                }
            }
        }
    }
    for id in fired {
        subs.remove(&id);
    }
}

fn recheck_signatures(node: &Node, subs: &mut HashMap<u64, Subscription>, out: &mut Vec<Message>) {
    let chain = node.chain();
    let mut fired = Vec::new();
    for (&id, sub) in subs.iter() {
        if let Subscription::Signature(signature) = sub {
            if let Some(status) = chain.status(signature) {
                let err = status.err.as_ref().map(error_json).unwrap_or(Value::Null);
                out.push(signature_notification(id, status.slot, err));
                fired.push(id);
            }
        }
    }
    for id in fired {
        subs.remove(&id);
    }
}

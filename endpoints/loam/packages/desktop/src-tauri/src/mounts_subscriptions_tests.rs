use super::*;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

fn modern_meta() -> Value {
    json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { "name": "loam", "version": "1" },
        "dev.loam/scope": { "workspace": "personal" }
    })
}

#[tokio::test]
async fn http_subscriptions_listen_settles_on_ack_runs_concurrent_calls_blocks_spoofed_dev_loam_and_cancels()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (push_tx, push_rx) = mpsc::unbounded_channel::<String>();
    let push_rx = Arc::new(tokio::sync::Mutex::new(push_rx));
    let stream_dropped = Arc::new(AtomicBool::new(false));
    let stream_dropped_srv = stream_dropped.clone();

    let server = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let push_rx = push_rx.clone();
            let dropped = stream_dropped_srv.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut socket);
                let mut headers = String::new();
                let mut content_length = 0usize;
                let mut mcp_method = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    if let Some(val) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        content_length = val.trim().parse().unwrap_or(0);
                    }
                    if let Some(val) = line.to_ascii_lowercase().strip_prefix("mcp-method:") {
                        mcp_method = val.trim().to_owned();
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    headers.push_str(&line);
                }
                let mut body = vec![0u8; content_length];
                if reader.read_exact(&mut body).await.is_err() {
                    return;
                }
                let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let writer = reader.into_inner();
                if mcp_method == "subscriptions/listen" {
                    let id = msg["id"].clone();
                    let ack = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/subscriptions/acknowledged",
                        "params": {
                            "notifications": { "resourceSubscriptions": ["doc://a/1"] },
                            "_meta": { "io.modelcontextprotocol/subscriptionId": id }
                        }
                    });
                    let first = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
                    let _ = writer.write_all(first.as_bytes()).await;
                    // An event with no message comes before the acknowledgment (#5929).
                    let chunk = format!("id: 1\ndata: \n\ndata: {ack}\n\n");
                    let framed = format!("{:x}\r\n{chunk}\r\n", chunk.len());
                    let _ = writer.write_all(framed.as_bytes()).await;
                    let _ = writer.flush().await;

                    let mut rx = push_rx.lock().await;
                    loop {
                        tokio::select! {
                            maybe = rx.recv() => {
                                let Some(event) = maybe else { break };
                                let framed = format!("{:x}\r\n{event}\r\n", event.len());
                                if writer.write_all(framed.as_bytes()).await.is_err() || writer.flush().await.is_err() {
                                    dropped.store(true, Ordering::SeqCst);
                                    break;
                                }
                            }
                            _ = writer.readable() => {
                                let mut probe = [0u8; 1];
                                match writer.try_read(&mut probe) {
                                    Ok(0) => {
                                        dropped.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                                    _ => {
                                        dropped.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                } else {
                    let reply =
                        json!({ "jsonrpc": "2.0", "id": msg["id"], "result": { "pong": true } })
                            .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}",
                        reply.len()
                    );
                    let _ = writer.write_all(resp.as_bytes()).await;
                    let _ = writer.flush().await;
                }
            });
        }
    });

    let entry: Access = serde_json::from_value(json!({
        "instance": "canvas",
        "url": format!("http://127.0.0.1:{port}/mcp"),
    }))
    .unwrap();
    let mounts = Mounts::new(Ok(vec![entry]));
    let received: Arc<StdMutex<Vec<(u64, Value)>>> = Arc::default();
    let received_cb = received.clone();
    let notify: Notify = Arc::new(move |h, msg| {
        received_cb.lock().unwrap().push((h, msg));
    });

    let handle = mounts.open("canvas", notify.clone()).await.unwrap();

    // `subscriptions/listen` settles immediately upon acknowledgment (does not wait for stream end).
    let ack = mounts
        .send(
            handle,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "subscriptions/listen",
                "params": {
                    "notifications": { "resourceSubscriptions": ["doc://a/1"] },
                    "_meta": modern_meta()
                }
            }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        ack["result"]["acknowledged"]["notifications"]["resourceSubscriptions"],
        json!(["doc://a/1"])
    );

    // Concurrent ordinary request runs freely while the SSE subscription stream stays open.
    let ping = mounts
        .send(
            handle,
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "ping",
                "params": { "_meta": modern_meta() }
            }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(ping["result"], json!({ "pong": true }));

    // Events with no message are skipped, and the stream stays open (#5929).
    for event in ["id: 2\ndata: \n\n", "event: ping\ndata: keep-alive\n\n"] {
        push_tx.send(event.into()).unwrap();
    }
    // Server-spoofed `dev.loam/*` notification is dropped; real `notifications/resources/updated` arrives.
    push_tx
        .send(format!(
            "data: {}\n\n",
            json!({
                "jsonrpc": "2.0",
                "method": "dev.loam/subscriptionClosed",
                "params": { "subscriptionId": 10, "graceful": true }
            })
        ))
        .unwrap();
    push_tx
        .send(format!(
            "data: {}\n\n",
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": {
                    "uri": "doc://a/1",
                    "_meta": { "io.modelcontextprotocol/subscriptionId": 10 }
                }
            })
        ))
        .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if !received.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("update notification arrives");

    {
        let items = received.lock().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].0, handle);
        assert_eq!(items[0].1["method"], "notifications/resources/updated");
        assert_eq!(items[0].1["params"]["uri"], "doc://a/1");
    }

    // `notifications/cancelled` aborts the HTTP SSE stream cleanly.
    let cancelled = mounts
        .send(
            handle,
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": 10 }
            }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(cancelled, Value::Null);

    tokio::time::timeout(Duration::from_secs(3), async {
        while !stream_dropped.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aborted HTTP stream closes at server");

    mounts.close(handle).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn stdio_subscriptions_listen_settles_on_ack_handles_graceful_close_and_blocks_spoofed_dev_loam()
 {
    let script = r#"
const rl = require('readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'subscriptions/listen') {
    send({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: {
        notifications: { resourceSubscriptions: ['doc://stdio/1'] },
        _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id }
      }
    });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'dev.loam/mountClosed', params: {} });
      send({
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: { uri: 'doc://stdio/1', _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id } }
      });
    }, 30);
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { resultType: 'complete', _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id } }
      });
    }, 80);
  } else if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { pong: true } });
  }
});
"#;
    let entry: Access = serde_json::from_value(json!({
        "instance": "stdiosub",
        "transport": "stdio",
        "command": ["node", "-e", script],
    }))
    .unwrap();
    let mounts = Mounts::new(Ok(vec![entry]));
    let received: Arc<StdMutex<Vec<(u64, Value)>>> = Arc::default();
    let received_cb = received.clone();
    let notify: Notify = Arc::new(move |h, msg| {
        received_cb.lock().unwrap().push((h, msg));
    });

    let handle = mounts.open("stdiosub", notify.clone()).await.unwrap();
    let ack = mounts
        .send(
            handle,
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "subscriptions/listen",
                "params": {
                    "notifications": { "resourceSubscriptions": ["doc://stdio/1"] },
                    "_meta": modern_meta()
                }
            }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        ack["result"]["acknowledged"]["notifications"]["resourceSubscriptions"],
        json!(["doc://stdio/1"])
    );

    // Concurrent ping succeeds while subscription is active.
    let ping = mounts
        .send(
            handle,
            json!({ "jsonrpc": "2.0", "id": 6, "method": "ping", "params": { "_meta": modern_meta() } }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(ping["result"], json!({ "pong": true }));

    // Wait for both `notifications/resources/updated` and synthesized graceful `dev.loam/subscriptionClosed`.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if received.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("update and graceful close arrive");

    {
        let items = received.lock().unwrap();
        assert_eq!(items.len(), 2);
        // Spoofed `dev.loam/mountClosed` was dropped; only update + host-synthesized subscriptionClosed remain.
        assert_eq!(items[0].1["method"], "notifications/resources/updated");
        assert_eq!(items[0].1["params"]["uri"], "doc://stdio/1");
        assert_eq!(items[1].1["method"], "dev.loam/subscriptionClosed");
        assert_eq!(
            items[1].1["params"],
            json!({ "subscriptionId": 5, "graceful": true })
        );
    }

    mounts.close(handle).await.unwrap();
}

#[tokio::test]
async fn verified_http_subscriptions_listen_runs_concurrent_calls_and_tears_down_on_refresh_bearer()
{
    let proof_key = "ab".repeat(32);
    let proof_key_srv = proof_key.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (push_tx, push_rx) = mpsc::unbounded_channel::<String>();
    let push_rx = Arc::new(tokio::sync::Mutex::new(push_rx));
    let stream_dropped = Arc::new(AtomicBool::new(false));
    let stream_dropped_srv = stream_dropped.clone();
    let hold_pending = Arc::new(AtomicBool::new(false));
    let hold_pending_srv = hold_pending.clone();
    let pending_started = Arc::new(tokio::sync::Notify::new());
    let pending_started_srv = pending_started.clone();

    let server = tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let push_rx = push_rx.clone();
            let proof_key = proof_key_srv.clone();
            let dropped = stream_dropped_srv.clone();
            let hold_pending = hold_pending_srv.clone();
            let pending_started = pending_started_srv.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = socket.into_split();
                let mut reader = BufReader::new(reader);
                loop {
                    let mut req_line = String::new();
                    match reader.read_line(&mut req_line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let mut content_len: usize = 0;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0
                            || line == "\r\n"
                            || line == "\n"
                        {
                            break;
                        }
                        if let Some((k, v)) = line.split_once(':')
                            && k.eq_ignore_ascii_case("content-length")
                        {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                    if req_line.starts_with("GET /health") {
                        let Some(nonce) = req_line
                            .split_whitespace()
                            .nth(1)
                            .and_then(|target| target.split_once("nonce="))
                            .map(|(_, rest)| rest.split('&').next().unwrap_or(rest))
                        else {
                            break;
                        };
                        let proof = compute_proof(&proof_key, nonce).unwrap();
                        let body = r#"{"ok":true}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Loam-Proof: {proof}\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = writer.write_all(resp.as_bytes()).await;
                        let _ = writer.flush().await;
                        continue;
                    }
                    let mut body = vec![0u8; content_len];
                    if content_len > 0
                        && tokio::io::AsyncReadExt::read_exact(&mut reader, &mut body)
                            .await
                            .is_err()
                    {
                        break;
                    }
                    let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    if msg.get("method").and_then(Value::as_str) == Some("subscriptions/listen") {
                        if hold_pending.load(Ordering::SeqCst) {
                            // Hold pre-ack without responding so `refresh_bearer` cancels it in flight.
                            pending_started.notify_waiters();
                            tokio::time::sleep(Duration::from_secs(30)).await;
                            break;
                        }
                        let id = msg["id"].clone();
                        let ack = json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/subscriptions/acknowledged",
                            "params": {
                                "notifications": { "resourceSubscriptions": ["doc://verified/1"] },
                                "_meta": { "io.modelcontextprotocol/subscriptionId": id }
                            }
                        });
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
                        let _ = writer.write_all(head.as_bytes()).await;
                        let chunk = format!("id: 1\ndata: \n\ndata: {ack}\n\n");
                        let framed = format!("{:x}\r\n{chunk}\r\n", chunk.len());
                        let _ = writer.write_all(framed.as_bytes()).await;
                        let _ = writer.flush().await;
                        let mut rx = push_rx.lock().await;
                        let mut probe = [0u8; 1];
                        loop {
                            tokio::select! {
                                maybe = rx.recv() => {
                                    let Some(payload) = maybe else { break };
                                    let frame = format!("data: {payload}\n\n");
                                    let framed = format!("{:x}\r\n{frame}\r\n", frame.len());
                                    if writer.write_all(framed.as_bytes()).await.is_err() {
                                        break;
                                    }
                                    let _ = writer.flush().await;
                                }
                                read_res = tokio::io::AsyncReadExt::read(&mut reader, &mut probe) => {
                                    if matches!(read_res, Ok(0) | Err(_)) {
                                        dropped.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                }
                            }
                        }
                        break;
                    } else {
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": msg["id"],
                            "result": { "verifiedPong": true }
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}",
                            reply.len()
                        );
                        let _ = writer.write_all(resp.as_bytes()).await;
                        let _ = writer.flush().await;
                    }
                }
            });
        }
    });

    let entry: Access = serde_json::from_value(json!({
        "instance": "verifiedsub",
        "url": format!("http://127.0.0.1:{port}/mcp"),
        "bearer": "sk-initial-token-0123456789",
        "proof_key": proof_key,
    }))
    .unwrap();
    let mounts = Arc::new(Mounts::new(Ok(vec![entry])));
    let received: Arc<StdMutex<Vec<(u64, Value)>>> = Arc::default();
    let received_cb = received.clone();
    let notify: Notify = Arc::new(move |h, msg| {
        received_cb.lock().unwrap().push((h, msg));
    });

    let handle = mounts.open("verifiedsub", notify.clone()).await.unwrap();
    let ack = mounts
        .send(
            handle,
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "subscriptions/listen",
                "params": {
                    "notifications": { "resourceSubscriptions": ["doc://verified/1"] },
                    "_meta": modern_meta()
                }
            }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        ack["result"]["acknowledged"]["notifications"]["resourceSubscriptions"],
        json!(["doc://verified/1"])
    );

    // Concurrent verified call succeeds without being blocked by the open SSE stream.
    let ping = mounts
        .send(
            handle,
            json!({ "jsonrpc": "2.0", "id": 22, "method": "ping", "params": { "_meta": modern_meta() } }),
            notify.clone(),
        )
        .await
        .unwrap();
    assert_eq!(ping["result"], json!({ "verifiedPong": true }));

    // Server pushes an update, after two events with no message (#5929), over the dedicated verified stream.
    for data in ["", "keep-alive"] {
        push_tx.send(data.into()).unwrap();
    }
    push_tx
        .send(
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": {
                    "uri": "doc://verified/1",
                    "_meta": { "io.modelcontextprotocol/subscriptionId": 21 }
                }
            })
            .to_string(),
        )
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !received.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("verified update arrives");
    assert_eq!(
        received.lock().unwrap()[0].1["method"],
        "notifications/resources/updated"
    );

    // Start a second pending listen that hangs pre-ack, then rotate bearer via refresh_bearer.
    // BOTH the active stream AND the pending in-flight listen MUST be cancelled immediately.
    hold_pending.store(true, Ordering::SeqCst);
    let mounts_pending = mounts.clone();
    let notify_pending = notify.clone();
    let pending_task = tokio::spawn(async move {
        mounts_pending
            .send(
                handle,
                json!({
                    "jsonrpc": "2.0",
                    "id": 23,
                    "method": "subscriptions/listen",
                    "params": {
                        "notifications": { "resourceSubscriptions": ["doc://verified/1"] },
                        "_meta": modern_meta()
                    }
                }),
                notify_pending,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), pending_started.notified())
        .await
        .expect("pending listen reached server");

    mounts.refresh_bearer("verifiedsub", Some("sk-rotated-token-0123456789".into()));

    let pending_result = tokio::time::timeout(Duration::from_secs(2), pending_task)
        .await
        .expect("pending listen cancelled on refresh_bearer")
        .unwrap();
    assert_eq!(pending_result, Err(UNREACHABLE));

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if stream_dropped.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("active verified TCP stream closed on refresh_bearer");

    let closed_notice = received.lock().unwrap().iter().any(|(_, m)| {
        m["method"] == "dev.loam/subscriptionClosed" && m["params"]["subscriptionId"] == 21
    });
    assert!(
        closed_notice,
        "refresh_bearer emits subscriptionClosed for active stream"
    );

    mounts.close(handle).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn http_subscriptions_enforce_cap_release_same_chunk_close_and_survive_ack_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (push_tx, push_rx) = mpsc::unbounded_channel::<String>();
    let push_rx = Arc::new(tokio::sync::Mutex::new(push_rx));

    let server = tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let push_rx = push_rx.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = socket.into_split();
                let mut reader = BufReader::new(reader);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut content_len: usize = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0
                        || line == "\r\n"
                        || line == "\n"
                    {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0
                    && tokio::io::AsyncReadExt::read_exact(&mut reader, &mut body)
                        .await
                        .is_err()
                {
                    return;
                }
                let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let id = msg["id"].clone();
                let uris = msg.pointer("/params/notifications/resourceSubscriptions");
                if uris == Some(&json!(["doc://instant-close/1"])) {
                    // Send ack, an early update, AND terminal SubscriptionsListenResult in the exact same TCP chunk.
                    let ack = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/subscriptions/acknowledged",
                        "params": {
                            "notifications": { "resourceSubscriptions": ["doc://instant-close/1"] },
                            "_meta": { "io.modelcontextprotocol/subscriptionId": id }
                        }
                    });
                    let early_update = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/resources/updated",
                        "params": {
                            "uri": "doc://instant-close/1",
                            "_meta": { "io.modelcontextprotocol/subscriptionId": id }
                        }
                    });
                    let done = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "resultType": "complete", "_meta": { "io.modelcontextprotocol/subscriptionId": id } }
                    });
                    let payload =
                        format!("data: {ack}\n\ndata: {early_update}\n\ndata: {done}\n\n");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = writer.write_all(resp.as_bytes()).await;
                    let _ = writer.flush().await;
                    return;
                }
                let ack = json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/subscriptions/acknowledged",
                    "params": {
                        "notifications": { "resourceSubscriptions": ["doc://cap/1"] },
                        "_meta": { "io.modelcontextprotocol/subscriptionId": id }
                    }
                });
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
                let _ = writer.write_all(head.as_bytes()).await;
                let chunk = format!("data: {ack}\n\n");
                let framed = format!("{:x}\r\n{chunk}\r\n", chunk.len());
                let _ = writer.write_all(framed.as_bytes()).await;
                let _ = writer.flush().await;
                if id == json!(100) {
                    let mut rx = push_rx.lock().await;
                    while let Some(payload) = rx.recv().await {
                        let frame = format!("data: {payload}\n\n");
                        let framed = format!("{:x}\r\n{frame}\r\n", frame.len());
                        if writer.write_all(framed.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = writer.flush().await;
                    }
                } else {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
            });
        }
    });

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .unwrap();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let no_bearer = StdRwLock::new(None);
    let subs: subscriptions::ActiveHttpSubscriptions = Arc::default();
    let received: Arc<StdMutex<Vec<(u64, Value)>>> = Arc::default();
    let received_cb = received.clone();
    let notify: Notify = Arc::new(move |h, msg| {
        received_cb.lock().unwrap().push((h, msg));
    });

    // 1. Same-chunk ack + update + SubscriptionsListenResult delivers update, emits graceful:true, and frees slot.
    let instant_msg = json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "subscriptions/listen",
        "params": {
            "notifications": { "resourceSubscriptions": ["doc://instant-close/1"] },
            "_meta": modern_meta()
        }
    });
    let encoded = serde_json::to_vec(&instant_msg).unwrap();
    subscriptions::listen_http_plain(
        1,
        &client,
        &url,
        &no_bearer,
        &subs,
        &instant_msg,
        encoded,
        Duration::from_secs(2),
        notify.clone(),
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if received.lock().unwrap().iter().any(|(_, m)| {
                m["method"] == "dev.loam/subscriptionClosed"
                    && m["params"]["subscriptionId"] == 99
                    && m["params"]["graceful"] == true
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("instant close emits graceful:true subscriptionClosed");
    assert!(
        received.lock().unwrap().iter().any(|(_, m)| {
            m["method"] == "notifications/resources/updated"
                && m["params"]["uri"] == "doc://instant-close/1"
        }),
        "same-chunk update trailing ack must be delivered"
    );

    // 2. Controllable short ack_timeout (80ms): stream #100 survives well past 150ms and delivers updates.
    let long_msg = json!({
        "jsonrpc": "2.0",
        "id": 100,
        "method": "subscriptions/listen",
        "params": {
            "notifications": { "resourceSubscriptions": ["doc://cap/1"] },
            "_meta": modern_meta()
        }
    });
    let encoded_long = serde_json::to_vec(&long_msg).unwrap();
    subscriptions::listen_http_plain(
        1,
        &client,
        &url,
        &no_bearer,
        &subs,
        &long_msg,
        encoded_long,
        Duration::from_millis(80),
        notify.clone(),
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(140)).await;
    push_tx
        .send(
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": {
                    "uri": "doc://cap/1",
                    "_meta": { "io.modelcontextprotocol/subscriptionId": 100 }
                }
            })
            .to_string(),
        )
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if received.lock().unwrap().iter().any(|(_, m)| {
                m["method"] == "notifications/resources/updated"
                    && m["params"]["uri"] == "doc://cap/1"
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("stream survived past ack_timeout and delivered doc://cap/1 update");

    // 3. Fill remaining 7 slots to reach SUBSCRIPTIONS_PER_HANDLE (8); the 9th MUST return MOUNT_LIMIT.
    for i in 101..108 {
        let m = json!({
            "jsonrpc": "2.0",
            "id": i,
            "method": "subscriptions/listen",
            "params": {
                "notifications": { "resourceSubscriptions": ["doc://cap/1"] },
                "_meta": modern_meta()
            }
        });
        let enc = serde_json::to_vec(&m).unwrap();
        subscriptions::listen_http_plain(
            1,
            &client,
            &url,
            &no_bearer,
            &subs,
            &m,
            enc,
            Duration::from_secs(2),
            notify.clone(),
        )
        .await
        .unwrap();
    }
    let overflow = json!({
        "jsonrpc": "2.0",
        "id": 108,
        "method": "subscriptions/listen",
        "params": {
            "notifications": { "resourceSubscriptions": ["doc://cap/1"] },
            "_meta": modern_meta()
        }
    });
    let enc_over = serde_json::to_vec(&overflow).unwrap();
    let res = subscriptions::listen_http_plain(
        1,
        &client,
        &url,
        &no_bearer,
        &subs,
        &overflow,
        enc_over,
        Duration::from_secs(2),
        notify.clone(),
    )
    .await;
    assert_eq!(res, Err(LIMIT));

    // Cancelling one slot frees capacity for id 108 immediately.
    subscriptions::cancel_http_subscription(&subs, "107");
    let enc_retry = serde_json::to_vec(&overflow).unwrap();
    subscriptions::listen_http_plain(
        1,
        &client,
        &url,
        &no_bearer,
        &subs,
        &overflow,
        enc_retry,
        Duration::from_secs(2),
        notify.clone(),
    )
    .await
    .unwrap();

    subscriptions::cancel_all_http_subscriptions(&subs, None, true, false);
    server.abort();
}

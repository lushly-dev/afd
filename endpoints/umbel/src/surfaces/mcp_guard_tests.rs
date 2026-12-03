//! Single-mode cutover lock and direct `Host::mcp_server()` guard regression tests.

use std::sync::Arc;

struct FastMutationOkHandler;
#[async_trait::async_trait]
impl afd::CommandHandler for FastMutationOkHandler {
    async fn execute(
        &self,
        _input: serde_json::Value,
        _context: afd::CommandContext,
    ) -> afd::CommandResult<serde_json::Value> {
        afd::success(serde_json::json!({ "ok": true }))
    }
}

struct BlockingJournalTestSink {
    started: Arc<tokio::sync::Notify>,
    release: Arc<std::sync::atomic::AtomicBool>,
    finished: Arc<std::sync::atomic::AtomicBool>,
}

#[async_trait::async_trait]
impl afd::JournalSink for BlockingJournalTestSink {
    async fn append(
        &self,
        record: afd::JournalRecord,
    ) -> Result<afd::JournalEntry, afd::JournalError> {
        let started = Arc::clone(&self.started);
        let release = Arc::clone(&self.release);
        let finished = Arc::clone(&self.finished);
        crate::store::store_blocking(move || {
            started.notify_one();
            while !release.load(std::sync::atomic::Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            finished.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(record.into_entry(1))
        })
        .await
        .map_err(|e| afd::JournalError::other(format!("join: {e}")))?
    }

    async fn read(
        &self,
        _range: afd::JournalRange,
    ) -> Result<Vec<afd::JournalEntry>, afd::JournalError> {
        Ok(Vec::new())
    }
}

struct ReleaseFlagOnDrop(Arc<std::sync::atomic::AtomicBool>);
impl Drop for ReleaseFlagOnDrop {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Astra B2: aborting a `single`-mode guarded serving future while a blocking journal append
/// worker is still running MUST keep `SingleServeGuard` held (refusing `store-move --state`'s
/// exclusive cutover lock) until the blocking worker actually exits.
#[tokio::test]
async fn aborted_single_mode_stdio_retains_cutover_lock_until_blocking_journal_worker_exits() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-abort-lock")).unwrap();
    let state_dir = ws.layout().state_dir();
    let journal_started = Arc::new(tokio::sync::Notify::new());
    let journal_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let journal_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let _release_guard = ReleaseFlagOnDrop(Arc::clone(&journal_release));
    let cmd = afd::CommandDefinition::new(
        "demo-abort-lock",
        "mutates quickly so journal append blocks",
        vec![],
        FastMutationOkHandler,
    )
    .with_expose(
        afd::ExposeOptions::new()
            .with_palette(false)
            .with_mcp(true)
            .with_agent(true)
            .with_cli(true),
    )
    .as_mutation()
    .with_task(afd::TaskSupport::Optional);
    let host = Arc::new(
        crate::HostBuilder::from_workspace(ws)
            .register_with_schema(
                cmd,
                serde_json::json!({
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }),
            )
            .seal()
            .unwrap(),
    );
    host.registry()
        .set_journal(afd::JournalRecorder::new(Arc::new(
            BlockingJournalTestSink {
                started: Arc::clone(&journal_started),
                release: Arc::clone(&journal_release),
                finished: Arc::clone(&journal_finished),
            },
        )));

    let (client_io, server_io) = tokio::io::duplex(16_384);
    let h = Arc::clone(&host);
    let serve_task =
        tokio::spawn(async move { h.serve_transport(server_io, std::future::pending()).await });

    let (r_half, mut w_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(r_half);
    for req in [
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {
                    "extensions": { "io.modelcontextprotocol/tasks": {} }
                },
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        }),
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": { "command": "demo-abort-lock", "input": {} },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {
                        "extensions": { "io.modelcontextprotocol/tasks": {} }
                    }
                }
            }
        }),
    ] {
        let mut line = serde_json::to_string(&req).unwrap();
        line.push('\n');
        w_half.write_all(line.as_bytes()).await.unwrap();
        w_half.flush().await.unwrap();
        if req.get("id").is_some() {
            let mut resp = String::new();
            tokio::time::timeout(
                std::time::Duration::from_secs(2),
                reader.read_line(&mut resp),
            )
            .await
            .expect("response must arrive promptly")
            .unwrap();
        }
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        journal_started.notified(),
    )
    .await
    .expect("journal append blocking worker must start");

    // Abort the serving future abruptly (simulating `tokio::select!` drop / task abort).
    serve_task.abort();
    let _ = serve_task.await;
    drop(w_half);
    drop(reader);

    // While the blocking journal worker is STILL running, `store-move --state`'s exclusive
    // cutover lock MUST FAIL because the worker retains `Arc<SingleServeGuard>` via
    // `current_lifecycle_guard()`.
    assert!(
        umbel_store_embedded::state::try_lock_no_single_serve(&state_dir).is_err(),
        "exclusive cutover lock MUST stay blocked after serving future abort while worker runs"
    );

    // Release the worker and wait until it completes; the exclusive cutover lock must then
    // succeed cleanly.
    journal_release.store(true, std::sync::atomic::Ordering::SeqCst);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        if let Ok(_cutover_lock) = umbel_store_embedded::state::try_lock_no_single_serve(&state_dir)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "exclusive cutover lock did not clear after blocking journal worker exited"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(journal_finished.load(std::sync::atomic::Ordering::SeqCst));
}

/// Astra B1 (single mode): direct serving via `Host::mcp_server()` MUST respect the single-mode
/// cutover lock (`try_lock_no_single_serve`) on `serve_stdio`, `try_streamable_http_service`, and
/// custom `rmcp::ServiceExt::serve`.
#[tokio::test]
async fn single_mode_direct_mcp_server_respects_cutover_lock() {
    use rmcp::ServiceExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("single-direct-lock")).unwrap();
    let host = crate::HostBuilder::from_workspace(ws).seal().unwrap();
    let state_dir = host.workspace().layout().state_dir();

    // Hold the exclusive cutover lock (as `store-move --state` does).
    let _cutover = umbel_store_embedded::state::try_lock_no_single_serve(&state_dir)
        .expect("acquire exclusive cutover lock");

    assert!(
        host.mcp_server().serve_stdio().await.is_err(),
        "Host::mcp_server().serve_stdio() must refuse while cutover lock is held"
    );
    assert!(
        host.mcp_server()
            .try_streamable_http_service(afd::server::HttpOptions::default())
            .is_err(),
        "Host::mcp_server().try_streamable_http_service() must refuse while cutover lock is held"
    );

    let (client_io, server_io) = tokio::io::duplex(8_192);
    let mcp = host.mcp_server();
    let server_task = tokio::spawn(async move { mcp.serve(server_io).await });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    let init = format!(
        "{}\n",
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        })
    );
    w_half.write_all(init.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();
    let mut reader = tokio::io::BufReader::new(r_half);
    let mut resp = String::new();
    reader.read_line(&mut resp).await.unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap();
    assert!(
        parsed.get("error").is_some(),
        "custom transport initialize via Host::mcp_server() must refuse while cutover lock is held: {parsed}"
    );
    drop(w_half);
    drop(reader);
    let _ = server_task.await;

    // Astra B2 + B6: once the cutover lock is released, an initialized *idle* direct custom
    // transport on `Host::mcp_server()` MUST hold the single-mode cutover lock while open, AND
    // calling `RunningService::close(&mut self)` (WITHOUT dropping the service handle OR an extra
    // handler clone!) MUST release the cutover lock promptly!
    drop(_cutover);
    let (client_io, server_io) = tokio::io::duplex(8_192);
    // Also prove Astra B1: chaining a permissive `with_serve_guard` cannot overwrite Umbel's guard.
    let mcp_idle = host.mcp_server().with_serve_guard(|| Ok(Box::new(())));
    let _extra_clone = mcp_idle.clone();
    let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_svc_tx, release_svc_rx) = tokio::sync::oneshot::channel::<()>();
    let idle_task = tokio::spawn(async move {
        let mut svc = mcp_idle.serve(server_io).await.unwrap();
        let _ = closed_rx.await;
        let _ = svc.close().await;
        let _ = release_svc_tx.send(());
        // Intentionally retain `svc` alive across the cutover-lock assertion below!
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        drop(svc);
    });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    w_half.write_all(init.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();
    let mut reader = tokio::io::BufReader::new(r_half);
    let mut idle_resp = String::new();
    reader.read_line(&mut idle_resp).await.unwrap();
    let idle_parsed: serde_json::Value = serde_json::from_str(&idle_resp).unwrap();
    assert!(
        idle_parsed.get("error").is_none() && idle_parsed.get("result").is_some(),
        "direct custom transport initialize must succeed when no cutover lock is held: {idle_parsed}"
    );
    assert!(
        umbel_store_embedded::state::try_lock_no_single_serve(&state_dir).is_err(),
        "idle initialized direct custom transport MUST keep single-mode cutover lock held"
    );
    let _ = closed_tx.send(());
    tokio::time::timeout(std::time::Duration::from_secs(2), release_svc_rx)
        .await
        .expect("svc.close() must complete promptly")
        .unwrap();
    drop(w_half);
    drop(reader);
    // Even while `svc` AND `_extra_clone` are STILL alive in scope, the cutover lock MUST release!
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        if umbel_store_embedded::state::try_lock_no_single_serve(&state_dir).is_ok() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "cutover lock must release after RunningService::close() even while svc and clones remain alive"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    idle_task.abort();
    let _ = idle_task.await;
}

/// Astra B3: on a direct `Host::mcp_server()` with an independent `with_request_guard` installed,
/// cancelling the request future while a `store_blocking` journal worker is still running MUST
/// keep the single-mode cutover lock held (propagating BOTH guards into `current_lifecycle_guard`)
/// until the blocking worker actually exits.
#[tokio::test]
async fn direct_mcp_server_with_request_guard_retains_cutover_lock_until_blocking_worker_exits() {
    use rmcp::ServiceExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("direct-req-guard")).unwrap();
    let state_dir = ws.layout().state_dir();
    let journal_started = Arc::new(tokio::sync::Notify::new());
    let journal_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let journal_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let _release_guard = ReleaseFlagOnDrop(Arc::clone(&journal_release));
    let cmd = afd::CommandDefinition::new(
        "demo-direct-req-guard",
        "mutates inline so journal append blocks",
        vec![],
        FastMutationOkHandler,
    )
    .with_expose(
        afd::ExposeOptions::new()
            .with_palette(false)
            .with_mcp(true)
            .with_agent(true)
            .with_cli(true),
    )
    .as_mutation();
    let host = crate::HostBuilder::from_workspace(ws)
        .register_with_schema(
            cmd,
            serde_json::json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        )
        .seal()
        .unwrap();
    host.registry()
        .set_journal(afd::JournalRecorder::new(Arc::new(
            BlockingJournalTestSink {
                started: Arc::clone(&journal_started),
                release: Arc::clone(&journal_release),
                finished: Arc::clone(&journal_finished),
            },
        )));

    // Install an independent embedder `with_request_guard` on top of `Host::mcp_server()`.
    let mcp = host
        .mcp_server()
        .with_request_guard(|| Some(Box::new(42_u64)));
    let (client_io, server_io) = tokio::io::duplex(16_384);
    let serve_task = tokio::spawn(async move {
        let svc = mcp.serve(server_io).await.unwrap();
        let _ = svc.waiting().await;
    });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(r_half);
    for req in [
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        }),
        serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": { "command": "demo-direct-req-guard", "input": {} }
            }
        }),
    ] {
        let mut line = serde_json::to_string(&req).unwrap();
        line.push('\n');
        w_half.write_all(line.as_bytes()).await.unwrap();
        w_half.flush().await.unwrap();
        if req["method"] == "initialize" {
            let mut resp = String::new();
            reader.read_line(&mut resp).await.unwrap();
        }
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        journal_started.notified(),
    )
    .await
    .expect("blocking journal worker must start");

    // Abort the direct `rmcp::ServiceExt::serve` task mid-request (dropping connection_guard &
    // request future) while the blocking worker is still running.
    serve_task.abort();
    let _ = serve_task.await;
    drop(w_half);
    drop(reader);

    assert!(
        umbel_store_embedded::state::try_lock_no_single_serve(&state_dir).is_err(),
        "cutover lock MUST stay held by blocking worker even when request_guard is installed and serve_task aborts"
    );

    journal_release.store(true, std::sync::atomic::Ordering::SeqCst);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        if let Ok(_lock) = umbel_store_embedded::state::try_lock_no_single_serve(&state_dir) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "cutover lock did not clear after blocking worker exited"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(journal_finished.load(std::sync::atomic::Ordering::SeqCst));
}

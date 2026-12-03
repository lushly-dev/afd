//! The shared database clock ([`super::SharedDbClock`]) and the task server's clock in a shared
//! deployment.

use super::*;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};

#[test]
fn shared_db_clock_requires_initial_sample() {
    let shared_fn: crate::backends::state::SharedClockFn =
        Arc::new(|| Err(umbel_store::StoreError::Unavailable { retryable: true }));
    let err = match SharedDbClock::new(shared_fn) {
        Ok(_) => panic!("initial DB clock failure must fail closed"),
        Err(err) => err,
    };
    assert_eq!(err.code(), crate::store::codes::STORE_UNAVAILABLE);
}

#[test]
fn shared_db_clock_extrapolates_post_io_caches_failure_and_clamps_monotonic() {
    let db_time = Arc::new(AtomicI64::new(1_700_000_000_000));
    let fail = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(AtomicUsize::new(0));
    let delay_ms = Arc::new(AtomicI64::new(0));
    let dt = Arc::clone(&db_time);
    let fl = Arc::clone(&fail);
    let cl = Arc::clone(&calls);
    let dm = Arc::clone(&delay_ms);
    let shared_fn: crate::backends::state::SharedClockFn = Arc::new(move || {
        cl.fetch_add(1, Ordering::SeqCst);
        let d = dm.load(Ordering::SeqCst);
        if d > 0 {
            std::thread::sleep(std::time::Duration::from_millis(
                u64::try_from(d).unwrap_or(0),
            ));
        }
        if fl.load(Ordering::SeqCst) {
            Err(umbel_store::StoreError::Io("transient".to_owned()))
        } else {
            Ok(dt.load(Ordering::SeqCst))
        }
    });
    let clock = SharedDbClock::new(shared_fn).expect("initial sample succeeds");
    let t1 = clock.now();
    assert!(
        (t1 - 1_700_000_000_000).abs() < 5_000,
        "SharedDbClock must follow DB clock ({t1})"
    );
    // If a subsequent DB reading is slightly behind the extrapolated reading, clamp monotonic.
    std::thread::sleep(std::time::Duration::from_millis(35));
    let t_refresh = clock.now();
    assert!(
        t_refresh >= t1,
        "refreshed reading ({t_refresh}) must never go backwards below {t1}"
    );
    // Simulate a slow failing refresh (40 ms I/O): extrapolated time must include the post-I/O
    // wait AND cache the failure so an immediate second call does not re-hit the DB.
    fail.store(true, Ordering::SeqCst);
    delay_ms.store(40, Ordering::SeqCst);
    std::thread::sleep(std::time::Duration::from_millis(30));
    let calls_before = calls.load(Ordering::SeqCst);
    let t_fail = clock.now();
    assert!(
        t_fail >= t_refresh + 60,
        "post-I/O extrapolation must account for both sleep and 40ms failed I/O ({t_fail} vs {t_refresh})"
    );
    let calls_after_first = calls.load(Ordering::SeqCst);
    assert_eq!(calls_after_first, calls_before + 1);
    let t_cached = clock.now();
    assert!(t_cached >= t_fail);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        calls_after_first,
        "failed refresh must be cached during backoff window"
    );
}

#[test]
fn shared_db_clock_coalesces_concurrent_refreshes() {
    struct ReleaseOnDrop(Arc<AtomicBool>);
    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let calls = Arc::new(AtomicUsize::new(0));
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let release = Arc::new(AtomicBool::new(false));
    let _release_guard = ReleaseOnDrop(Arc::clone(&release));
    let cl = Arc::clone(&calls);
    let rel = Arc::clone(&release);
    let shared_fn: crate::backends::state::SharedClockFn = Arc::new(move || {
        let n = cl.fetch_add(1, Ordering::SeqCst);
        if n == 1 {
            let _ = entered_tx.send(());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while !rel.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        Ok(1_700_000_000_000 + i64::try_from(n).unwrap_or(0) * 100)
    });
    let clock = Arc::new(SharedDbClock::new(shared_fn).expect("initial sample"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    std::thread::sleep(std::time::Duration::from_millis(35));

    let c1 = Arc::clone(&clock);
    let t1 = std::thread::spawn(move || c1.now());
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("t1 must enter refresh #2 promptly");
    // While t1 is blocked inside refresh #2, a concurrent caller MUST return promptly by
    // extrapolating without starting a duplicate DB query.
    let (done_tx, done_rx) = std::sync::mpsc::channel::<i64>();
    let c2 = Arc::clone(&clock);
    let t2 = std::thread::spawn(move || {
        let _ = done_tx.send(c2.now());
    });
    let t2_now = done_rx
        .recv_timeout(std::time::Duration::from_millis(500))
        .expect("concurrent caller must not block waiting on in-flight refresh");
    assert!(t2_now >= 1_700_000_000_000);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "concurrent caller must coalesce instead of starting a duplicate refresh"
    );
    release.store(true, Ordering::SeqCst);
    let t1_now = t1.join().expect("t1 join");
    t2.join().expect("t2 join");
    assert!(t1_now >= 1_700_000_000_000);
}

#[tokio::test]
async fn serve_with_shared_clock_keeps_production_tool_context_on_host_clock() {
    use afd::server::rmcp::ServiceExt as _;
    use std::collections::{BTreeMap, HashSet};

    struct ProbeClock(Arc<AtomicI64>);
    #[async_trait::async_trait]
    impl afd::CommandHandler for ProbeClock {
        async fn execute(
            &self,
            _input: Value,
            ctx: afd::CommandContext,
        ) -> afd::CommandResult<Value> {
            self.0.store(ctx.clock().now(), Ordering::SeqCst);
            afd::success(json!({ "ok": true }))
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let ws =
        Arc::new(crate::Workspace::init(dir.path(), Some("clock-test")).expect("init workspace"));
    let observed_clock = Arc::new(AtomicI64::new(0));
    let registry = Arc::new(afd::CommandRegistry::new());
    let mut def = afd::CommandDefinition::new(
        "probe-clock",
        "record context clock",
        Vec::new(),
        ProbeClock(Arc::clone(&observed_clock)),
    );
    def.expose.mcp = true;
    registry.register(def).expect("register probe-clock");
    let empty_gate = BTreeMap::new();
    let empty_set = HashSet::new();
    let policy = Arc::new(crate::auth::scopes::ScopePolicy::new(
        Arc::clone(&ws),
        &registry,
        &empty_gate,
        &empty_set,
        &empty_set,
        &empty_set,
    ));
    // Mock PostgreSQL clock far in the future (+10 years) while `clock` is `None` (production).
    let future_db_ms = 2_000_000_000_000i64;
    let shared_fn: crate::backends::state::SharedClockFn = Arc::new(move || Ok(future_db_ms));
    let server = serve(
        afd::server::McpServer::new(Arc::clone(&registry), "test", "0.1.0"),
        &ws,
        &policy,
        None,
        None,
        Some(shared_fn),
    )
    .expect("serve with shared_clock");

    // Call an inline tool over MCP duplex to verify `context.clock()` stays on the host clock.
    let (client_io, server_io) = tokio::io::duplex(16_384);
    let srv_handle = tokio::spawn(async move {
        if let Ok(running) = server.serve(server_io).await {
            let _ = running.waiting().await;
        }
    });
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};
    let (r_half, mut w_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(r_half);
    async fn send(w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>, msg: Value) {
        let mut s = serde_json::to_string(&msg).unwrap();
        s.push('\n');
        w.write_all(s.as_bytes()).await.unwrap();
        w.flush().await.unwrap();
    }
    send(
        &mut w_half,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        }),
    )
    .await;
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert!(line.contains("\"result\""), "initialize failed: {line}");
    send(
        &mut w_half,
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;
    send(
        &mut w_half,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "probe-clock", "arguments": {} }
        }),
    )
    .await;
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert!(
        line.contains("\"ok\":true"),
        "probe-clock tools/call failed: {line}"
    );
    drop(w_half);
    drop(reader);
    let _ = srv_handle.await;

    let tool_now = observed_clock.load(Ordering::SeqCst);
    let host_now = afd::SYSTEM_CLOCK.now();
    assert!(
        (tool_now - host_now).abs() < 60_000,
        "production tool call context.clock() ({tool_now}) MUST stay on host clock ({host_now}), NOT shared DB clock ({future_db_ms})"
    );
}

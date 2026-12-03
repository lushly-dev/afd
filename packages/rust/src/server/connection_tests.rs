use rmcp::model::CallToolResponse;

use super::*;

#[test]
fn for_new_connection_isolates_session_and_connection_id() {
    let base = McpServer::new(Arc::new(CommandRegistry::new()), "test", "0.1.0");
    base.session
        .as_ref()
        .expect("base session")
        .enter("base-ctx")
        .unwrap();
    let first = base.for_new_connection();
    let second = base.for_new_connection();
    assert_ne!(base.connection.as_ref(), first.connection.as_ref());
    assert_ne!(first.connection.as_ref(), second.connection.as_ref());
    let first_session = first.session.as_ref().expect("first session");
    let second_session = second.session.as_ref().expect("second session");
    assert_eq!(first_session.active(), None);
    first_session.enter("ctx-a").unwrap();
    assert_eq!(first_session.active().as_deref(), Some("ctx-a"));
    assert_eq!(second_session.active(), None);
    assert_eq!(
        base.session.as_ref().unwrap().active().as_deref(),
        Some("base-ctx")
    );
}

struct DropSignal(Arc<tokio::sync::Notify>);
impl Drop for DropSignal {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct GuardObservation {
    has_context_guard: bool,
    downcast_ok: bool,
    ptr_eq_ok: bool,
}

struct CountingGateHandler {
    calls: Arc<std::sync::atomic::AtomicUsize>,
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    observed: Arc<std::sync::Mutex<Option<GuardObservation>>>,
}

#[async_trait::async_trait]
impl crate::CommandHandler for CountingGateHandler {
    async fn execute(&self, _input: Value, context: CommandContext) -> crate::CommandResult<Value> {
        // Record guard observations without panicking inside the runner; assertions run in the
        // test task after a bounded wait on `started`.
        let ctx_guard = context.lifecycle_guard();
        let tl_guard = current_lifecycle_guard();
        let obs = GuardObservation {
            has_context_guard: ctx_guard.is_some(),
            downcast_ok: ctx_guard
                .as_ref()
                .is_some_and(|g| g.downcast_ref::<DropSignal>().is_some()),
            ptr_eq_ok: match (&ctx_guard, &tl_guard) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            },
        };
        *self.observed.lock().unwrap() = Some(obs);
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.started.notify_one();
        self.release.notified().await;
        crate::success(json!({ "ok": true }))
    }
}

fn task_test_registry(
    calls: Arc<std::sync::atomic::AtomicUsize>,
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    observed: Arc<std::sync::Mutex<Option<GuardObservation>>>,
) -> (Arc<CommandRegistry>, Arc<CommandDefinition>) {
    let cmd = CommandDefinition::new(
        "demo-bg",
        "background task test",
        vec![],
        CountingGateHandler {
            calls,
            started,
            release,
            observed,
        },
    )
    .as_mutation()
    .with_task(crate::TaskSupport::Required);
    let registry = CommandRegistry::new();
    registry.register(cmd).unwrap();
    let def = registry.get("demo-bg").unwrap();
    (Arc::new(registry), def)
}

fn task_owner_context() -> (CommandContext, tasks::TaskOwner) {
    let actor = Actor::new(ActorKind::Agent).with_id("test-agent");
    let binding = crate::principal_binding(Some(&actor), None).unwrap();
    (
        CommandContext::new().with_actor(actor),
        tasks::TaskOwner::from_binding(binding),
    )
}

async fn start_test_task(
    server: &McpServer,
    def: &CommandDefinition,
    raw_input: Value,
    context: CommandContext,
) -> CallToolResponse {
    let (_client_io, server_io) = tokio::io::duplex(1024);
    let dummy = rmcp::service::serve_directly::<rmcp::RoleServer, _, _, _, _>(
        server.clone(),
        server_io,
        None,
    );
    let req_context =
        rmcp::service::RequestContext::new(rmcp::model::RequestId::Number(1), dummy.peer().clone());
    let request = rmcp::model::CallToolRequestParams::new(def.name.clone());
    let channel = crate::server::confirmations::Channel {
        request: &request,
        context: &req_context,
        legacy_back_channel: false,
        principal: None,
    };
    let round = Arc::new(crate::server::confirmations::Round::new(
        Arc::clone(&server.inner.confirmations),
        &channel,
        &[],
    ));
    let res = server
        .start_task(tasks::StartTaskCall {
            command: def,
            raw_input,
            context,
            request: &request,
            req_context: &req_context,
            acknowledged: crate::server::confirmations::Acknowledgement::None,
            how_to_acknowledge: "",
            round,
        })
        .await
        .unwrap();
    let _ = dummy.cancel().await;
    res
}

#[tokio::test]
async fn with_task_guard_refusal_records_nothing_and_does_not_run_handler() {
    struct RecordingTaskStore {
        inner: InMemoryTaskStore,
        creates: Arc<std::sync::atomic::AtomicUsize>,
    }
    #[async_trait::async_trait]
    impl tasks::TaskStore for RecordingTaskStore {
        async fn create(&self, record: tasks::TaskRecord) -> Result<(), tasks::TaskStoreError> {
            self.creates
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.create(record).await
        }
        async fn create_for(
            &self,
            record: tasks::TaskRecord,
            call: tasks::TaskCall<'_>,
        ) -> Result<(), tasks::TaskStoreError> {
            self.creates
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.create_for(record, call).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &tasks::TaskOwner,
        ) -> Result<Option<tasks::TaskRecord>, tasks::TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &tasks::TaskOwner,
            change: tasks::TaskChange,
        ) -> Result<(), tasks::TaskStoreError> {
            self.inner.update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, tasks::TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let observed = Arc::new(std::sync::Mutex::new(None));
    let (registry, def) = task_test_registry(
        Arc::clone(&calls),
        Arc::clone(&started),
        Arc::clone(&release),
        Arc::clone(&observed),
    );
    let creates = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let store = Arc::new(RecordingTaskStore {
        inner: InMemoryTaskStore::new(),
        creates: Arc::clone(&creates),
    });
    let server = McpServer::new(registry, "test", "0.1.0")
        .with_task_store(store)
        .with_task_guard(|| None);
    let (ctx, _owner) = task_owner_context();
    let resp = start_test_task(&server, &def, json!({}), ctx).await;
    match resp {
        CallToolResponse::Complete(res) => {
            assert_eq!(res.is_error, Some(true));
            let structured = res.structured_content.expect("structuredContent");
            assert_eq!(structured["error"]["code"], "INTERNAL_ERROR");
        }
        other => panic!("expected refusal, got {other:?}"),
    }
    assert_eq!(
        creates.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "guard refusal must never record a task in the store"
    );
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    // Reserved slot must have been cleaned up via RAII.
    assert_eq!(server.inner.tasks.running_count_for_test(), 0);
}

#[tokio::test]
async fn cancel_running_tasks_cancels_active_task_and_drops_guard() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let observed = Arc::new(std::sync::Mutex::new(None));
    let (registry, def) = task_test_registry(
        Arc::clone(&calls),
        Arc::clone(&started),
        Arc::clone(&release),
        Arc::clone(&observed),
    );
    let store = Arc::new(InMemoryTaskStore::new());
    let guard_dropped = Arc::new(tokio::sync::Notify::new());
    let drop_sig = Arc::clone(&guard_dropped);
    let server = McpServer::new(registry, "test", "0.1.0")
        .with_task_store(Arc::clone(&store))
        .with_task_guard(move || Some(Box::new(DropSignal(Arc::clone(&drop_sig)))));
    let (ctx, owner) = task_owner_context();
    let resp = start_test_task(&server, &def, json!({}), ctx).await;
    let task_id = match resp {
        CallToolResponse::Task(t) => t.task.task_id,
        other => panic!("expected task, got {other:?}"),
    };
    tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
        .await
        .expect("task handler must start promptly");
    let obs = observed
        .lock()
        .unwrap()
        .expect("handler must record lifecycle guard observation");
    assert_eq!(
        obs,
        GuardObservation {
            has_context_guard: true,
            downcast_ok: true,
            ptr_eq_ok: true,
        },
        "expected context.lifecycle_guard() and current_lifecycle_guard() to expose the concrete DropSignal Arc"
    );
    server.cancel_running_tasks();
    tokio::time::timeout(std::time::Duration::from_secs(2), guard_dropped.notified())
        .await
        .expect("task guard must drop once cancelled task exits");
    let rec = store
        .get(&task_id, &owner)
        .await
        .unwrap()
        .expect("task record");
    assert_eq!(rec.status, tasks::TaskState::Cancelled);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[tokio::test]
async fn reserve_before_guard_observes_revocation_at_boundary() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let observed = Arc::new(std::sync::Mutex::new(None));
    let (registry, def) = task_test_registry(
        Arc::clone(&calls),
        Arc::clone(&started),
        Arc::clone(&release),
        Arc::clone(&observed),
    );
    let store = Arc::new(InMemoryTaskStore::new());
    let guard_dropped = Arc::new(tokio::sync::Notify::new());
    // Hold a shared cell populated with `server` so the guard factory can invoke
    // `cancel_running_tasks()` AT the exact boundary between `reserve` and guard acquisition.
    let srv_cell: Arc<std::sync::Mutex<Option<McpServer>>> = Arc::new(std::sync::Mutex::new(None));
    let srv_in_guard = Arc::clone(&srv_cell);
    let drop_sig = Arc::clone(&guard_dropped);
    let server = McpServer::new(registry, "test", "0.1.0")
        .with_task_store(Arc::clone(&store))
        .with_task_guard(move || {
            if let Some(srv) = srv_in_guard.lock().unwrap().take() {
                srv.cancel_running_tasks();
            }
            Some(Box::new(DropSignal(Arc::clone(&drop_sig))))
        });
    *srv_cell.lock().unwrap() = Some(server.clone());
    let (ctx, owner) = task_owner_context();
    let resp = start_test_task(&server, &def, json!({}), ctx).await;
    let task_id = match resp {
        CallToolResponse::Task(t) => t.task.task_id,
        other => panic!("expected task, got {other:?}"),
    };
    tokio::time::timeout(std::time::Duration::from_secs(2), guard_dropped.notified())
        .await
        .expect("task cancelled at reserve-before-guard boundary must exit promptly");
    let rec = store
        .get(&task_id, &owner)
        .await
        .unwrap()
        .expect("task record");
    assert_eq!(rec.status, tasks::TaskState::Cancelled);
    assert_eq!(
        calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "handler must never run when revocation raced at reserve-before-guard boundary"
    );
}

#[tokio::test]
async fn with_task_clock_decouples_task_timing_from_command_context_clock() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let observed = Arc::new(std::sync::Mutex::new(None));
    let (registry, def) = task_test_registry(
        Arc::clone(&calls),
        Arc::clone(&started),
        Arc::clone(&release),
        Arc::clone(&observed),
    );
    let store = Arc::new(InMemoryTaskStore::new());
    let command_clock_ms = 1_700_000_000_000i64;
    let task_clock_ms = 1_700_003_600_000i64;
    let server = McpServer::new(registry, "test", "0.1.0")
        .with_clock(crate::fixed_clock(command_clock_ms))
        .with_task_clock(crate::fixed_clock(task_clock_ms))
        .with_task_store(Arc::clone(&store));

    // Context defaults remain on `with_clock`, NOT `with_task_clock`.
    assert_eq!(
        server
            .inner
            .context_defaults
            .clock
            .as_ref()
            .expect("command clock default")
            .now(),
        command_clock_ms,
        "command context clock must stay on with_clock"
    );

    // Task creation / timestamps use `with_task_clock`.
    release.notify_one();
    let (ctx, owner) = task_owner_context();
    let resp = start_test_task(&server, &def, json!({}), ctx).await;
    let task_id = match resp {
        CallToolResponse::Task(t) => t.task.task_id,
        other => panic!("expected task, got {other:?}"),
    };
    let rec = store
        .get(&task_id, &owner)
        .await
        .unwrap()
        .expect("task record");
    assert_eq!(
        rec.created_at, task_clock_ms,
        "task created_at must come from with_task_clock"
    );
}

#[tokio::test]
async fn with_serve_guard_blocks_direct_serving_and_scopes_guard_on_handlers() {
    use rmcp::ServiceExt;

    struct GuardCheckHandler(Arc<std::sync::atomic::AtomicBool>);
    #[async_trait::async_trait]
    impl crate::CommandHandler for GuardCheckHandler {
        async fn execute(
            &self,
            _input: Value,
            _ctx: CommandContext,
        ) -> crate::CommandResult<Value> {
            self.0.store(
                crate::server::current_lifecycle_guard().is_some(),
                std::sync::atomic::Ordering::SeqCst,
            );
            crate::success(json!({ "ok": true }))
        }
    }

    let registry = CommandRegistry::new();
    let saw_guard = Arc::new(std::sync::atomic::AtomicBool::new(false));
    registry
        .register(
            CommandDefinition::new(
                "demo-ping",
                "ping",
                vec![],
                GuardCheckHandler(Arc::clone(&saw_guard)),
            )
            .with_expose(crate::ExposeOptions::new().with_mcp(true)),
        )
        .unwrap();
    let registry = Arc::new(registry);

    // 1. Failing serve guard refuses `serve_stdio`, `try_streamable_http_service`, AND custom
    //    `rmcp::ServiceExt::serve` (`initialize`), while `tools()` still inspects metadata.
    //    Chaining a permissive `with_serve_guard` + `with_task_guard` afterwards MUST NOT
    //    overwrite or bypass the earlier host-installed guard (Astra B1).
    let refused = McpServer::new(Arc::clone(&registry), "test", "0.1.0")
        .with_serve_guard(|| Err("direct serving refused by host".to_owned()))
        .with_serve_guard(|| Ok(Box::new(())))
        .with_task_guard(|| Some(Box::new(())));
    assert!(!refused.tools().is_empty());
    let stdio_err = refused
        .clone()
        .serve_stdio()
        .await
        .expect_err("serve_stdio must refuse when serve_guard returns Err");
    assert!(
        stdio_err
            .to_string()
            .contains("direct serving refused by host"),
        "unexpected serve_stdio error: {stdio_err}"
    );
    let Err(http_err) = refused.try_streamable_http_service(crate::server::HttpOptions::default())
    else {
        panic!("try_streamable_http_service must refuse when serve_guard returns Err");
    };
    assert!(
        http_err
            .to_string()
            .contains("direct serving refused by host"),
        "unexpected http error: {http_err}"
    );
    let (client_io, server_io) = tokio::io::duplex(8_192);
    let server_task = tokio::spawn(async move { refused.serve(server_io).await });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let init_line = format!(
        "{}\n",
        json!({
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
    w_half.write_all(init_line.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();
    let mut reader = tokio::io::BufReader::new(r_half);
    let mut resp = String::new();
    reader.read_line(&mut resp).await.unwrap();
    let parsed: Value = serde_json::from_str(&resp).unwrap();
    assert!(
        parsed["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("direct serving refused by host"),
        "custom transport initialize must fail with serve_guard message: {parsed}"
    );
    drop(w_half);
    drop(reader);
    let _ = server_task.await;

    // 2. Allowing serve guard scopes its returned guard into `current_lifecycle_guard()` for
    //    `ServerHandler` dispatches.
    let active_guards = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    struct DropCounter(Arc<std::sync::atomic::AtomicUsize>);
    impl Drop for DropCounter {
        fn drop(&mut self) {
            self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let counter_for_guard = Arc::clone(&active_guards);
    let allowed = McpServer::new(registry, "test", "0.1.0").with_serve_guard(move || {
        counter_for_guard.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(Box::new(DropCounter(Arc::clone(&counter_for_guard))))
    });
    let (client_io, server_io) = tokio::io::duplex(8_192);
    let server_task = tokio::spawn(async move {
        let svc = allowed.serve(server_io).await.unwrap();
        let _ = svc.waiting().await;
    });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(r_half);
    for req in [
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
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "demo-ping", "arguments": {} }
        }),
    ] {
        let line = format!("{req}\n");
        w_half.write_all(line.as_bytes()).await.unwrap();
        w_half.flush().await.unwrap();
        if req.get("id").is_some() {
            let mut line_resp = String::new();
            reader.read_line(&mut line_resp).await.unwrap();
            let parsed: Value = serde_json::from_str(&line_resp).unwrap();
            assert!(parsed.get("error").is_none(), "unexpected error: {parsed}");
            if req["method"] == "tools/call" {
                assert_eq!(
                    parsed["result"]["structuredContent"]["success"],
                    json!(true),
                    "tool call must succeed: {parsed}"
                );
            }
        }
    }
    assert!(
        saw_guard.load(std::sync::atomic::Ordering::SeqCst),
        "tool handler must observe serve_guard in current_lifecycle_guard()"
    );
    drop(w_half);
    drop(reader);
    server_task.await.unwrap();
    assert_eq!(
        active_guards.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "all scoped serve guards must drop once dispatches exit"
    );

    // 3. Astra B7: an unrelated ambient lifecycle guard MUST NOT suppress an installed
    //    `with_request_guard` (refusing request_guard still refuses dispatch).
    let req_refused = McpServer::new(Arc::new(CommandRegistry::new()), "test", "0.1.0")
        .with_request_guard(|| None);
    let (c_io, s_io) = tokio::io::duplex(4_096);
    let s_task = tokio::spawn(crate::server::scope_lifecycle_guard(
        Some(Arc::new(99_u64) as Arc<dyn std::any::Any + Send + Sync>),
        async move { req_refused.serve(s_io).await },
    ));
    let (r_h, mut w_h) = tokio::io::split(c_io);
    let init_req = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {},
                "clientInfo": { "name": "ambient-test", "version": "1.0" }
            }
        })
    );
    w_h.write_all(init_req.as_bytes()).await.unwrap();
    w_h.flush().await.unwrap();
    let mut r_buf = tokio::io::BufReader::new(r_h);
    let mut line = String::new();
    r_buf.read_line(&mut line).await.unwrap();
    let parsed: Value = serde_json::from_str(&line).unwrap();
    assert!(
        parsed["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("shutting down"),
        "refusing request_guard must run even with an unrelated ambient guard: {parsed}"
    );
    drop(w_h);
    drop(r_buf);
    let _ = s_task.await;
}

#[tokio::test]
async fn input_required_task_holds_lifecycle_guard_until_shutdown_cancels_it() {
    use rmcp::ServiceExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    struct CountHandler(Arc<std::sync::atomic::AtomicUsize>);
    #[async_trait::async_trait]
    impl crate::CommandHandler for CountHandler {
        async fn execute(
            &self,
            _input: Value,
            _ctx: CommandContext,
        ) -> crate::CommandResult<Value> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            crate::success(json!({ "ok": true }))
        }
    }

    struct CountingDropGuard {
        active: Arc<std::sync::atomic::AtomicUsize>,
        dropped: Arc<tokio::sync::Notify>,
    }
    impl Drop for CountingDropGuard {
        fn drop(&mut self) {
            self.active
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            self.dropped.notify_waiters();
        }
    }

    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let registry = CommandRegistry::new();
    registry.set_allow_task_input(true);
    let mut cmd = CommandDefinition::new(
        "demo-confirm-task",
        "confirm gated task",
        vec![],
        CountHandler(Arc::clone(&calls)),
    )
    .with_expose(crate::ExposeOptions::new().with_mcp(true))
    .with_task(crate::TaskSupport::Required)
    .with_confirm_prompt("Proceed with demo?");
    cmd.mutation = Some(true);
    registry.register(cmd).unwrap();

    let store = Arc::new(InMemoryTaskStore::new());
    let active_guards = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let guard_dropped = Arc::new(tokio::sync::Notify::new());
    let active_for_guard = Arc::clone(&active_guards);
    let dropped_for_guard = Arc::clone(&guard_dropped);
    let (_, owner) = task_owner_context();

    let server = McpServer::new(Arc::new(registry), "test", "0.1.0")
        .with_task_store(Arc::clone(&store))
        .with_task_options(crate::server::TaskOptions::default().with_allow_input(true))
        .with_confirmations(crate::server::ConfirmationMode::Enforce)
        .with_actor(Actor::new(ActorKind::Agent).with_id("test-agent"))
        .with_task_guard(move || {
            active_for_guard.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(Box::new(CountingDropGuard {
                active: Arc::clone(&active_for_guard),
                dropped: Arc::clone(&dropped_for_guard),
            }))
        });

    let server_for_io = server.clone();
    let (client_io, server_io) = tokio::io::duplex(16_384);
    let server_task = tokio::spawn(async move { server_for_io.serve(server_io).await });
    let (r_half, mut w_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(r_half);

    let init_req = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": {
                    "elicitation": { "form": {} },
                    "extensions": { "io.modelcontextprotocol/tasks": {} }
                },
                "clientInfo": { "name": "input-guard-test", "version": "1.0" }
            }
        })
    );
    w_half.write_all(init_req.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let init_notif = format!(
        "{}\n",
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
    );
    w_half.write_all(init_notif.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();

    let call_req = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "demo-confirm-task",
                "arguments": {},
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {
                        "elicitation": { "form": {} },
                        "extensions": { "io.modelcontextprotocol/tasks": {} }
                    }
                }
            }
        })
    );
    w_half.write_all(call_req.as_bytes()).await.unwrap();
    w_half.flush().await.unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    let call_resp: Value = serde_json::from_str(&line).unwrap();
    let task_id = call_resp["result"]["taskId"]
        .as_str()
        .unwrap_or_else(|| panic!("expected task creation result, got: {call_resp}"))
        .to_owned();

    // Wait until the task parks in `input_required`.
    let mut parked = false;
    for _ in 0..200 {
        if let Some(rec) = store.get(&task_id, &owner).await.unwrap() {
            if rec.status == tasks::TaskState::InputRequired {
                parked = true;
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(parked, "task must park in input_required");
    assert_eq!(
        active_guards.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "task lifecycle guard must remain held while parked in input_required"
    );

    // Trigger shutdown cancellation; the parked task must cancel and release its guard promptly.
    server.cancel_running_tasks();
    tokio::time::timeout(std::time::Duration::from_secs(2), guard_dropped.notified())
        .await
        .expect("input_required task guard must release promptly on shutdown");
    assert_eq!(active_guards.load(std::sync::atomic::Ordering::SeqCst), 0);
    let rec = store
        .get(&task_id, &owner)
        .await
        .unwrap()
        .expect("task record");
    assert_eq!(rec.status, tasks::TaskState::Cancelled);
    assert_eq!(
        calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "cancelled input_required task must never run handler"
    );

    drop(w_half);
    drop(reader);
    let _ = server_task.await;
}

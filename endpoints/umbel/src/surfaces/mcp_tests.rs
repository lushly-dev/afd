use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

#[tokio::test]
async fn stdio_shutdown_cancels_silent_client_before_initialize() {
    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-silent")).unwrap();
    let host = crate::HostBuilder::from_workspace(ws).seal().unwrap();

    let (client_io, server_io) = tokio::io::duplex(4096);
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let serve_task = tokio::spawn(async move {
        host.serve_stdio_on_transport(server_io, async move {
            let _ = stop_rx.await;
        })
        .await
    });

    let _ = stop_tx.send(());
    let res = tokio::time::timeout(std::time::Duration::from_secs(2), serve_task)
        .await
        .expect("serve_stdio_on_transport must exit promptly on shutdown during init")
        .expect("join serve_task");
    assert!(res.is_ok(), "expected clean shutdown, got {res:?}");
    drop(client_io);
}

#[tokio::test]
async fn stdio_connections_on_one_host_isolate_sessions_and_connection_ids() {
    struct EchoHandler;
    #[async_trait::async_trait]
    impl afd::CommandHandler for EchoHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            afd::success(serde_json::json!({ "ok": true }))
        }
    }
    struct CtxPlugin;
    impl crate::plugins::CompiledPlugin for CtxPlugin {
        fn manifest(&self) -> &str {
            r#"manifest_version = 1
protocol = 1

[plugin]
id = "demo"
title = "Demo"
version = "1.0.0"
description = "Session isolation test plugin."
kind = "compiled"
domains = ["demo"]

[[contexts]]
name = "demo-a"
description = "Context A"

[[contexts]]
name = "demo-b"
description = "Context B"

[[commands]]
name = "demo-a-cmd"
description = "Only in context A."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
contexts = ["demo-a"]

[[commands]]
name = "demo-b-cmd"
description = "Only in context B."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
contexts = ["demo-b"]
"#
        }

        fn commands(
            &self,
            _services: crate::plugins::Services,
        ) -> Result<Vec<crate::plugins::PluginCommand>, crate::plugins::PluginError> {
            Ok(vec![
                crate::plugins::PluginCommand::Handler {
                    name: "demo-a-cmd".into(),
                    handler: Arc::new(EchoHandler),
                },
                crate::plugins::PluginCommand::Handler {
                    name: "demo-b-cmd".into(),
                    handler: Arc::new(EchoHandler),
                },
            ])
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let _ = crate::workspace::Workspace::init(dir.path(), Some("stdio-iso")).unwrap();
    let toml_path = dir.path().join("umbel.toml");
    let mut toml = std::fs::read_to_string(&toml_path).unwrap();
    toml.push_str(
        "\n[plugins]\nenabled = [\"demo\"]\n\n[plugins.demo]\nsource = \"compiled:demo\"\n",
    );
    std::fs::write(&toml_path, toml).unwrap();
    let ws = crate::workspace::Workspace::open(dir.path()).unwrap();
    let host = Arc::new(
        crate::HostBuilder::from_workspace(ws)
            .with_compiled(CtxPlugin)
            .seal()
            .unwrap(),
    );

    async fn run_session(
        host: &Arc<crate::Host>,
        requests: &[serde_json::Value],
    ) -> Vec<serde_json::Value> {
        let (client_io, server_io) = tokio::io::duplex(16_384);
        let h = Arc::clone(host);
        let serve_task = tokio::spawn(async move {
            h.serve_stdio_on_transport(server_io, std::future::pending())
                .await
        });
        let (read_half, mut write_half) = tokio::io::split(client_io);
        let mut reader = tokio::io::BufReader::new(read_half);
        let mut responses = Vec::new();
        for req in requests {
            let mut line = serde_json::to_string(req).unwrap();
            line.push('\n');
            write_half.write_all(line.as_bytes()).await.unwrap();
            write_half.flush().await.unwrap();
            if req.get("id").is_some() {
                let mut resp_line = String::new();
                reader.read_line(&mut resp_line).await.unwrap();
                responses.push(serde_json::from_str(&resp_line).unwrap());
            }
        }
        drop(write_half);
        drop(reader);
        let res = tokio::time::timeout(std::time::Duration::from_secs(2), serve_task)
            .await
            .expect("session exits when client closes")
            .expect("join session");
        assert!(res.is_ok(), "session failed: {res:?}");
        responses
    }

    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "test", "version": "1.0" }
        }
    });
    let initialized_note = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    });
    let afd_call = |id: u64, command: &str, input: serde_json::Value| {
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": {
                    "command": command,
                    "input": input
                }
            }
        })
    };

    // Connection 1: enters `demo-a`; `demo-b-cmd` is then blocked by context scoping.
    let r1 = run_session(
        &host,
        &[
            init_req.clone(),
            initialized_note.clone(),
            afd_call(
                2,
                "afd-context-enter",
                serde_json::json!({ "context": "demo-a" }),
            ),
            afd_call(3, "demo-b-cmd", serde_json::json!({})),
        ],
    )
    .await;
    assert_eq!(
        r1[1]["result"]["structuredContent"]["success"], true,
        "expected afd-context-enter to succeed on connection 1: {:?}",
        r1[1]
    );
    assert_eq!(
        r1[2]["result"]["structuredContent"]["error"]["code"], "COMMAND_NOT_IN_CONTEXT",
        "expected demo-b-cmd to be blocked inside demo-a on connection 1: {:?}",
        r1[2]
    );

    // Connection 2: fresh ContextStack must NOT inherit connection 1's active `demo-a` context.
    let r2 = run_session(
        &host,
        &[
            init_req,
            initialized_note,
            afd_call(2, "demo-b-cmd", serde_json::json!({})),
        ],
    )
    .await;
    assert_eq!(
        r2[1]["result"]["structuredContent"]["success"], true,
        "expected fresh connection 2 to run demo-b-cmd without inheriting demo-a: {:?}",
        r2[1]
    );
}

#[tokio::test]
async fn stdio_connections_on_one_host_isolate_in_memory_task_stores() {
    struct WaitHandler {
        started: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }
    #[async_trait::async_trait]
    impl afd::CommandHandler for WaitHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            self.started.notify_one();
            self.release.notified().await;
            afd::success(serde_json::json!({ "done": true }))
        }
    }

    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let cmd = afd::CommandDefinition::new(
        "demo-task",
        "A task-backed test mutation.",
        vec![],
        WaitHandler {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
        },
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

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-task-iso")).unwrap();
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

    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2026-07-28",
            "capabilities": {
                "extensions": {
                    "io.modelcontextprotocol/tasks": {}
                }
            },
            "clientInfo": { "name": "test", "version": "1.0" }
        }
    });
    let initialized_note = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    });

    async fn rpc(
        writer: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
        reader: &mut tokio::io::BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>,
        req: &serde_json::Value,
    ) -> Option<serde_json::Value> {
        let mut line = serde_json::to_string(req).unwrap();
        line.push('\n');
        writer.write_all(line.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();
        if req.get("id").is_some() {
            let mut resp = String::new();
            reader.read_line(&mut resp).await.unwrap();
            Some(serde_json::from_str(&resp).unwrap())
        } else {
            None
        }
    }

    // Connection 1 starts a task and keeps the connection open while it runs.
    let (c1_io, s1_io) = tokio::io::duplex(16_384);
    let h1 = Arc::clone(&host);
    let s1 = tokio::spawn(async move {
        h1.serve_stdio_on_transport(s1_io, std::future::pending())
            .await
    });
    let (r1_half, mut w1) = tokio::io::split(c1_io);
    let mut r1 = tokio::io::BufReader::new(r1_half);
    let _ = rpc(&mut w1, &mut r1, &init_req).await.unwrap();
    rpc(&mut w1, &mut r1, &initialized_note).await;
    let task_meta = serde_json::json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {
            "extensions": { "io.modelcontextprotocol/tasks": {} }
        }
    });
    let create_resp = rpc(
        &mut w1,
        &mut r1,
        &serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": {
                    "command": "demo-task",
                    "input": {}
                },
                "_meta": task_meta
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        create_resp["result"]["resultType"], "task",
        "expected CreateTaskResult: {create_resp}"
    );
    let task_id = create_resp["result"]["taskId"]
        .as_str()
        .unwrap_or_else(|| panic!("expected taskId in create response: {create_resp}"))
        .to_owned();
    started.notified().await;

    // Connection 1 CAN read its own task.
    let c1_get = rpc(
        &mut w1,
        &mut r1,
        &serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tasks/get",
            "params": { "taskId": task_id, "_meta": task_meta }
        }),
    )
    .await
    .unwrap();
    assert_eq!(c1_get["result"]["taskId"], task_id, "{c1_get}");

    // Connection 2 on the SAME Host must receive unknown-task (-32602) for BOTH tasks/get and
    // tasks/cancel using connection 1's taskId.
    let (c2_io, s2_io) = tokio::io::duplex(16_384);
    let h2 = Arc::clone(&host);
    let s2 = tokio::spawn(async move {
        h2.serve_stdio_on_transport(s2_io, std::future::pending())
            .await
    });
    let (r2_half, mut w2) = tokio::io::split(c2_io);
    let mut r2 = tokio::io::BufReader::new(r2_half);
    let _ = rpc(&mut w2, &mut r2, &init_req).await.unwrap();
    rpc(&mut w2, &mut r2, &initialized_note).await;
    for (req_id, method) in [(2, "tasks/get"), (3, "tasks/cancel")] {
        let reply = rpc(
            &mut w2,
            &mut r2,
            &serde_json::json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": { "taskId": task_id, "_meta": task_meta }
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            reply["error"]["code"], -32602,
            "connection 2 {method} must see unknown task: {reply}"
        );
        assert_eq!(
            reply["error"]["message"], "Task not found",
            "connection 2 {method} message mismatch: {reply}"
        );
    }

    // Release connection 1's task and close both sessions cleanly.
    release.notify_one();
    drop(w2);
    drop(r2);
    drop(w1);
    drop(r1);
    tokio::time::timeout(std::time::Duration::from_secs(2), s2)
        .await
        .expect("s2 exits")
        .unwrap()
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), s1)
        .await
        .expect("s1 exits")
        .unwrap()
        .unwrap();

    // Astra B8: two direct single-mode `Host::mcp_server()` transports MUST also isolate task
    // stores so connection 2 cannot read or cancel connection 1's task.
    {
        use rmcp::ServiceExt;
        let (dc1_io, ds1_io) = tokio::io::duplex(16_384);
        let m1 = host.mcp_server();
        let ds1 = tokio::spawn(async move {
            let svc = m1.serve(ds1_io).await.unwrap();
            let _ = svc.waiting().await;
        });
        let (dr1_h, mut dw1) = tokio::io::split(dc1_io);
        let mut dr1 = tokio::io::BufReader::new(dr1_h);
        let _ = rpc(&mut dw1, &mut dr1, &init_req).await.unwrap();
        rpc(&mut dw1, &mut dr1, &initialized_note).await;
        let d_started = rpc(
            &mut dw1,
            &mut dr1,
            &serde_json::json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "afd-call",
                    "arguments": { "command": "demo-task", "input": {} },
                    "_meta": task_meta
                }
            }),
        )
        .await
        .unwrap();
        let d_task_id = d_started["result"]["taskId"].as_str().unwrap().to_owned();
        started.notified().await;

        let (dc2_io, ds2_io) = tokio::io::duplex(16_384);
        let m2 = host.mcp_server();
        let ds2 = tokio::spawn(async move {
            let svc = m2.serve(ds2_io).await.unwrap();
            let _ = svc.waiting().await;
        });
        let (dr2_h, mut dw2) = tokio::io::split(dc2_io);
        let mut dr2 = tokio::io::BufReader::new(dr2_h);
        let _ = rpc(&mut dw2, &mut dr2, &init_req).await.unwrap();
        rpc(&mut dw2, &mut dr2, &initialized_note).await;
        for (req_id, method) in [(2, "tasks/get"), (3, "tasks/cancel")] {
            let reply = rpc(
                &mut dw2,
                &mut dr2,
                &serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": method,
                    "params": { "taskId": d_task_id, "_meta": task_meta }
                }),
            )
            .await
            .unwrap();
            assert_eq!(
                reply["error"]["code"], -32602,
                "direct mcp_server connection 2 {method} must see unknown task: {reply}"
            );
        }
        release.notify_one();
        drop(dw2);
        drop(dr2);
        drop(dw1);
        drop(dr1);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ds2).await;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ds1).await;
    }
}

#[tokio::test]
async fn active_dispatches_drain_before_wait_all_done_resolves() {
    #[cfg(feature = "store-postgres")]
    let active = ActiveDispatches::new(None);
    #[cfg(not(feature = "store-postgres"))]
    let active = ActiveDispatches::new();
    let guard = active.try_enter().expect("enter before shutdown");
    active.begin_shutdown();
    assert!(
        active.try_enter().is_none(),
        "new dispatches must be refused once shutdown begins"
    );
    let a = Arc::clone(&active);
    let waiter = tokio::spawn(async move { a.wait_all_done().await });
    tokio::task::yield_now().await;
    assert!(
        !waiter.is_finished(),
        "wait_all_done must wait while in-flight dispatch guard is held"
    );
    drop(guard);
    tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
        .await
        .expect("wait_all_done must complete once guard drops")
        .expect("join waiter");
}

#[tokio::test]
async fn stdio_shutdown_cancels_running_task_promptly() {
    struct PendingTaskHandler {
        started: Arc<tokio::sync::Notify>,
    }
    #[async_trait::async_trait]
    impl afd::CommandHandler for PendingTaskHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            self.started.notify_one();
            std::future::pending::<()>().await;
            afd::success(serde_json::json!({ "ok": true }))
        }
    }

    let started = Arc::new(tokio::sync::Notify::new());
    let cmd = afd::CommandDefinition::new(
        "demo-long-task",
        "Pending task for shutdown cancellation test.",
        vec![],
        PendingTaskHandler {
            started: Arc::clone(&started),
        },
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

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-task-cancel")).unwrap();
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

    let (client_io, server_io) = tokio::io::duplex(16_384);
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let h = Arc::clone(&host);
    let serve_task = tokio::spawn(async move {
        h.serve_stdio_on_transport(server_io, async move {
            let _ = stop_rx.await;
        })
        .await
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
                "arguments": { "command": "demo-long-task", "input": {} },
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
            .expect("stdio response must arrive promptly")
            .unwrap();
            if req["method"] == "tools/call" {
                let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap();
                assert_eq!(
                    parsed["result"]["resultType"], "task",
                    "expected CreateTaskResult: {parsed}"
                );
                assert!(
                    parsed["result"]["taskId"].is_string(),
                    "expected taskId in CreateTaskResult: {parsed}"
                );
            }
        }
    }
    tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
        .await
        .expect("task handler must start promptly");

    // Shutdown must cancel the pending task promptly instead of waiting up to max_run_ms (1h).
    let _ = stop_tx.send(());
    let res = tokio::time::timeout(std::time::Duration::from_secs(2), serve_task)
        .await
        .expect("shutdown must cancel pending task promptly")
        .expect("join serve_task");
    assert!(res.is_ok(), "expected clean shutdown, got {res:?}");
    drop(w_half);
    drop(reader);
}

#[tokio::test]
async fn stdio_revocation_during_drain_cancels_admitted_task() {
    struct PendingTaskHandler {
        started: Arc<tokio::sync::Notify>,
        cancel_signal: Arc<std::sync::Mutex<Option<afd::CancellationSignal>>>,
    }
    #[async_trait::async_trait]
    impl afd::CommandHandler for PendingTaskHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            *self.cancel_signal.lock().unwrap() = context.cancellation().cloned();
            self.started.notify_one();
            std::future::pending::<()>().await;
            afd::success(serde_json::json!({ "ok": true }))
        }
    }

    let started = Arc::new(tokio::sync::Notify::new());
    let cancel_signal: Arc<std::sync::Mutex<Option<afd::CancellationSignal>>> =
        Arc::new(std::sync::Mutex::new(None));
    let cmd = afd::CommandDefinition::new(
        "demo-rev-drain",
        "Task for revocation-during-drain watcher test.",
        vec![],
        PendingTaskHandler {
            started: Arc::clone(&started),
            cancel_signal: Arc::clone(&cancel_signal),
        },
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

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-rev-drain")).unwrap();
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

    #[cfg(feature = "store-postgres")]
    let active = ActiveDispatches::new(None);
    #[cfg(not(feature = "store-postgres"))]
    let active = ActiveDispatches::new();
    let active_for_tasks = Arc::clone(&active);
    let mcp = host
        .mcp_server()
        .for_new_connection()
        .with_task_store(afd::server::InMemoryTaskStore::new())
        .with_task_guard(move || {
            active_for_tasks
                .try_enter()
                .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send + Sync>)
        });
    let (rev_tx, rev_rx) = tokio::sync::watch::channel::<Option<String>>(None);
    spawn_revocation_watcher(rev_rx, Arc::clone(&active), Some(mcp.clone()));

    // Start a task through an admitted stdio transport, then enter shutdown drain WITHOUT
    // calling `cancel_running_tasks()` yet (simulating drain / aborted future where the
    // persistent revocation watcher is the sole listener on `rev_rx`).
    let (client_io, server_io) = tokio::io::duplex(16_384);
    let mcp_serve = mcp.clone();
    let svc_task = tokio::spawn(async move {
        rmcp::ServiceExt::serve(mcp_serve, server_io)
            .await
            .expect("serve")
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
                "arguments": { "command": "demo-rev-drain", "input": {} },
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
            .expect("stdio response must arrive promptly")
            .unwrap();
            if req["method"] == "tools/call" {
                let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap();
                assert_eq!(
                    parsed["result"]["resultType"], "task",
                    "expected CreateTaskResult: {parsed}"
                );
                assert!(
                    parsed["result"]["taskId"].is_string(),
                    "expected taskId in CreateTaskResult: {parsed}"
                );
            }
        }
    }
    let svc = svc_task.await.expect("join serve");
    tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
        .await
        .expect("task handler must start promptly");

    // Simulate entering shutdown drain before lease revocation arrives.
    active.begin_shutdown();
    let a = Arc::clone(&active);
    let drain_task = tokio::spawn(async move { a.wait_all_done().await });
    tokio::task::yield_now().await;
    assert!(
        !drain_task.is_finished(),
        "drain must still be waiting while task runs"
    );

    // Now heartbeat reports lease revocation DURING the drain: the persistent watcher must
    // cancel the admitted task and allow the drain to finish promptly.
    rev_tx
        .send(Some("simulated lease loss during drain".to_owned()))
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), drain_task)
        .await
        .expect("revocation during drain must cancel task and finish drain")
        .expect("join drain_task");
    assert!(
        cancel_signal
            .lock()
            .unwrap()
            .as_ref()
            .expect("cancellation signal captured")
            .is_cancelled(),
        "revocation watcher must fire task CancellationSignal"
    );
    drop(w_half);
    drop(reader);
    let _ = svc.cancel().await;
}

#[tokio::test]
async fn stdio_task_journal_append_retains_lifecycle_guard_across_cancellation() {
    struct FastMutationHandler;
    #[async_trait::async_trait]
    impl afd::CommandHandler for FastMutationHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            afd::success(serde_json::json!({ "ok": true }))
        }
    }

    struct BlockingJournalSink {
        started: Arc<tokio::sync::Notify>,
        release: Arc<std::sync::atomic::AtomicBool>,
        finished: Arc<std::sync::atomic::AtomicBool>,
    }
    #[async_trait::async_trait]
    impl afd::JournalSink for BlockingJournalSink {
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

    struct ObservingTaskStore {
        inner: afd::server::InMemoryTaskStore,
        cancelled: Arc<tokio::sync::Notify>,
    }
    #[async_trait::async_trait]
    impl afd::server::TaskStore for ObservingTaskStore {
        async fn create(
            &self,
            record: afd::server::TaskRecord,
        ) -> Result<(), afd::server::TaskStoreError> {
            self.inner.create(record).await
        }
        async fn create_for(
            &self,
            record: afd::server::TaskRecord,
            call: afd::server::TaskCall<'_>,
        ) -> Result<(), afd::server::TaskStoreError> {
            self.inner.create_for(record, call).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &afd::server::TaskOwner,
        ) -> Result<Option<afd::server::TaskRecord>, afd::server::TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &afd::server::TaskOwner,
            change: afd::server::TaskChange,
        ) -> Result<(), afd::server::TaskStoreError> {
            let is_cancelled = matches!(change, afd::server::TaskChange::Cancelled { .. });
            let res = self.inner.update(id, owner, change).await;
            if is_cancelled {
                self.cancelled.notify_one();
            }
            res
        }
        async fn expire(&self, now: i64) -> Result<u64, afd::server::TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    struct ReleaseOnDrop(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    let journal_started = Arc::new(tokio::sync::Notify::new());
    let journal_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let journal_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let _release_guard = ReleaseOnDrop(Arc::clone(&journal_release));

    let cmd = afd::CommandDefinition::new(
        "demo-journal-task",
        "Fast mutation whose journal append blocks on store_blocking.",
        vec![],
        FastMutationHandler,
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

    let dir = tempfile::tempdir().unwrap();
    let ws = crate::workspace::Workspace::init(dir.path(), Some("stdio-journal-guard")).unwrap();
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
        .set_journal(afd::JournalRecorder::new(Arc::new(BlockingJournalSink {
            started: Arc::clone(&journal_started),
            release: Arc::clone(&journal_release),
            finished: Arc::clone(&journal_finished),
        })));

    let cancelled = Arc::new(tokio::sync::Notify::new());
    let task_store = ObservingTaskStore {
        inner: afd::server::InMemoryTaskStore::new(),
        cancelled: Arc::clone(&cancelled),
    };
    let (client_io, server_io) = tokio::io::duplex(16_384);
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let h = Arc::clone(&host);
    let serve_task = tokio::spawn(async move {
        h.serve_stdio_on_transport_with_store(server_io, task_store, async move {
            let _ = stop_rx.await;
        })
        .await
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
                "arguments": { "command": "demo-journal-task", "input": {} },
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
            if req["method"] == "tools/call" {
                let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap();
                assert_eq!(parsed["result"]["resultType"], "task", "{parsed}");
                assert!(parsed["result"]["taskId"].is_string(), "{parsed}");
            }
        }
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        journal_started.notified(),
    )
    .await
    .expect("journal append blocking worker must start");

    // Cancel stdio during the task's journal append and wait deterministically for BOTH
    // transport EOF and the task runner's terminal `TaskChange::Cancelled` write.
    let _ = stop_tx.send(());
    let mut eof_buf = String::new();
    let n = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        reader.read_line(&mut eof_buf),
    )
    .await
    .expect("transport EOF on shutdown")
    .unwrap();
    assert_eq!(n, 0);
    let mut serve_task = Box::pin(serve_task);
    tokio::time::timeout(std::time::Duration::from_secs(2), cancelled.notified())
        .await
        .expect("task runner must record terminal cancellation while journal append is blocked");
    // Bounded wait expecting timeout: gives `run(job, task_guard)` and `ServeScopeGuard::finish`
    // ample time to exit if the journal append's `store_blocking` worker did not retain the guard.
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), &mut serve_task)
            .await
            .is_err(),
        "stdio drain must stay open while journal append's store_blocking worker holds the lifecycle guard"
    );
    assert!(
        !journal_finished.load(std::sync::atomic::Ordering::SeqCst),
        "journal append must still be blocked"
    );

    journal_release.store(true, std::sync::atomic::Ordering::SeqCst);
    drop(w_half);
    drop(reader);
    tokio::time::timeout(std::time::Duration::from_secs(2), serve_task)
        .await
        .expect("stdio serve must complete once journal append finishes")
        .expect("join serve_task")
        .expect("clean shutdown");
    assert!(
        journal_finished.load(std::sync::atomic::Ordering::SeqCst),
        "journal append must have finished before stdio serve exited"
    );
}

/// A v8 plugin's gated `optional` task on a task store supplied after seal that keeps no input
/// (the stdio store seam): the server starts and serves it inline, reporting `task: "never"`,
/// where AFD would otherwise refuse to build it (D241, #4050).
#[tokio::test]
async fn stdio_on_a_store_that_keeps_no_input_serves_a_plugin_s_gated_task_inline() {
    struct EchoHandler;
    #[async_trait::async_trait]
    impl afd::CommandHandler for EchoHandler {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            afd::success(serde_json::json!({ "ok": true }))
        }
    }
    struct GatedPlugin;
    impl crate::plugins::CompiledPlugin for GatedPlugin {
        fn manifest(&self) -> &str {
            r#"manifest_version = 8
protocol = 1

[plugin]
id = "gated"
title = "Gated"
version = "1.0.0"
description = "A plugin whose gated command may run as a task."
kind = "compiled"
domains = ["gated"]

[[commands]]
name = "gated-run"
description = "Run once the person confirms."
effects = ["plugin-state"]
input_schema = { type = "object", properties = { space = { type = "string" } }, additionalProperties = false }
confirm_prompt = "Run it?"
task = "optional"
"#
        }

        fn commands(
            &self,
            _services: crate::plugins::Services,
        ) -> Result<Vec<crate::plugins::PluginCommand>, crate::plugins::PluginError> {
            Ok(vec![crate::plugins::PluginCommand::Handler {
                name: "gated-run".into(),
                handler: Arc::new(EchoHandler),
            }])
        }
    }
    /// The in-memory store, saying it keeps no input, as a `tasks` 1.0 store does.
    struct KeepsNoInput(afd::server::InMemoryTaskStore);
    #[async_trait::async_trait]
    impl afd::server::TaskStore for KeepsNoInput {
        fn keeps_input(&self) -> bool {
            false
        }
        async fn create(
            &self,
            record: afd::server::TaskRecord,
        ) -> Result<(), afd::server::TaskStoreError> {
            self.0.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &afd::server::TaskOwner,
        ) -> Result<Option<afd::server::TaskRecord>, afd::server::TaskStoreError> {
            self.0.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &afd::server::TaskOwner,
            change: afd::server::TaskChange,
        ) -> Result<(), afd::server::TaskStoreError> {
            self.0.update(id, owner, change).await
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &afd::server::TaskOwner,
            change: afd::server::TaskChange,
        ) -> Result<Option<bool>, afd::server::TaskStoreError> {
            self.0.apply_update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, afd::server::TaskStoreError> {
            self.0.expire(now).await
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let _ = crate::workspace::Workspace::init(dir.path(), Some("stdio-gated-task")).unwrap();
    let toml_path = dir.path().join("umbel.toml");
    let mut toml = std::fs::read_to_string(&toml_path).unwrap();
    toml.push_str(
        "\n[plugins]\nenabled = [\"gated\"]\n\n[plugins.gated]\nsource = \"compiled:gated\"\n",
    );
    std::fs::write(&toml_path, toml).unwrap();
    let ws = crate::workspace::Workspace::open(dir.path()).unwrap();
    let host = Arc::new(
        crate::HostBuilder::from_workspace(ws)
            .with_compiled(GatedPlugin)
            .seal()
            .unwrap(),
    );
    // Seal decided with the workspace's own store, which keeps input: the registry keeps the
    // manifest's task.
    assert_eq!(
        host.registry().get("gated-run").unwrap().task_support(),
        afd::TaskSupport::Optional
    );
    // An embedder's store on `mcp_server` gets the same: the server is built.
    host.mcp_server()
        .with_task_store(KeepsNoInput(afd::server::InMemoryTaskStore::new()))
        .validate()
        .unwrap();

    let (client_io, server_io) = tokio::io::duplex(16_384);
    let h = Arc::clone(&host);
    let serve_task = tokio::spawn(async move {
        h.serve_stdio_on_transport_with_store(
            server_io,
            KeepsNoInput(afd::server::InMemoryTaskStore::new()),
            std::future::pending(),
        )
        .await
    });
    let tasks_meta = serde_json::json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {
            "extensions": { "io.modelcontextprotocol/tasks": {} }
        }
    });
    let requests = [
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2026-07-28",
                "capabilities": { "extensions": { "io.modelcontextprotocol/tasks": {} } },
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        }),
        serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "afd-detail",
                "arguments": { "command": "gated-run" },
                "_meta": tasks_meta.clone()
            }
        }),
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": { "command": "gated-run", "input": {} },
                "_meta": tasks_meta
            }
        }),
    ];
    let (read_half, mut write_half) = tokio::io::split(client_io);
    let mut reader = tokio::io::BufReader::new(read_half);
    let mut responses: Vec<serde_json::Value> = Vec::new();
    for request in &requests {
        let mut line = serde_json::to_string(request).unwrap();
        line.push('\n');
        write_half.write_all(line.as_bytes()).await.unwrap();
        write_half.flush().await.unwrap();
        if request.get("id").is_some() {
            let mut response = String::new();
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                reader.read_line(&mut response),
            )
            .await
            .expect("the server answers: it started")
            .unwrap();
            responses.push(serde_json::from_str(&response).unwrap());
        }
    }
    drop(write_half);
    drop(reader);
    let served = tokio::time::timeout(std::time::Duration::from_secs(5), serve_task)
        .await
        .expect("the session ends when the client closes")
        .expect("join the session");
    assert!(served.is_ok(), "the server started and served: {served:?}");

    let detail = &responses[1];
    assert_eq!(
        detail["result"]["structuredContent"]["data"][0]["task"], "never",
        "{detail}"
    );
    let called = &responses[2];
    // Served inline, the gate asks for confirmation in the call's own answer,
    // as it does for a command declared `never`; no task is created.
    assert_eq!(called["result"]["resultType"], "complete", "{called}");
    assert_eq!(
        called["result"]["structuredContent"]["error"]["code"], "CONFIRMATION_REQUIRED",
        "{called}"
    );
}

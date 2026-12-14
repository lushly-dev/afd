//! Engine MCP Tasks support for `mail-sync` (step F8b; `tasks/spec.md`,
//! sections 8.1, 8.3, and 12.3 tests E-T1 to E-T6).

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use afd::{
    ApprovalPolicy, CommandContext, CommandDefinition, CommandHandler, CommandRegistry,
    CommandResult, ExposeOptions, TaskSupport, success,
};
use async_trait::async_trait;
use axum::body::Body;
use http_body_util::BodyExt;
use loam_mail::cli::{Local, Runner};
use loam_mail::engine::{Engine, Limits};
use loam_mail::home::Home;
use loam_mail::provider::imap::{Credentials, Endpoint, ICLOUD_NAMES, ImapConnector};
use loam_mail::provider::{
    Connector, Fetched, FlagsSeen, Listing, Opened, PartFetched, Provider, ProviderError,
    RemoteMailbox, Returned, Since,
};
use loam_mail::serve::{mcp_server, router};
use loam_mail::store::{AccountRow, HeaderSeen};
use loam_mail::sync::Options;
use loam_mail::work::Worker;
use serde_json::{Value, json};
use support::imap::{PASSWORD, Server, USER, message};
use tokio::sync::Notify;
use tower::ServiceExt;

const PORT: u16 = 4321;
const CLI_TOKEN: &str = "lmail_cli_test_f8b";
const GOOD_HOST: &str = "127.0.0.1:4321";

const META_INLINE: &str = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;
const META_TASKS: &str = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}}}"#;

/// Controls when a gated provider pauses on `headers()` calls so tests can
/// observe in-flight progress, cancel cleanly, or hit a short test budget.
struct Gate {
    /// Pause on the Nth `headers()` call (1-based) when `armed` is true.
    pause_on_call: usize,
    calls: AtomicUsize,
    armed: AtomicBool,
    reached: Notify,
    /// When the pausing call arrived, for tests that compare it with a deadline.
    reached_at: Mutex<Option<Instant>>,
    release: Notify,
    released: AtomicBool,
}

impl Gate {
    fn new(pause_on_call: usize) -> Arc<Self> {
        Arc::new(Self {
            pause_on_call,
            calls: AtomicUsize::new(0),
            armed: AtomicBool::new(false),
            reached: Notify::new(),
            reached_at: Mutex::new(None),
            release: Notify::new(),
            released: AtomicBool::new(false),
        })
    }

    fn arm(&self) {
        self.calls.store(0, Ordering::SeqCst);
        *self.reached_at.lock().unwrap() = None;
        self.released.store(false, Ordering::SeqCst);
        self.armed.store(true, Ordering::SeqCst);
    }

    fn disarm(&self) {
        self.armed.store(false, Ordering::SeqCst);
        self.release();
    }

    async fn wait_reached(&self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        // `reached_at` is stamped by the pausing call itself, after `calls`
        // counts it, so waiting on it also lets a caller read it at once.
        while self.reached_at.lock().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for provider call {}",
                self.pause_on_call
            );
            tokio::select! {
                () = self.reached.notified() => {}
                () = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
    }

    fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
        self.release.notify_waiters();
    }
}

struct GatedConnector {
    inner: ImapConnector,
    gate: Arc<Gate>,
}

#[async_trait]
impl Connector for GatedConnector {
    async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        let inner = self.inner.connect(account).await?;
        Ok(Box::new(GatedProvider {
            inner,
            gate: Arc::clone(&self.gate),
        }))
    }
}

struct GatedProvider {
    inner: Box<dyn Provider>,
    gate: Arc<Gate>,
}

#[async_trait]
impl Provider for GatedProvider {
    async fn mailboxes(&mut self) -> Result<Vec<RemoteMailbox>, ProviderError> {
        self.inner.mailboxes().await
    }

    async fn open(&mut self, mailbox: &str) -> Result<Opened, ProviderError> {
        self.inner.open(mailbox).await
    }

    async fn list(&mut self) -> Result<Listing, ProviderError> {
        self.inner.list().await
    }

    async fn changes(&mut self, cursor: &str) -> Result<Since, ProviderError> {
        self.inner.changes(cursor).await
    }

    async fn flags(&mut self) -> Result<Vec<FlagsSeen>, ProviderError> {
        self.inner.flags().await
    }

    async fn headers(&mut self, ids: &[String]) -> Result<Vec<HeaderSeen>, ProviderError> {
        if self.gate.armed.load(Ordering::SeqCst) {
            let n = self.gate.calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n == self.gate.pause_on_call {
                *self.gate.reached_at.lock().unwrap() = Some(Instant::now());
                self.gate.reached.notify_waiters();
                while !self.gate.released.load(Ordering::SeqCst) {
                    self.gate.release.notified().await;
                }
            }
        }
        self.inner.headers(ids).await
    }

    async fn messages(&mut self, ids: &[String]) -> Result<Vec<Fetched>, ProviderError> {
        self.inner.messages(ids).await
    }

    async fn structure(
        &mut self,
        id: &str,
    ) -> Result<Option<loam_mail::parts::Structure>, ProviderError> {
        self.inner.structure(id).await
    }

    async fn parts(
        &mut self,
        id: &str,
        places: &[String],
    ) -> Result<Vec<PartFetched>, ProviderError> {
        self.inner.parts(id, places).await
    }

    async fn returned(&mut self) -> Result<Returned, ProviderError> {
        self.inner.returned().await
    }

    async fn close(&mut self) {
        self.inner.close().await;
    }
}

fn gated_engine(
    home: &Home,
    port: u16,
    gate: Arc<Gate>,
    every: Duration,
    limits: Limits,
) -> Arc<Engine> {
    let endpoint = Endpoint {
        host: "127.0.0.1".to_string(),
        port,
        tls: false,
    };
    let imap = ImapConnector::new(endpoint, ICLOUD_NAMES, |_| {
        Ok(Credentials {
            user: USER.to_string(),
            password: PASSWORD.to_string(),
        })
    });
    let connector = GatedConnector { inner: imap, gate };
    let engine = Engine::new(Some(home.clone()))
        .with_connector(Arc::new(connector))
        .with_limits(limits)
        .with_sync_options(Options {
            header_batch: 1,
            body_batch: 1,
            backoff: Duration::ZERO,
            every,
            ..Options::default()
        });
    engine
        .with_store(|store| store.add_account("icloud", USER, 0).map(|_| ()))
        .unwrap();
    Arc::new(engine)
}

async fn approved(registry: &CommandRegistry, name: &str, input: Value) -> CommandResult<Value> {
    let local = Local(registry);
    let held = local.run(name, input.clone(), true, None).await;
    let token = held
        .error
        .as_ref()
        .and_then(|error| error.details.as_ref())
        .and_then(|details| details.get("approvalToken"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| panic!("{name} was not held: {held:?}"));
    local.run(name, input, true, Some(token)).await
}

async fn agent_token(registry: &CommandRegistry, name: &str) -> (String, String) {
    let made = approved(registry, "mail-token-create", json!({ "name": name })).await;
    assert!(made.success, "{made:?}");
    let data = made.data.unwrap();
    (
        data["token"].as_str().unwrap().to_string(),
        data["secret"].as_str().unwrap().to_string(),
    )
}

fn mcp_body(method: &str, params: Value, tasks: bool) -> Value {
    let mut params = params;
    let meta = if tasks { META_TASKS } else { META_INLINE };
    params["_meta"] = serde_json::from_str(meta).unwrap();
    json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })
}

async fn mcp_post(app: &axum::Router, token: &str, body: Value) -> (u16, Value) {
    let method = body["method"].as_str().unwrap_or_default().to_string();
    let mut builder = axum::http::Request::post("/mcp")
        .header("host", GOOD_HOST)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", &method);
    if let Some(name) = body["params"]["name"].as_str() {
        builder = builder.header("mcp-name", name.to_string());
    } else if let Some(task_id) = body["params"]["taskId"].as_str() {
        builder = builder.header("mcp-name", task_id.to_string());
    }
    let request = builder.body(Body::from(body.to_string())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let json = serde_json::from_str(&text).unwrap_or_else(|_| {
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .and_then(|data| serde_json::from_str(data).ok())
            .unwrap_or(Value::String(text.clone()))
    });
    (status, json)
}

async fn call_tool(
    app: &axum::Router,
    token: &str,
    name: &str,
    arguments: Value,
    tasks: bool,
) -> (u16, Value) {
    mcp_post(
        app,
        token,
        mcp_body(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
            tasks,
        ),
        // tasks already embedded in body
    )
    .await
}

async fn get_task(app: &axum::Router, token: &str, task_id: &str) -> (u16, Value) {
    mcp_post(
        app,
        token,
        mcp_body("tasks/get", json!({ "taskId": task_id }), true),
    )
    .await
}

async fn cancel_task(app: &axum::Router, token: &str, task_id: &str) -> (u16, Value) {
    mcp_post(
        app,
        token,
        mcp_body("tasks/cancel", json!({ "taskId": task_id }), true),
    )
    .await
}

async fn wait_status(
    app: &axum::Router,
    token: &str,
    what: &str,
    pred: impl Fn(&Value) -> bool,
) -> Value {
    let started = Instant::now();
    loop {
        let (status, body) = call_tool(app, token, "mail-status", json!({}), false).await;
        assert_eq!(status, 200, "{body}");
        let data = body["result"]["structuredContent"]["data"].clone();
        if pred(&data) {
            return data;
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "timed out waiting for {what}: {body}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_task(
    app: &axum::Router,
    token: &str,
    task_id: &str,
    what: &str,
    pred: impl Fn(&Value) -> bool,
) -> Value {
    let started = Instant::now();
    loop {
        let (status, body) = get_task(app, token, task_id).await;
        assert_eq!(status, 200, "{body}");
        let task = body["result"].clone();
        if pred(&task) {
            return task;
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "timed out waiting for {what}: {body}"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

/// E-T1: Over HTTP with an agent's token on MCP 2026-07-28 declaring the
/// extension, `mail-sync` becomes a task; its `statusMessage` holds ids and
/// counts only; it completes with the pass's outcome; without the extension it
/// answers at once as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t1_mail_sync_as_task_and_inline() {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add(
            "INBOX",
            message(1, "Secret Subject One", None, "first body"),
            &[],
        );
        world.add(
            "INBOX",
            message(2, "Secret Subject Two", None, "second body"),
            &[],
        );
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let gate = Gate::new(2);
    let engine = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate),
        Duration::from_secs(3600),
        Limits::default(),
    );
    let registry = loam_mail::registry(&engine).unwrap();
    let (_, token) = agent_token(&registry, "agent-e-t1").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();
    let worker = Worker::start(&engine);

    // Wait for the initial scheduled pass to finish.
    wait_status(&app, &token, "initial pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    // Add two new messages and arm the gate on the 2nd header batch so we can
    // observe in-flight task progress.
    {
        let mut world = imap.world();
        world.add(
            "INBOX",
            message(3, "Confidential Subject Three", None, "third"),
            &[],
        );
        world.add(
            "INBOX",
            message(4, "Confidential Subject Four", None, "fourth"),
            &[],
        );
    }
    gate.arm();

    // 1) With the tasks extension: mail-sync becomes a task.
    let (status, created) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    assert_eq!(created["result"]["resultType"], json!("task"), "{created}");
    let task_id = created["result"]["taskId"].as_str().unwrap().to_string();
    assert_eq!(created["result"]["pollIntervalMs"], json!(2_000));

    // Wait until batch 1 has completed and batch 2 is paused at the gate.
    gate.wait_reached().await;

    // Poll until statusMessage reflects account 1 counts (and contains no
    // subjects, names, or addresses).
    let working = wait_task(&app, &token, &task_id, "working progress", |task| {
        task["status"] == json!("working")
            && task["statusMessage"]
                .as_str()
                .is_some_and(|msg| msg.contains("account 1:") && msg.contains("headers"))
    })
    .await;
    let msg = working["statusMessage"].as_str().unwrap();
    assert!(!msg.contains("Confidential"), "leaked subject: {msg}");
    assert!(!msg.contains("INBOX"), "leaked mailbox name: {msg}");
    assert!(!msg.contains(USER), "leaked address: {msg}");

    // Release the gate and wait for completion.
    gate.release();
    let completed = wait_task(&app, &token, &task_id, "task completed", |task| {
        task["status"] == json!("completed")
    })
    .await;
    let result_data = &completed["result"]["structuredContent"]["data"];
    assert_eq!(result_data["work"], json!("sync"), "{completed}");
    assert_eq!(result_data["account"], json!(1), "{completed}");
    assert_eq!(result_data["finished"], json!(true), "{completed}");
    assert_eq!(
        result_data["outcome"]["accounts"][0]["account"],
        json!(1),
        "{completed}"
    );

    // 2) Without the tasks extension: answers at once inline as before.
    gate.disarm();
    let (status, inline) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), false).await;
    assert_eq!(status, 200, "{inline}");
    assert_ne!(
        inline["result"].get("resultType"),
        Some(&json!("task")),
        "{inline}"
    );
    assert!(inline["result"].get("taskId").is_none(), "{inline}");
    let inline_data = &inline["result"]["structuredContent"]["data"];
    assert_eq!(inline_data["work"], json!("sync"), "{inline}");
    assert!(inline_data.get("queued").is_some(), "{inline}");
    assert!(inline_data.get("running").is_some(), "{inline}");

    worker.stop().await;
}

/// Slow dummy command used to confirm inline calls still obey `Limits::call`.
struct SlowInline;

#[async_trait]
impl CommandHandler for SlowInline {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        tokio::time::sleep(Duration::from_secs(5)).await;
        success(json!({ "done": true }))
    }
}

/// E-T2: A task is not stopped at 60 seconds (here, the short inline call
/// timeout), and an inline call still is; with a short test budget, the wait
/// ends before it with `finished: false` while the pass goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t2_task_outlives_inline_timeout_and_ends_before_budget() {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add("INBOX", message(1, "One", None, "first"), &[]);
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let gate = Gate::new(2);
    // Inline call timeout is 200 ms; task run budget is 10 s (lead 1 s).
    let engine = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate),
        Duration::from_secs(3600),
        Limits {
            call: Duration::from_millis(200),
            task_run: Duration::from_secs(10),
            task_lead: Duration::from_secs(1),
            ..Limits::default()
        },
    );
    let registry = loam_mail::registry(&engine).unwrap();
    registry
        .register(
            CommandDefinition::new("mail-slow-test", "Slow test command", vec![], SlowInline)
                .with_expose(ExposeOptions::new().with_mcp(true)),
        )
        .unwrap();
    let (_, token) = agent_token(&registry, "agent-e-t2").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();
    let worker = Worker::start(&engine);

    // Wait for initial pass.
    wait_status(&app, &token, "initial pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    // 1) An inline call still times out at Limits::call (200 ms).
    let (status, timed_out) = call_tool(&app, &token, "mail-slow-test", json!({}), false).await;
    assert_eq!(status, 200, "{timed_out}");
    assert_eq!(
        timed_out["result"]["structuredContent"]["error"]["code"],
        json!("TIMEOUT"),
        "{timed_out}"
    );

    // 2) A mail-sync task running longer than Limits::call (500 ms > 200 ms) is
    // NOT stopped with TIMEOUT and completes cleanly.
    {
        let mut world = imap.world();
        world.add("INBOX", message(2, "Two", None, "second"), &[]);
        world.add("INBOX", message(3, "Three", None, "third"), &[]);
    }
    gate.arm();
    let (status, created) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    let task_id = created["result"]["taskId"].as_str().unwrap().to_string();
    gate.wait_reached().await;
    // Sleep well past the 200 ms inline call timeout.
    tokio::time::sleep(Duration::from_millis(450)).await;
    let (_, still) = get_task(&app, &token, &task_id).await;
    assert_eq!(
        still["result"]["status"],
        json!("working"),
        "task must not time out at inline call limit: {still}"
    );
    gate.release();
    let completed = wait_task(&app, &token, &task_id, "task completed", |task| {
        task["status"] == json!("completed")
    })
    .await;
    assert_eq!(
        completed["result"]["structuredContent"]["data"]["finished"],
        json!(true),
        "{completed}"
    );
    worker.stop().await;

    // 3) With a short test budget (task_run 4 s, task_lead 2 s -> wait ends at
    // 2 s), the task completes cleanly with `finished: false` while the pass
    // goes on (never TIMEOUT).
    let dir2 = tempfile::tempdir().unwrap();
    let home2 = Home::at(dir2.path().join("data"));
    let gate2 = Gate::new(2);
    let engine2 = gated_engine(
        &home2,
        imap.address.port(),
        Arc::clone(&gate2),
        Duration::from_secs(3600),
        Limits {
            call: Duration::from_secs(60),
            task_run: Duration::from_secs(4),
            task_lead: Duration::from_secs(2),
            ..Limits::default()
        },
    );
    let registry2 = loam_mail::registry(&engine2).unwrap();
    let (_, token2) = agent_token(&registry2, "agent-e-t2-budget").await;
    engine2.load_agent_tokens().unwrap();
    let app2 = router(&registry2, Arc::clone(&engine2), PORT, CLI_TOKEN).unwrap();
    let worker2 = Worker::start(&engine2);

    wait_status(&app2, &token2, "initial pass 2", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    {
        let mut world = imap.world();
        world.add("INBOX", message(4, "Four", None, "fourth"), &[]);
        world.add("INBOX", message(5, "Five", None, "fifth"), &[]);
    }
    gate2.arm();
    let (status, created2) =
        call_tool(&app2, &token2, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created2}");
    let task_id2 = created2["result"]["taskId"].as_str().unwrap().to_string();
    gate2.wait_reached().await;

    // Wait for the lead-time completion while the pass is still held at gate2.
    let early = wait_task(
        &app2,
        &token2,
        &task_id2,
        "budget lead completion",
        |task| task["status"] == json!("completed"),
    )
    .await;
    let sc = &early["result"]["structuredContent"];
    assert_eq!(sc["success"], json!(true), "must not be TIMEOUT: {early}");
    assert_eq!(sc["data"]["work"], json!("sync"), "{early}");
    assert_eq!(sc["data"]["account"], json!(1), "{early}");
    assert_eq!(sc["data"]["finished"], json!(false), "{early}");
    assert!(
        sc["data"]["counts"]["headers"].as_u64().unwrap_or(0) >= 1,
        "{early}"
    );
    let suggestion = sc["data"]["suggestion"].as_str().unwrap_or_default();
    assert!(
        suggestion.contains("mail-status"),
        "expected mail-status suggestion: {early}"
    );

    // The pass is STILL running and finishes once gate2 is released.
    let (_, st) = call_tool(&app2, &token2, "mail-status", json!({}), false).await;
    assert_eq!(
        st["result"]["structuredContent"]["data"]["work"]["sync"]["running"]["account"],
        json!(1),
        "pass must still be running after finished:false: {st}"
    );
    gate2.release();
    wait_status(&app2, &token2, "pass finishes after detach", |data| {
        data["work"]["sync"]["running"].is_null()
            && data["accounts"][0]["mailboxes"]
                .as_array()
                .is_some_and(|m| {
                    m.iter()
                        .map(|b| b["headers"].as_u64().unwrap_or(0))
                        .sum::<u64>()
                        == 5
                })
    })
    .await;

    worker2.stop().await;
}

/// E-T3: `tasks/cancel` stops a pass that serves it alone at its next step,
/// keeping what was fetched and leaving `everyAccountDueAt` unchanged; a pass
/// another task, a direct request, or the schedule waits on goes on, and only
/// the cancelled task ends `cancelled` with the appropriate `statusMessage`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t3_cancel_stops_alone_and_continues_when_shared() {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add("INBOX", message(1, "Initial", None, "zero"), &[]);
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let gate = Gate::new(2);
    let engine = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate),
        Duration::from_secs(3600),
        Limits::default(),
    );
    let registry = loam_mail::registry(&engine).unwrap();
    let (_, token) = agent_token(&registry, "agent-e-t3").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();
    let worker = Worker::start(&engine);

    let initial_status = wait_status(&app, &token, "initial pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;
    let due_before = initial_status["work"]["sync"]["everyAccountDueAt"]
        .as_i64()
        .unwrap();

    // --- Case 1: Task alone -> cancel stops the pass, keeps fetched mail,
    // leaves everyAccountDueAt unchanged, statusMessage says "the pass stopped".
    {
        let mut world = imap.world();
        world.add("INBOX", message(2, "Msg 2", None, "two"), &[]);
        world.add("INBOX", message(3, "Msg 3", None, "three"), &[]);
        world.add("INBOX", message(4, "Msg 4", None, "four"), &[]);
    }
    gate.arm();
    let (status, created) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    let solo_id = created["result"]["taskId"].as_str().unwrap().to_string();
    gate.wait_reached().await;

    let (status, _) = cancel_task(&app, &token, &solo_id).await;
    assert_eq!(status, 200);
    let cancelled = wait_task(&app, &token, &solo_id, "solo cancelled", |task| {
        task["status"] == json!("cancelled")
    })
    .await;
    assert_eq!(
        cancelled["statusMessage"],
        json!("account 1: cancelled; the pass stopped"),
        "{cancelled}"
    );
    gate.release();

    // Pass stops at its next step: what batch 1 & 2 fetched stays, batch 3 is not
    // fetched, and everyAccountDueAt is unchanged.
    let after_solo = wait_status(&app, &token, "solo pass stopped", |data| {
        data["work"]["sync"]["running"].is_null()
            && data["work"]["sync"]["last"]["outcome"]["stopped"] == json!(true)
    })
    .await;
    let headers_after_solo: u64 = after_solo["accounts"][0]["mailboxes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["headers"].as_u64().unwrap_or(0))
        .sum();
    assert!(
        (2..4).contains(&headers_after_solo),
        "expected partial fetch kept (2..4), got {headers_after_solo}: {after_solo}"
    );
    assert_eq!(
        after_solo["work"]["sync"]["everyAccountDueAt"]
            .as_i64()
            .unwrap(),
        due_before,
        "one-account stop must leave everyAccountDueAt unchanged"
    );

    // --- Case 2: Pass shared with a direct request (merged while queued) ->
    // cancel ends task with "the pass goes on for another request", and the pass
    // finishes all mail.
    {
        let mut world = imap.world();
        world.add("INBOX", message(5, "Msg 5", None, "five"), &[]);
        world.add("INBOX", message(6, "Msg 6", None, "six"), &[]);
    }
    let paused = engine.work().pause().expect("worker idle before case 2");
    let (status, created) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    let shared_direct_id = created["result"]["taskId"].as_str().unwrap().to_string();
    // Wait until the task handler has queued its request.
    wait_status(&app, &token, "case 2 task queued", |data| {
        !data["work"]["sync"]["queued"].is_null()
    })
    .await;

    // A direct mail-sync merges into the same queued pass.
    let (status, direct) =
        call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), false).await;
    assert_eq!(status, 200, "{direct}");
    assert_eq!(
        direct["result"]["structuredContent"]["data"]["work"],
        json!("sync")
    );
    gate.arm();
    drop(paused);
    gate.wait_reached().await;

    let (status, _) = cancel_task(&app, &token, &shared_direct_id).await;
    assert_eq!(status, 200);
    let cancelled = wait_task(
        &app,
        &token,
        &shared_direct_id,
        "shared direct cancelled",
        |task| task["status"] == json!("cancelled"),
    )
    .await;
    assert_eq!(
        cancelled["statusMessage"],
        json!("account 1: cancelled; the pass goes on for another request"),
        "{cancelled}"
    );
    gate.release();

    // The pass goes on and fetches all 6 messages.
    wait_status(&app, &token, "shared direct pass finished", |data| {
        data["work"]["sync"]["running"].is_null()
            && data["work"]["sync"]["queued"].is_null()
            && data["accounts"][0]["mailboxes"]
                .as_array()
                .is_some_and(|m| {
                    m.iter()
                        .map(|b| b["headers"].as_u64().unwrap_or(0))
                        .sum::<u64>()
                        == 6
                })
    })
    .await;

    // --- Case 3: Pass shared with a second task (merged while queued) ->
    // cancelling task 1 leaves the pass running and task 2 completes with
    // finished: true.
    {
        let mut world = imap.world();
        world.add("INBOX", message(7, "Msg 7", None, "seven"), &[]);
        world.add("INBOX", message(8, "Msg 8", None, "eight"), &[]);
    }
    let paused = engine.work().pause().expect("worker idle before case 3");
    let (status, c1) = call_tool(&app, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{c1}");
    let t1 = c1["result"]["taskId"].as_str().unwrap().to_string();
    wait_status(&app, &token, "t1 queued", |data| {
        data["work"]["sync"]["queued"]["account"] == json!(1)
    })
    .await;

    // Second task asks for all accounts so `queued.account` flips from `1` to
    // `null`, deterministically confirming both merged into the same queued pass.
    let (status, c2) = call_tool(&app, &token, "mail-sync", json!({}), true).await;
    assert_eq!(status, 200, "{c2}");
    let t2 = c2["result"]["taskId"].as_str().unwrap().to_string();
    wait_status(&app, &token, "t2 merged into queued pass", |data| {
        !data["work"]["sync"]["queued"].is_null()
            && data["work"]["sync"]["queued"]["account"].is_null()
    })
    .await;

    gate.arm();
    drop(paused);
    gate.wait_reached().await;

    let (status, _) = cancel_task(&app, &token, &t1).await;
    assert_eq!(status, 200);
    let c1_done = wait_task(&app, &token, &t1, "t1 cancelled", |task| {
        task["status"] == json!("cancelled")
    })
    .await;
    assert_eq!(
        c1_done["statusMessage"],
        json!("account 1: cancelled; the pass goes on for another request"),
        "{c1_done}"
    );

    gate.release();
    let c2_done = wait_task(&app, &token, &t2, "t2 completed", |task| {
        task["status"] == json!("completed")
    })
    .await;
    assert_eq!(
        c2_done["result"]["structuredContent"]["data"]["finished"],
        json!(true),
        "{c2_done}"
    );

    worker.stop().await;

    // --- Case 4: Pass is the scheduled pass (task queued when due) ->
    // cancelling the task leaves the scheduled pass running.
    let dir_sched = tempfile::tempdir().unwrap();
    let home_sched = Home::at(dir_sched.path().join("data"));
    let gate_sched = Gate::new(2);
    let engine_sched = gated_engine(
        &home_sched,
        imap.address.port(),
        Arc::clone(&gate_sched),
        Duration::from_secs(3600),
        Limits::default(),
    );
    let registry_sched = loam_mail::registry(&engine_sched).unwrap();
    let (_, token_sched) = agent_token(&registry_sched, "agent-e-t3-sched").await;
    engine_sched.load_agent_tokens().unwrap();
    let app_sched = router(&registry_sched, Arc::clone(&engine_sched), PORT, CLI_TOKEN).unwrap();
    let paused_sched = engine_sched.work().pause().expect("worker not yet started");
    let worker_sched = Worker::start(&engine_sched);

    let (status, c_sched) = call_tool(
        &app_sched,
        &token_sched,
        "mail-sync",
        json!({ "account": 1 }),
        true,
    )
    .await;
    assert_eq!(status, 200, "{c_sched}");
    let t_sched = c_sched["result"]["taskId"].as_str().unwrap().to_string();
    wait_status(&app_sched, &token_sched, "scheduled task queued", |data| {
        !data["work"]["sync"]["queued"].is_null()
    })
    .await;

    // Releasing the pause lets take() merge the due scheduled pass with t_sched.
    gate_sched.arm();
    drop(paused_sched);
    gate_sched.wait_reached().await;

    let (status, _) = cancel_task(&app_sched, &token_sched, &t_sched).await;
    assert_eq!(status, 200);
    let cancelled_sched = wait_task(
        &app_sched,
        &token_sched,
        &t_sched,
        "scheduled task cancelled",
        |task| task["status"] == json!("cancelled"),
    )
    .await;
    assert_eq!(
        cancelled_sched["statusMessage"],
        json!("account 1: cancelled; the pass goes on for another request"),
        "{cancelled_sched}"
    );
    gate_sched.release();

    // Scheduled pass finishes all 8 messages.
    wait_status(
        &app_sched,
        &token_sched,
        "scheduled pass finished",
        |data| {
            data["work"]["sync"]["running"].is_null()
                && !data["work"]["sync"]["last"].is_null()
                && data["work"]["sync"]["last"]["outcome"]
                    .get("stopped")
                    .is_none()
        },
    )
    .await;

    worker_sched.stop().await;
}

/// E-T4: A task started with token A is unknown to token B.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t4_task_owner_isolation_between_tokens() {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add("INBOX", message(1, "One", None, "first"), &[]);
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let gate = Gate::new(2);
    let engine = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate),
        Duration::from_secs(3600),
        Limits::default(),
    );
    let registry = loam_mail::registry(&engine).unwrap();
    let (_, token_a) = agent_token(&registry, "agent-a").await;
    let (_, token_b) = agent_token(&registry, "agent-b").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();
    let worker = Worker::start(&engine);

    wait_status(&app, &token_a, "initial pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    let (status, created) =
        call_tool(&app, &token_a, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    let task_id = created["result"]["taskId"].as_str().unwrap().to_string();

    // Token B gets -32602 on both tasks/get and tasks/cancel.
    let (status, get_b) = get_task(&app, &token_b, &task_id).await;
    assert_eq!(status, 200, "{get_b}");
    assert_eq!(get_b["error"]["code"], json!(-32602), "{get_b}");

    let (status, cancel_b) = cancel_task(&app, &token_b, &task_id).await;
    assert_eq!(status, 200, "{cancel_b}");
    assert_eq!(cancel_b["error"]["code"], json!(-32602), "{cancel_b}");

    // Token A still reads it to completion.
    let done = wait_task(&app, &token_a, &task_id, "token A reads own task", |task| {
        task["status"] == json!("completed")
    })
    .await;
    assert_eq!(done["status"], json!("completed"));

    worker.stop().await;
}

/// E-T5: The contract advertises `tasks` 1.0; only `mail-sync` declares task
/// support; a held command declared `optional` stops the build.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t5_profile_1_0_and_held_task_command_refused_at_build() {
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let engine = Arc::new(Engine::new(Some(home)));
    let registry = loam_mail::registry(&engine).unwrap();
    engine.open_store().unwrap();

    // Only mail-sync declares task support.
    let task_commands: Vec<String> = registry
        .list()
        .into_iter()
        .filter(|cmd| cmd.task.is_some_and(|t| t.allows_task()))
        .map(|cmd| cmd.name.clone())
        .collect();
    assert_eq!(task_commands, vec!["mail-sync".to_string()]);

    let (_, token) = agent_token(&registry, "agent-e-t5").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();

    // server/discover advertises tasks at 1.0.
    let (status, discover) =
        mcp_post(&app, &token, mcp_body("server/discover", json!({}), true)).await;
    assert_eq!(status, 200, "{discover}");
    assert_eq!(
        discover["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"]["version"],
        json!("1.0"),
        "{discover}"
    );
    assert!(
        discover["result"]["capabilities"]["extensions"]
            .get("io.modelcontextprotocol/tasks")
            .is_some(),
        "{discover}"
    );

    // A held command declared `TaskSupport::Optional` stops the server build
    // because profile 1.0 (`with_allow_input(false)`) refuses gated task commands.
    let bad_registry = Arc::new(CommandRegistry::new());
    bad_registry
        .register(
            CommandDefinition::new("mail-held-task", "Held task", vec![], SlowInline)
                .as_mutation()
                .with_approval(ApprovalPolicy::Required)
                .with_task(TaskSupport::Optional)
                .with_expose(ExposeOptions::new().with_mcp(true)),
        )
        .unwrap();
    let built = mcp_server(bad_registry, Arc::clone(&engine), engine.limits().call).validate();
    let err = built
        .expect_err("expected profile 1.0 server build to refuse a held task command")
        .to_string();
    assert!(
        err.contains("mail-held-task"),
        "expected error to name mail-held-task: {err}"
    );
    assert!(
        err.contains("with_allow_input") && err.contains("tasks.md"),
        "expected error to explain with_allow_input / tasks 1.0 reason: {err}"
    );
}

/// E-T6: After a restart mid-task (while the task is still `working`), the task
/// id is unknown (`-32602`) and `mail-status` still reports the work.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e_t6_after_restart_task_is_unknown_and_status_reports_work() {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add("INBOX", message(1, "One", None, "first"), &[]);
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let gate1 = Gate::new(2);
    let engine1 = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate1),
        Duration::from_secs(3600),
        Limits::default(),
    );
    let registry1 = loam_mail::registry(&engine1).unwrap();
    let (_, token) = agent_token(&registry1, "agent-e-t6").await;
    engine1.load_agent_tokens().unwrap();
    let app1 = router(&registry1, Arc::clone(&engine1), PORT, CLI_TOKEN).unwrap();
    let worker1 = Worker::start(&engine1);

    wait_status(&app1, &token, "initial pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    // Hold the pass at gate1 while the task is actively `working`, then restart.
    {
        let mut world = imap.world();
        world.add("INBOX", message(2, "Two", None, "second"), &[]);
        world.add("INBOX", message(3, "Three", None, "third"), &[]);
    }
    gate1.arm();
    let (status, created) =
        call_tool(&app1, &token, "mail-sync", json!({ "account": 1 }), true).await;
    assert_eq!(status, 200, "{created}");
    let task_id = created["result"]["taskId"].as_str().unwrap().to_string();
    gate1.wait_reached().await;
    let working = wait_task(
        &app1,
        &token,
        &task_id,
        "task working before restart",
        |task| task["status"] == json!("working"),
    )
    .await;
    assert_eq!(working["status"], json!("working"), "{working}");

    // Stop the first server mid-task and close its store synchronously before
    // restarting over the same Home, so the lock is released deterministically
    // without racing background task futures dropping their `Arc<Engine>`.
    worker1.stop().await;
    gate1.disarm();
    drop(app1);
    drop(registry1);
    engine1.close_store();
    drop(engine1);

    // Start a fresh server over the same Home (simulating restart).
    let endpoint = Endpoint {
        host: "127.0.0.1".to_string(),
        port: imap.address.port(),
        tls: false,
    };
    let imap2 = ImapConnector::new(endpoint, ICLOUD_NAMES, |_| {
        Ok(Credentials {
            user: USER.to_string(),
            password: PASSWORD.to_string(),
        })
    });
    let engine2 = Arc::new(
        Engine::new(Some(home))
            .with_connector(Arc::new(imap2))
            .with_sync_options(Options {
                backoff: Duration::ZERO,
                every: Duration::from_secs(3600),
                ..Options::default()
            }),
    );
    let registry2 = loam_mail::registry(&engine2).unwrap();
    engine2.open_store().unwrap();
    engine2.load_agent_tokens().unwrap();
    let app2 = router(&registry2, Arc::clone(&engine2), PORT, CLI_TOKEN).unwrap();
    let worker2 = Worker::start(&engine2);

    // The old task id is unknown (-32602) on the restarted server.
    let (status, missing) = get_task(&app2, &token, &task_id).await;
    assert_eq!(status, 200, "{missing}");
    assert_eq!(missing["error"]["code"], json!(-32602), "{missing}");

    // `mail-status` still reports the synced account and the server's work.
    let after = wait_status(&app2, &token, "status after restart", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;
    assert_eq!(after["accounts"][0]["account"], json!(1), "{after}");
    assert!(
        after["work"]["sync"]["everyAccountDueAt"]
            .as_i64()
            .is_some(),
        "{after}"
    );

    worker2.stop().await;
}

/// Multi-account (`account: null`) lead-time `finished: false` counts accumulate
/// completed accounts' headers and bodies alongside the active account.
///
/// The lead-time completion fires on the wall clock, a fixed wait after the
/// task is created, and a later task cannot join a running pass, so the test
/// cannot hold that deadline until the pass reaches its gate. An attempt in
/// which the gate was reached inside the wait proves the claim; one in which
/// it was not (a loaded machine) proves nothing, so it runs again with a
/// longer wait (#4954).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn multi_account_lead_time_counts_accumulate_across_accounts() {
    let mut slow = Vec::new();
    for wait in [2, 4, 8].map(Duration::from_secs) {
        match lead_time_counts_attempt(wait).await {
            Ok(()) => return,
            Err(why) => slow.push(why),
        }
    }
    panic!(
        "the pass never reached its gate inside the lead wait:\n{}",
        slow.join("\n")
    );
}

/// One attempt with a lead wait (`task_run - task_lead`) of `wait`: `Err`
/// when the gate was not reached inside it, so the counts prove nothing.
async fn lead_time_counts_attempt(wait: Duration) -> Result<(), String> {
    let imap = Server::start(true, true);
    {
        let mut world = imap.world();
        world.mailbox("INBOX", &[]);
        world.add("INBOX", message(1, "Initial", None, "zero"), &[]);
    }
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    // Pause on the 4th header fetch: account 1 fetches 2 new headers (calls 1 & 2),
    // account 2 fetches 1 header (call 3) and pauses on its 2nd (call 4).
    let gate = Gate::new(4);
    let engine = gated_engine(
        &home,
        imap.address.port(),
        Arc::clone(&gate),
        Duration::from_secs(3600),
        Limits {
            call: Duration::from_secs(60),
            task_run: wait + Duration::from_secs(2),
            task_lead: Duration::from_secs(2),
            ..Limits::default()
        },
    );
    // Add a second account sharing the scripted IMAP server.
    engine
        .with_store(|store| {
            store
                .add_account("icloud", "second@example.com", 0)
                .map(|_| ())
        })
        .unwrap();
    let registry = loam_mail::registry(&engine).unwrap();
    let (_, token) = agent_token(&registry, "agent-multi-counts").await;
    engine.load_agent_tokens().unwrap();
    let app = router(&registry, Arc::clone(&engine), PORT, CLI_TOKEN).unwrap();
    let worker = Worker::start(&engine);

    wait_status(&app, &token, "initial multi-account pass", |data| {
        !data["work"]["sync"]["last"].is_null() && data["work"]["sync"]["running"].is_null()
    })
    .await;

    {
        let mut world = imap.world();
        world.add("INBOX", message(2, "Two", None, "two"), &[]);
        world.add("INBOX", message(3, "Three", None, "three"), &[]);
    }
    gate.arm();
    // The server's deadline is taken after this, so it is no earlier than
    // `asked + wait`.
    let asked = Instant::now();
    let (status, created) = call_tool(&app, &token, "mail-sync", json!({}), true).await;
    assert_eq!(status, 200, "{created}");
    let task_id = created["result"]["taskId"].as_str().unwrap().to_string();
    gate.wait_reached().await;

    let early = wait_task(
        &app,
        &token,
        &task_id,
        "multi-account lead-time completion",
        |task| task["status"] == json!("completed"),
    )
    .await;
    let sc = &early["result"]["structuredContent"];
    assert_eq!(sc["data"]["finished"], json!(false), "{early}");
    // Account 2's first header is counted before its second fetch (call 4)
    // starts, so the counts hold it only when call 4 came before the deadline.
    let reached = gate.reached_at.lock().unwrap().expect("gate reached");
    if reached.duration_since(asked) >= wait {
        gate.release();
        worker.stop().await;
        return Err(format!(
            "wait {wait:?}: gate reached after {:?}",
            reached.duration_since(asked)
        ));
    }
    // Account 1 fetched 2 headers and account 2 fetched 1 header before pausing
    // at call 4, so cumulative headers must be at least 3 (not just account 2's 1).
    let (_, st) = call_tool(&app, &token, "mail-status", json!({}), false).await;
    let headers = sc["data"]["counts"]["headers"].as_u64().unwrap_or(0);
    assert!(
        headers >= 3,
        "expected cumulative headers >= 3 across both accounts, got {headers}: {early}\nstatus: {st}"
    );

    gate.release();
    worker.stop().await;
    Ok(())
}

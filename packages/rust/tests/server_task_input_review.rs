//! Review-regression, contract, registration, and store edge-case tests for Rust MCP Tasks
//! `input_required` (`spec/tasks.md`, "Asking a person in a task"; #2507 phase 3).
#![cfg(all(feature = "server", feature = "server-auth", feature = "approval"))]

mod common;

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use afd::server::auth::Authorization;
use afd::server::{
    ConfirmationMode, HttpOptions, HumanRelay, InMemoryTaskStore, McpServer, RelayCall,
    RelayOutcome, RelayPrompt, TaskChange, TaskOptions, TaskOwner, TaskRecord, TaskState,
    TaskStore, TaskStoreError, ToolStrategy, DEFAULT_TASK_FORM_TIMEOUT_MS, TASKS_EXTENSION_ID,
};
use afd::{
    create_approval_middleware, error_codes, failure, fixed_clock, success, Actor, ActorKind,
    ApprovalDecision, ApprovalMiddlewareOptions, ApprovalPolicy, ApprovalRelay,
    CommandConfirmationMode, CommandContext, CommandDefinition, CommandError, CommandHandler,
    CommandMiddleware, CommandParameter, CommandRegistry, CommandResult, Credentials, TaskSupport,
};
use async_trait::async_trait;
use common::auth::{authorization, ISSUER, NOW, RESOURCE};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Map, Value};
use tokio::sync::Notify;
use tower::ServiceExt;

const APPROVAL_SECRET: &str = "0123456789abcdef0123456789abcdef";
const PERSON_URL: &str = "https://approve.example.com/review/1";
const NOW_MS: i64 = NOW * 1000;

#[derive(Clone, Copy)]
struct Caps {
    tasks: bool,
    form: bool,
    url: bool,
}

impl Caps {
    const TASKS_ONLY: Self = Self {
        tasks: true,
        form: false,
        url: false,
    };
    const TASKS_FORM: Self = Self {
        tasks: true,
        form: true,
        url: false,
    };
    const TASKS_URL: Self = Self {
        tasks: true,
        form: false,
        url: true,
    };
}

fn meta_with(caps: Caps) -> Value {
    let mut meta: Value = serde_json::from_str(common::META).unwrap();
    let mut cc = Map::new();
    if caps.tasks {
        cc.insert("extensions".into(), json!({ TASKS_EXTENSION_ID: {} }));
    }
    if caps.form || caps.url {
        let mut elicit = Map::new();
        if caps.form {
            elicit.insert("form".into(), json!({}));
        }
        if caps.url {
            elicit.insert("url".into(), json!({}));
        }
        cc.insert("elicitation".into(), Value::Object(elicit));
    }
    if !cc.is_empty() {
        meta["io.modelcontextprotocol/clientCapabilities"] = Value::Object(cc);
    }
    meta
}

async fn send_http(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    method: &str,
    mut params: Value,
    caps: Caps,
    headers: &[(&str, &str)],
) -> Value {
    params["_meta"] = meta_with(caps);
    let name = params["name"]
        .as_str()
        .or(params["taskId"].as_str())
        .map(str::to_owned);
    let payload = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let mut builder = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", method);
    if let Some(name) = name {
        builder = builder.header("mcp-name", name);
    }
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let mut req = builder
        .body(Full::new(bytes::Bytes::from(payload.to_string())))
        .unwrap();
    if let Some((auth, creds)) = auth {
        auth.admit(req.extensions_mut(), creds);
    }
    let service = server.streamable_http_service(HttpOptions::default());
    let response = service.oneshot(req).await.unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    serde_json::from_str(&text).unwrap_or_else(|_| panic!("non-JSON HTTP response: {text}"))
}

fn identifying_hook(server: McpServer) -> McpServer {
    server.with_context_hook(|request, context| async move {
        let id = request.header("x-actor").unwrap_or("alice");
        Ok(context.with_actor(Actor::new(ActorKind::Agent).with_id(id)))
    })
}

fn exposed(mut command: CommandDefinition) -> CommandDefinition {
    command.expose.mcp = true;
    command
}

async fn poll_until<F, Fut>(mut poll: F, predicate: impl Fn(&Value) -> bool) -> Value
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Value>,
{
    for _ in 0..500 {
        let value = poll().await;
        if predicate(&value) {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let last = poll().await;
    panic!("timed out waiting for task condition; last response: {last}");
}

async fn wait_question(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    id: &str,
    caps: Caps,
    skip_key: Option<&str>,
) -> String {
    let body = poll_until(
        || async {
            send_http(
                server,
                auth.as_ref().map(|(a, c)| (*a, c.clone())),
                "tasks/get",
                json!({ "taskId": id }),
                caps,
                &[("x-actor", "alice")],
            )
            .await
        },
        |v| {
            v["result"]["status"] == "input_required"
                && v["result"]["inputRequests"]
                    .as_object()
                    .and_then(|m| m.keys().next())
                    .is_some_and(|k| skip_key != Some(k.as_str()))
        },
    )
    .await;
    body["result"]["inputRequests"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone()
}

async fn wait_terminal(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    id: &str,
    caps: Caps,
) -> Value {
    poll_until(
        || async {
            send_http(
                server,
                auth.as_ref().map(|(a, c)| (*a, c.clone())),
                "tasks/get",
                json!({ "taskId": id }),
                caps,
                &[("x-actor", "alice")],
            )
            .await
        },
        |v| {
            matches!(
                v["result"]["status"].as_str(),
                Some("completed" | "failed" | "cancelled")
            )
        },
    )
    .await
}

struct CountHandler(Arc<AtomicUsize>);

#[async_trait]
impl CommandHandler for CountHandler {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        success(json!({ "input": input }))
    }
}

/// A store that keeps its records in memory and says whether it keeps a task's input as told:
/// `keeps: false` is a `tasks` 1.0 store, such as Umbel's, that leaves `keeps_input` at its
/// default. It records every change it is sent.
struct SayingStore {
    inner: InMemoryTaskStore,
    keeps: bool,
    changes: Mutex<Vec<TaskChange>>,
}

impl SayingStore {
    fn one_zero() -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryTaskStore::new(),
            keeps: false,
            changes: Mutex::new(Vec::new()),
        })
    }

    fn keeping() -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryTaskStore::new(),
            keeps: true,
            changes: Mutex::new(Vec::new()),
        })
    }

    fn saw_handler_started(&self) -> bool {
        self.changes
            .lock()
            .unwrap()
            .iter()
            .any(|change| matches!(change, TaskChange::HandlerStarted { .. }))
    }
}

#[async_trait]
impl TaskStore for SayingStore {
    fn keeps_input(&self) -> bool {
        self.keeps
    }
    async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
        self.inner.create(record).await
    }
    async fn get(&self, id: &str, owner: &TaskOwner) -> Result<Option<TaskRecord>, TaskStoreError> {
        self.inner.get(id, owner).await
    }
    async fn update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<(), TaskStoreError> {
        self.changes.lock().unwrap().push(change.clone());
        self.inner.update(id, owner, change).await
    }
    async fn apply_update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<Option<bool>, TaskStoreError> {
        self.changes.lock().unwrap().push(change.clone());
        self.inner.apply_update(id, owner, change).await
    }
    async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
        self.inner.expire(now).await
    }
}

/// A registry holding one gated task command (`confirm_prompt`), registered with the registry's
/// defaults.
fn gated_registry(runs: &Arc<AtomicUsize>) -> Arc<CommandRegistry> {
    let reg = Arc::new(CommandRegistry::new());
    reg.register(exposed(
        CommandDefinition::new("job-gated", "Gated", vec![], CountHandler(Arc::clone(runs)))
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg
}

/// A registry holding one ungated task command.
fn plain_registry(runs: &Arc<AtomicUsize>) -> Arc<CommandRegistry> {
    let reg = Arc::new(CommandRegistry::new());
    reg.register(exposed(
        CommandDefinition::new("job-plain", "Plain", vec![], CountHandler(Arc::clone(runs)))
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg
}

fn hooked(reg: Arc<CommandRegistry>, options: TaskOptions) -> McpServer {
    identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_task_options(options.with_callers_identified_by_hook()),
    )
}

#[tokio::test]
async fn registration_accepts_gated_task_commands_when_the_server_asks() {
    let runs = Arc::new(AtomicUsize::new(0));

    // The registry accepts a gated task command by default; `set_allow_task_input(false)` is an
    // explicit refusal at registration.
    assert!(CommandRegistry::new().allow_task_input());
    let refusing = CommandRegistry::new();
    refusing.set_allow_task_input(false);
    let err = refusing
        .register(exposed(
            CommandDefinition::new(
                "job-gated",
                "Gated",
                vec![],
                CountHandler(Arc::clone(&runs)),
            )
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
        ))
        .unwrap_err();
    assert!(err.to_string().contains("confirm_prompt"), "{err}");

    // Accepted: no store (the default in-memory store keeps a task's input), a store that says it
    // keeps a task's input, and a 1.0 store the host vouches for with `with_allow_input(true)`.
    hooked(gated_registry(&runs), TaskOptions::new())
        .validate()
        .unwrap();
    hooked(gated_registry(&runs), TaskOptions::new())
        .with_task_store(SayingStore::keeping())
        .validate()
        .unwrap();
    hooked(
        gated_registry(&runs),
        TaskOptions::new().with_allow_input(true),
    )
    .with_task_store(SayingStore::one_zero())
    .validate()
    .unwrap();
    // The order of `with_task_store` and `with_task_options` does not matter.
    identifying_hook(
        McpServer::new(gated_registry(&runs), "srv", "1.0.0")
            .with_task_store(SayingStore::one_zero())
            .with_task_options(
                TaskOptions::new()
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    )
    .validate()
    .unwrap();

    // Refused: a 1.0 store with the option unset, and any store with `with_allow_input(false)`.
    let err = hooked(gated_registry(&runs), TaskOptions::new())
        .with_task_store(SayingStore::one_zero())
        .validate()
        .unwrap_err()
        .to_string();
    assert!(err.contains("job-gated"), "{err}");
    assert!(err.contains("confirm_prompt"), "{err}");
    assert!(err.contains("TaskStore::keeps_input"), "{err}");
    assert!(err.contains("with_allow_input(true)"), "{err}");
    assert!(hooked(
        gated_registry(&runs),
        TaskOptions::new().with_allow_input(false)
    )
    .validate()
    .is_err());
    assert!(hooked(
        gated_registry(&runs),
        TaskOptions::new().with_allow_input(false)
    )
    .with_task_store(SayingStore::keeping())
    .validate()
    .is_err());

    // A command listed in `ApprovalMiddlewareOptions::new` is gated too.
    let reg_listed = Arc::new(CommandRegistry::new());
    let gated_def = CommandDefinition::new(
        "job-listed",
        "Listed",
        vec![],
        CountHandler(Arc::clone(&runs)),
    )
    .with_approval(ApprovalPolicy::Required);
    let opts = ApprovalMiddlewareOptions::new(APPROVAL_SECRET, [&gated_def]);
    reg_listed.add_middleware(create_approval_middleware(opts).unwrap());
    reg_listed
        .register(exposed(
            CommandDefinition::new(
                "job-listed",
                "Listed",
                vec![],
                CountHandler(Arc::clone(&runs)),
            )
            .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let listed_err = hooked(Arc::clone(&reg_listed), TaskOptions::new())
        .with_task_store(SayingStore::one_zero())
        .validate()
        .unwrap_err();
    assert!(
        listed_err.to_string().contains("job-listed"),
        "{listed_err}"
    );
    hooked(reg_listed, TaskOptions::new()).validate().unwrap();
}

/// The `tasks` entry of `_meta["dev.afd/contract"]` a server advertises on `server/discover`.
async fn advertised_tasks(server: &McpServer) -> Value {
    let disc = send_http(
        server,
        None,
        "server/discover",
        json!({}),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        disc["result"]["capabilities"]["extensions"][TASKS_EXTENSION_ID],
        json!({})
    );
    disc["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"].clone()
}

#[tokio::test]
async fn advertises_tasks_at_1_1_when_the_server_asks_and_at_1_0_when_it_does_not() {
    assert!(afd::RUST_SUPPORTED_PROFILES.contains(&("tasks", "1.1")));
    let runs = Arc::new(AtomicUsize::new(0));
    let one_one = json!({ "version": "1.1" });
    let one_zero = json!({ "version": "1.0" });

    // Asks: the default store, a keeping store, and a 1.0 store with `with_allow_input(true)`.
    assert_eq!(
        advertised_tasks(&hooked(gated_registry(&runs), TaskOptions::new())).await,
        one_one
    );
    assert_eq!(
        advertised_tasks(&hooked(plain_registry(&runs), TaskOptions::new())).await,
        one_one
    );
    assert_eq!(
        advertised_tasks(
            &hooked(plain_registry(&runs), TaskOptions::new())
                .with_task_store(SayingStore::keeping())
        )
        .await,
        one_one
    );
    assert_eq!(
        advertised_tasks(
            &hooked(
                gated_registry(&runs),
                TaskOptions::new().with_allow_input(true)
            )
            .with_task_store(SayingStore::one_zero())
        )
        .await,
        one_one
    );

    // Does not ask: a 1.0 store with the option unset, and `with_allow_input(false)`.
    assert_eq!(
        advertised_tasks(
            &hooked(plain_registry(&runs), TaskOptions::new())
                .with_task_store(SayingStore::one_zero())
        )
        .await,
        one_zero
    );
    assert_eq!(
        advertised_tasks(&hooked(
            plain_registry(&runs),
            TaskOptions::new().with_allow_input(false)
        ))
        .await,
        one_zero
    );
}

#[tokio::test]
async fn sends_a_1_0_store_no_input_changes_when_the_option_is_unset() {
    let runs = Arc::new(AtomicUsize::new(0));
    let run_task = |store: Arc<SayingStore>, options: TaskOptions| {
        let server = hooked(plain_registry(&runs), options).with_task_store(store);
        async move {
            let created = send_http(
                &server,
                None,
                "tools/call",
                json!({ "name": "job-plain", "arguments": {} }),
                Caps::TASKS_FORM,
                &[("x-actor", "alice")],
            )
            .await;
            let id = created["result"]["taskId"].as_str().unwrap().to_owned();
            let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
            assert_eq!(done["result"]["status"], "completed", "{done}");
        }
    };

    // A 1.0 store with the option unset is sent no `HandlerStarted` (nor any input change).
    let one_zero = SayingStore::one_zero();
    run_task(Arc::clone(&one_zero), TaskOptions::new()).await;
    let changes = one_zero.changes.lock().unwrap().clone();
    assert!(
        !changes.is_empty(),
        "the task's own changes reach the store"
    );
    assert!(
        changes.iter().all(|change| !matches!(
            change,
            TaskChange::HandlerStarted { .. }
                | TaskChange::InputRequested { .. }
                | TaskChange::InputAnswered { .. }
        )),
        "a 1.0 store was sent an input change"
    );

    // The same store with `with_allow_input(true)`, and a keeping store unset, are sent it.
    let vouched = SayingStore::one_zero();
    run_task(
        Arc::clone(&vouched),
        TaskOptions::new().with_allow_input(true),
    )
    .await;
    assert!(vouched.saw_handler_started());
    let keeping = SayingStore::keeping();
    run_task(Arc::clone(&keeping), TaskOptions::new()).await;
    assert!(keeping.saw_handler_started());
    assert_eq!(runs.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn approval_form_wait_capped_at_ten_minutes_even_with_thirty_minute_ttl() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_ttl_ms(30 * 60_000)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-app", "App", vec![], CountHandler(Arc::clone(&runs)))
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(60 * 60_000)
                    .with_ttl_ms(60 * 60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let created = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-app", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let id = created["result"]["taskId"].as_str().unwrap().to_owned();
    wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;

    // 10-minute cap fires well before the 30-minute approval token TTL.
    clock.advance(DEFAULT_TASK_FORM_TIMEOUT_MS as i64 + 1);
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::APPROVAL_REQUIRED);
    assert_eq!(err["details"]["reason"], "unanswered");
    assert_eq!(err["retryable"], false);
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn reasks_approval_when_reconfirmation_waits_past_ten_minute_approval_cap() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);

    // Outer middleware advances clock by 5 minutes after confirmation, before approval runs.
    let delay_clock = clock.clone();
    let delay_mw: CommandMiddleware = Arc::new(move |_cmd, _input, ctx, next| {
        let clock = delay_clock.clone();
        Box::pin(async move {
            clock.advance(5 * 60_000);
            next(ctx).await
        })
    });
    reg.add_middleware(delay_mw);

    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_ttl_ms(30 * 60_000)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-both", "Both", vec![], CountHandler(Arc::clone(&runs)))
            .with_confirm_prompt("Confirm?")
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(60 * 60_000)
                    .with_ttl_ms(60 * 60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );

    let created = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-both", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let id = created["result"]["taskId"].as_str().unwrap().to_owned();

    // Q1: Confirm at T=0 (valid until T=10m).
    let k_c1 = wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    assert!(k_c1.starts_with("confirm-"));
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k_c1: { "action": "accept", "content": { "confirm": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    // Q2: Middleware advanced to T=5m; approval asked at T=5m (10m cap at T=15m).
    let k_a1 = wait_question(&server, None, &id, Caps::TASKS_FORM, Some(&k_c1)).await;
    assert!(k_a1.starts_with("approval-"));
    // Advance to T=11m (confirmation expired, approval still valid) and answer approval.
    clock.advance(6 * 60_000);
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k_a1: { "action": "accept", "content": { "approve": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    // Q3: Re-confirmation asked at T=11m under a new confirm-* key.
    let k_c2 = wait_question(&server, None, &id, Caps::TASKS_FORM, Some(&k_a1)).await;
    assert!(k_c2.starts_with("confirm-"));
    assert_ne!(k_c1, k_c2);
    // Wait 5 minutes (T=16m, past approval's T=15m 10m cap) before answering re-confirmation.
    clock.advance(5 * 60_000);
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k_c2: { "action": "accept", "content": { "confirm": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    // Q4: Approval's 10m cap passed during re-confirmation -> re-asks approval under new key!
    let k_a2 = wait_question(&server, None, &id, Caps::TASKS_FORM, Some(&k_c2)).await;
    assert!(k_a2.starts_with("approval-"));
    assert_ne!(k_a1, k_a2);
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k_a2: { "action": "accept", "content": { "approve": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "completed");
    assert_eq!(
        done["result"]["result"]["structuredContent"]["success"],
        true
    );
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn approval_unanswered_not_timeout_when_max_run_ms_expires_during_approval_wait() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_ttl_ms(60_000)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-app", "App", vec![], CountHandler(Arc::clone(&runs)))
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(5_000)
                    .with_ttl_ms(60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let created = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-app", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let id = created["result"]["taskId"].as_str().unwrap().to_owned();
    wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    clock.advance(6_000);
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::APPROVAL_REQUIRED);
    assert_eq!(err["details"]["reason"], "unanswered");
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn same_url_relay_pending_token_expiry_and_approved_context_timeout() {
    struct ControlledRelay {
        clock: afd::ManualClock,
        resumes: AtomicUsize,
        mode: &'static str,
        paused: Arc<Notify>,
    }

    #[async_trait]
    impl HumanRelay for ControlledRelay {
        async fn begin(&self, _call: &RelayCall) -> Result<RelayPrompt, CommandError> {
            Ok(RelayPrompt::new(PERSON_URL, "Decide", "s-1"))
        }
        async fn resume(&self, _state: &str, _call: &RelayCall) -> RelayOutcome {
            let n = self.resumes.fetch_add(1, Ordering::SeqCst) + 1;
            match self.mode {
                "token-expire" => {
                    if n == 1 {
                        // Advance past token expiry before the next poll.
                        self.clock.advance(10_000);
                    }
                    RelayOutcome::Pending(RelayPrompt::new(PERSON_URL, "Wait", "s-2"))
                }
                "approved-ctx-timeout" => {
                    if n == 1 {
                        RelayOutcome::Pending(RelayPrompt::new(PERSON_URL, "Wait", "s-2"))
                    } else {
                        RelayOutcome::Approved {
                            decision_id: "dec-slow".into(),
                        }
                    }
                }
                _ => RelayOutcome::Declined,
            }
        }
        async fn approved_context(&self, _id: &str, _call: &RelayCall) -> Map<String, Value> {
            if self.mode == "approved-ctx-timeout" {
                self.clock.advance(20_000);
                self.paused.notified().await;
            }
            Map::new()
        }
    }

    // Part A: Token expiry during same-URL Pending wait does not call resume a second time.
    let clock_a = fixed_clock(NOW_MS);
    let relay_a = Arc::new(ControlledRelay {
        clock: clock_a.clone(),
        resumes: AtomicUsize::new(0),
        mode: "token-expire",
        paused: Arc::new(Notify::new()),
    });
    struct ArcRelay(Arc<ControlledRelay>);
    #[async_trait]
    impl HumanRelay for ArcRelay {
        async fn begin(&self, call: &RelayCall) -> Result<RelayPrompt, CommandError> {
            self.0.begin(call).await
        }
        async fn resume(&self, state: &str, call: &RelayCall) -> RelayOutcome {
            self.0.resume(state, call).await
        }
        async fn approved_context(&self, id: &str, call: &RelayCall) -> Map<String, Value> {
            self.0.approved_context(id, call).await
        }
    }
    let reg_a = Arc::new(CommandRegistry::new());
    reg_a.set_allow_task_input(true);
    reg_a
        .register(exposed(
            CommandDefinition::new(
                "job-r",
                "Relay",
                vec![],
                CountHandler(Arc::new(AtomicUsize::new(0))),
            )
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let auth = authorization();
    let srv_a = McpServer::new(reg_a, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_human_relay(ArcRelay(Arc::clone(&relay_a)))
        .with_clock(clock_a.clone())
        .with_task_options(
            TaskOptions::new()
                .with_max_run_ms(60_000)
                .with_ttl_ms(60_000)
                .with_check_interval_ms(2)
                .with_allow_input(true),
        );
    let short = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 5);
    let long = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300);
    let id_a = send_http(
        &srv_a,
        Some((&auth, short)),
        "tools/call",
        json!({ "name": "job-r", "arguments": {} }),
        Caps::TASKS_URL,
        &[],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let k_a = wait_question(
        &srv_a,
        Some((&auth, long.clone())),
        &id_a,
        Caps::TASKS_URL,
        None,
    )
    .await;
    send_http(
        &srv_a,
        Some((&auth, long.clone())),
        "tasks/update",
        json!({ "taskId": id_a, "inputResponses": { &k_a: { "action": "accept" } } }),
        Caps::TASKS_URL,
        &[],
    )
    .await;
    let done_a = wait_terminal(&srv_a, Some((&auth, long.clone())), &id_a, Caps::TASKS_URL).await;
    assert_eq!(
        done_a["result"]["result"]["structuredContent"]["error"]["code"],
        error_codes::TASK_TOKEN_EXPIRED
    );
    assert_eq!(relay_a.resumes.load(Ordering::SeqCst), 1);

    // Part B: Run timeout during `approved_context` after same-URL Pending returns TIMEOUT (not unanswered).
    let clock_b = fixed_clock(NOW_MS);
    let relay_b = Arc::new(ControlledRelay {
        clock: clock_b.clone(),
        resumes: AtomicUsize::new(0),
        mode: "approved-ctx-timeout",
        paused: Arc::new(Notify::new()),
    });
    let reg_b = Arc::new(CommandRegistry::new());
    reg_b.set_allow_task_input(true);
    reg_b
        .register(exposed(
            CommandDefinition::new(
                "job-r",
                "Relay",
                vec![],
                CountHandler(Arc::new(AtomicUsize::new(0))),
            )
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let srv_b = identifying_hook(
        McpServer::new(reg_b, "srv", "1.0.0")
            .with_human_relay(ArcRelay(Arc::clone(&relay_b)))
            .with_clock(clock_b)
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(10_000)
                    .with_ttl_ms(60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id_b = send_http(
        &srv_b,
        None,
        "tools/call",
        json!({ "name": "job-r", "arguments": {} }),
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let k_b = wait_question(&srv_b, None, &id_b, Caps::TASKS_URL, None).await;
    send_http(
        &srv_b,
        None,
        "tasks/update",
        json!({ "taskId": id_b, "inputResponses": { &k_b: { "action": "accept" } } }),
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await;
    let done_b = wait_terminal(&srv_b, None, &id_b, Caps::TASKS_URL).await;
    assert_eq!(
        done_b["result"]["result"]["structuredContent"]["error"]["code"],
        error_codes::TIMEOUT
    );
}

#[tokio::test]
async fn store_errors_on_handler_started_and_input_requested_fail_with_32603() {
    struct FailOnStore {
        inner: InMemoryTaskStore,
        fail_kind: &'static str,
    }
    #[async_trait]
    impl TaskStore for FailOnStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            self.apply_update(id, owner, change).await.map(|_| ())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            if self.fail_kind == "handler_started"
                && matches!(change, TaskChange::HandlerStarted { .. })
            {
                return Err(TaskStoreError::Unavailable("boom".into()));
            }
            if self.fail_kind == "input_requested"
                && matches!(change, TaskChange::InputRequested { .. })
            {
                return Err(TaskStoreError::Unavailable("boom".into()));
            }
            self.inner.apply_update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    for kind in ["handler_started", "input_requested"] {
        let clock = fixed_clock(NOW_MS);
        let runs = Arc::new(AtomicUsize::new(0));
        let reg = Arc::new(CommandRegistry::new());
        reg.set_allow_task_input(true);
        let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
            .with_relay(ApprovalRelay::McpElicitation)
            .with_clock(clock.clone());
        reg.add_middleware(create_approval_middleware(opts).unwrap());
        let cmd = if kind == "input_requested" {
            CommandDefinition::new("job-err", "Err", vec![], CountHandler(Arc::clone(&runs)))
                .with_approval(ApprovalPolicy::Required)
                .with_task(TaskSupport::Optional)
        } else {
            CommandDefinition::new("job-err", "Err", vec![], CountHandler(Arc::clone(&runs)))
                .with_task(TaskSupport::Optional)
        };
        reg.register(exposed(cmd)).unwrap();
        let store = Arc::new(FailOnStore {
            inner: InMemoryTaskStore::new(),
            fail_kind: kind,
        });
        let server = identifying_hook(
            McpServer::new(reg, "srv", "1.0.0")
                .with_task_store(store)
                .with_clock(clock)
                .with_task_options(
                    TaskOptions::new()
                        .with_check_interval_ms(2)
                        .with_callers_identified_by_hook()
                        .with_allow_input(true),
                ),
        );
        let id = send_http(
            &server,
            None,
            "tools/call",
            json!({ "name": "job-err", "arguments": {} }),
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await["result"]["taskId"]
            .as_str()
            .unwrap()
            .to_owned();
        let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
        assert_eq!(done["result"]["status"], "failed", "kind={kind}: {done}");
        assert_eq!(
            done["result"]["error"]["code"], -32603,
            "kind={kind}: {done}"
        );
        assert_eq!(runs.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn ungated_task_omits_input_snapshot_and_allow_input_false_preserves_progress() {
    struct ProgressCmd(Arc<Notify>);
    #[async_trait]
    impl CommandHandler for ProgressCmd {
        async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
            let recorded = self.0.notified();
            tokio::pin!(recorded);
            recorded.as_mut().enable();
            context.report_progress("step 2 of 2");
            recorded.await;
            success(json!({ "ok": true }))
        }
    }

    struct InspectStore {
        inner: InMemoryTaskStore,
        saw_handler_started: AtomicBool,
        first_snapshot: Mutex<Option<Option<Value>>>,
        progress_recorded: Arc<Notify>,
    }
    #[async_trait]
    impl TaskStore for InspectStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            *self.first_snapshot.lock().unwrap() = Some(record.input_snapshot.clone());
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            self.apply_update(id, owner, change).await.map(|_| ())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            if matches!(change, TaskChange::HandlerStarted { .. }) {
                self.saw_handler_started.store(true, Ordering::SeqCst);
            }
            let is_progress = matches!(change, TaskChange::Progress { .. });
            let out = self.inner.apply_update(id, owner, change).await;
            if is_progress {
                self.progress_recorded.notify_waiters();
            }
            out
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    // 1. allow_input: true on ungated task omits input_snapshot.
    let progress1 = Arc::new(Notify::new());
    let reg1 = Arc::new(CommandRegistry::new());
    reg1.register(exposed(
        CommandDefinition::new(
            "job-plain",
            "Plain",
            vec![],
            ProgressCmd(Arc::clone(&progress1)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store1 = Arc::new(InspectStore {
        inner: InMemoryTaskStore::new(),
        saw_handler_started: AtomicBool::new(false),
        first_snapshot: Mutex::new(None),
        progress_recorded: progress1,
    });
    let srv1 = identifying_hook(
        McpServer::new(reg1, "srv", "1.0.0")
            .with_task_store(Arc::clone(&store1))
            .with_clock(fixed_clock(NOW_MS))
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id1 = send_http(
        &srv1,
        None,
        "tools/call",
        json!({ "name": "job-plain", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_terminal(&srv1, None, &id1, Caps::TASKS_FORM).await;
    assert_eq!(*store1.first_snapshot.lock().unwrap(), Some(None));
    assert!(store1.saw_handler_started.load(Ordering::SeqCst));

    // 2. allow_input: false never emits HandlerStarted and preserves last progress statusMessage.
    let progress2 = Arc::new(Notify::new());
    let reg2 = Arc::new(CommandRegistry::new());
    reg2.register(exposed(
        CommandDefinition::new(
            "job-plain",
            "Plain",
            vec![],
            ProgressCmd(Arc::clone(&progress2)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store2 = Arc::new(InspectStore {
        inner: InMemoryTaskStore::new(),
        saw_handler_started: AtomicBool::new(false),
        first_snapshot: Mutex::new(None),
        progress_recorded: progress2,
    });
    let srv2 = identifying_hook(
        McpServer::new(reg2, "srv", "1.0.0")
            .with_task_store(Arc::clone(&store2))
            .with_clock(fixed_clock(NOW_MS))
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook(),
            ),
    );
    let id2 = send_http(
        &srv2,
        None,
        "tools/call",
        json!({ "name": "job-plain", "arguments": {} }),
        Caps::TASKS_ONLY,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done2 = wait_terminal(&srv2, None, &id2, Caps::TASKS_ONLY).await;
    assert!(!store2.saw_handler_started.load(Ordering::SeqCst));
    assert_eq!(done2["result"]["statusMessage"], "step 2 of 2");
}

#[tokio::test]
async fn nested_handler_approval_token_stripped_and_missing_command_is_32602() {
    struct NestedToken;
    #[async_trait]
    impl CommandHandler for NestedToken {
        async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
            failure(
                CommandError::new(
                    error_codes::APPROVAL_REQUIRED,
                    "Inner command needs approval",
                )
                .with_details(HashMap::from([(
                    "approvalToken".to_owned(),
                    json!("secret-nested-token-xyz"),
                )])),
            )
        }
    }

    let store = Arc::new(InMemoryTaskStore::new());
    let reg1 = Arc::new(CommandRegistry::new());
    reg1.register(exposed(
        CommandDefinition::new("job-nested", "Nested", vec![], NestedToken)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization();
    let srv1 = McpServer::new(reg1, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_approver(|ctx| {
            ctx.credentials
                .as_ref()
                .is_some_and(|c| c.scopes.iter().any(|s| s == "approver"))
        })
        .with_task_store(Arc::clone(&store))
        .with_clock(fixed_clock(NOW_MS))
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_allow_input(true),
        );

    let approver = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300)
        .with_scopes(["approver"]);
    let reader = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300);

    let id = send_http(
        &srv1,
        Some((&auth, approver.clone())),
        "tools/call",
        json!({ "name": "job-nested", "arguments": {} }),
        Caps::TASKS_FORM,
        &[],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let app_done = wait_terminal(&srv1, Some((&auth, approver)), &id, Caps::TASKS_FORM).await;
    assert_eq!(
        app_done["result"]["result"]["structuredContent"]["error"]["details"]["approvalToken"],
        "secret-nested-token-xyz"
    );

    let non_app = send_http(
        &srv1,
        Some((&auth, reader.clone())),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(
        !non_app.to_string().contains("secret-nested-token-xyz"),
        "nested token must be stripped for non-approver: {non_app}"
    );

    // Serving process lacking the command returns -32602 on get/update/cancel.
    let reg2 = Arc::new(CommandRegistry::new());
    reg2.register(exposed(
        CommandDefinition::new(
            "job-other",
            "Other",
            vec![],
            CountHandler(Arc::new(AtomicUsize::new(0))),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let srv2 = McpServer::new(reg2, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_task_store(store)
        .with_clock(fixed_clock(NOW_MS))
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_allow_input(true),
        );
    for (method, params) in [
        ("tasks/get", json!({ "taskId": id })),
        (
            "tasks/update",
            json!({ "taskId": id, "inputResponses": {} }),
        ),
        ("tasks/cancel", json!({ "taskId": id })),
    ] {
        let resp = send_http(
            &srv2,
            Some((&auth, reader.clone())),
            method,
            params,
            Caps::TASKS_FORM,
            &[],
        )
        .await;
        assert_eq!(resp["error"]["code"], -32602, "{method}: {resp}");
    }
}

#[tokio::test]
async fn confirmation_only_reconfirms_after_ten_minute_middleware_delay() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let delay_clock = clock.clone();
    reg.add_middleware(Arc::new(move |_cmd, _input, ctx, next| {
        let clock = delay_clock.clone();
        Box::pin(async move {
            clock.advance(DEFAULT_TASK_FORM_TIMEOUT_MS as i64 + 100);
            next(ctx).await
        })
    }));
    reg.register(exposed(
        CommandDefinition::new("job-c", "Confirm", vec![], CountHandler(Arc::clone(&runs)))
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(60 * 60_000)
                    .with_ttl_ms(60 * 60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-c", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let k1 = wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k1: { "action": "accept", "content": { "confirm": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    // Middleware advanced past 10m -> mark_handler_started asks confirmation again!
    let k2 = wait_question(&server, None, &id, Caps::TASKS_FORM, Some(&k1)).await;
    assert!(k2.starts_with("confirm-"));
    assert_ne!(k1, k2);
    assert_eq!(runs.load(Ordering::SeqCst), 0);
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k2: { "action": "accept", "content": { "confirm": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "completed");
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn trusted_context_hook_approval_preserved_in_task() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_include_token(true)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-hook-app",
            "Hook app",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();

    // First mint a valid token via direct registry call for actor "alice".
    let alice = Actor::new(ActorKind::Agent).with_id("alice");
    let held = reg
        .execute(
            "job-hook-app",
            json!({}),
            Some(CommandContext::new().with_actor(alice.clone())),
        )
        .await;
    let token = held.error.unwrap().details.unwrap()["approvalToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_clock(clock)
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_callers_identified_by_hook()
                .with_allow_input(true),
        )
        .with_context_hook(move |_req, ctx| {
            let token = token.clone();
            let alice = alice.clone();
            async move {
                let mut ctx = ctx.with_actor(alice);
                ctx.approval = Some(token);
                Ok(ctx)
            }
        });

    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-hook-app", "arguments": {} }),
        Caps::TASKS_FORM,
        &[],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "completed");
    assert_eq!(
        done["result"]["result"]["structuredContent"]["success"],
        true
    );
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn legacy_store_without_apply_update_enforces_handler_started_and_read_error() {
    /// Store implementing only `update` (inheriting default `apply_update -> Ok(None)`).
    struct LegacyStore {
        inner: InMemoryTaskStore,
        fail_get_after_start: AtomicBool,
        saw_start_update: AtomicBool,
    }
    #[async_trait]
    impl TaskStore for LegacyStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            if self.fail_get_after_start.load(Ordering::SeqCst)
                && self.saw_start_update.load(Ordering::SeqCst)
            {
                return Err(TaskStoreError::Unavailable("read failed".into()));
            }
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            if matches!(change, TaskChange::HandlerStarted { .. }) {
                self.saw_start_update.store(true, Ordering::SeqCst);
            }
            self.inner.update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    // Normal run succeeds on legacy store.
    let runs1 = Arc::new(AtomicUsize::new(0));
    let reg1 = Arc::new(CommandRegistry::new());
    reg1.register(exposed(
        CommandDefinition::new(
            "job-leg",
            "Legacy",
            vec![],
            CountHandler(Arc::clone(&runs1)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store1 = Arc::new(LegacyStore {
        inner: InMemoryTaskStore::new(),
        fail_get_after_start: AtomicBool::new(false),
        saw_start_update: AtomicBool::new(false),
    });
    let srv1 = identifying_hook(
        McpServer::new(reg1, "srv", "1.0.0")
            .with_task_store(store1)
            .with_clock(fixed_clock(NOW_MS))
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id1 = send_http(
        &srv1,
        None,
        "tools/call",
        json!({ "name": "job-leg", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done1 = wait_terminal(&srv1, None, &id1, Caps::TASKS_FORM).await;
    assert_eq!(done1["result"]["status"], "completed");
    assert_eq!(runs1.load(Ordering::SeqCst), 1);

    // Post-update read error fails task with -32603 and 0 handler runs.
    let runs2 = Arc::new(AtomicUsize::new(0));
    let reg2 = Arc::new(CommandRegistry::new());
    reg2.register(exposed(
        CommandDefinition::new(
            "job-leg",
            "Legacy",
            vec![],
            CountHandler(Arc::clone(&runs2)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store2 = Arc::new(LegacyStore {
        inner: InMemoryTaskStore::new(),
        fail_get_after_start: AtomicBool::new(true),
        saw_start_update: AtomicBool::new(false),
    });
    let srv2 = identifying_hook(
        McpServer::new(reg2, "srv", "1.0.0")
            .with_task_store(Arc::clone(&store2))
            .with_clock(fixed_clock(NOW_MS))
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id2 = send_http(
        &srv2,
        None,
        "tools/call",
        json!({ "name": "job-leg", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    // Wait until the runner has finished and persisted Failed, then re-enable get to read it.
    let owner = TaskOwner::from_binding(
        afd::principal_binding(Some(&Actor::new(ActorKind::Agent).with_id("alice")), None).unwrap(),
    );
    for _ in 0..200 {
        if let Ok(Some(rec)) = store2.inner.get(&id2, &owner).await {
            if rec.status == TaskState::Failed {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    store2.fail_get_after_start.store(false, Ordering::SeqCst);
    let done2 = wait_terminal(&srv2, None, &id2, Caps::TASKS_FORM).await;
    assert_eq!(done2["result"]["status"], "failed");
    assert_eq!(done2["result"]["error"]["code"], -32603);
    assert_eq!(runs2.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn stalled_store_during_question_enforces_deadline_and_frees_slot() {
    struct StallOnGetStore {
        inner: InMemoryTaskStore,
        stall_gets: AtomicBool,
        stalled: Notify,
    }
    #[async_trait]
    impl TaskStore for StallOnGetStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            if self.stall_gets.load(Ordering::SeqCst) {
                self.stalled.notify_waiters();
                std::future::pending::<()>().await;
            }
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            self.apply_update(id, owner, change).await.map(|_| ())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            let res = self.inner.apply_update(id, owner, change.clone()).await;
            if matches!(change, TaskChange::InputRequested { .. }) {
                self.stall_gets.store(true, Ordering::SeqCst);
            }
            res
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "job-stall",
            "Stall",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_confirm_prompt("Run?")
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new("job-ok", "Ok", vec![], CountHandler(Arc::clone(&runs)))
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(StallOnGetStore {
        inner: InMemoryTaskStore::new(),
        stall_gets: AtomicBool::new(false),
        stalled: Notify::new(),
    });
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&store))
            .with_clock(clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_running(1)
                    .with_max_run_ms(5_000)
                    .with_ttl_ms(60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id1 = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-stall", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    // Wait until `ask_question` is stalled inside `store.get`.
    while !store.stall_gets.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    clock.advance(6_000);
    // Wait until the stalled runner exits and persists unanswered completion, freeing slot 1.
    let owner = TaskOwner::from_binding(
        afd::principal_binding(Some(&Actor::new(ActorKind::Agent).with_id("alice")), None).unwrap(),
    );
    for _ in 0..300 {
        if let Ok(Some(rec)) = store.inner.get(&id1, &owner).await {
            if rec.status == TaskState::Completed {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    store.stall_gets.store(false, Ordering::SeqCst);
    let done1 = wait_terminal(&server, None, &id1, Caps::TASKS_FORM).await;
    assert_eq!(
        done1["result"]["result"]["structuredContent"]["error"]["code"],
        error_codes::CONFIRMATION_REQUIRED
    );
    assert_eq!(
        done1["result"]["result"]["structuredContent"]["error"]["details"]["reason"],
        "unanswered"
    );

    // Slot was freed: a second task can now start and complete.
    let id2 = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-ok", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done2 = wait_terminal(&server, None, &id2, Caps::TASKS_FORM).await;
    assert_eq!(done2["result"]["status"], "completed");
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn middleware_input_mutation_rejected_before_conditional_policy_and_summarize() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let policy_called = Arc::new(AtomicUsize::new(0));
    let policy_called_ref = Arc::clone(&policy_called);
    let summarize_called = Arc::new(AtomicUsize::new(0));
    let summarize_called_ref = Arc::clone(&summarize_called);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone())
        .with_summarize(move |_cmd, _input, _ctx| {
            summarize_called_ref.fetch_add(1, Ordering::SeqCst);
            Some("Summary".into())
        });
    let approval_mw = create_approval_middleware(opts).unwrap();
    reg.add_middleware(Arc::new(move |cmd, _input, ctx, next| {
        let approval_mw = Arc::clone(&approval_mw);
        Box::pin(async move {
            let mutated = Arc::new(json!({ "amount": 999 }));
            approval_mw(cmd, mutated, ctx, next).await
        })
    }));
    reg.register(exposed(
        CommandDefinition::new(
            "job-cond",
            "Conditional",
            vec![CommandParameter::required_number("amount", "Amount")],
            CountHandler(Arc::clone(&runs)),
        )
        .with_approval(ApprovalPolicy::when(move |_input, _ctx| {
            policy_called_ref.fetch_add(1, Ordering::SeqCst);
            ApprovalDecision::NotRequired
        }))
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock)
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-cond", "arguments": { "amount": 10 } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::APPROVAL_UNAVAILABLE);
    assert_eq!(err["details"]["reason"], "input-changed");
    assert_eq!(err["retryable"], false);
    assert_eq!(policy_called.load(Ordering::SeqCst), 0);
    assert_eq!(summarize_called.load(Ordering::SeqCst), 0);
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[test]
fn task_record_apply_resolves_completed_to_cancelled_when_cancel_won_before_handler_start() {
    let owner = TaskOwner::from_binding("actor:alice");
    let mut rec = TaskRecord::new(
        "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        owner,
        "job-x",
        NOW_MS,
        60_000,
        50,
    );
    rec.handler_started = Some(false);
    assert!(rec.apply(&TaskChange::CancelRequested));
    assert!(rec.apply(&TaskChange::Completed {
        result: json!({ "content": [], "isError": false })
            .as_object()
            .unwrap()
            .clone(),
        at: NOW_MS + 10,
        ttl_ms: Some(30_000),
    }));
    assert_eq!(rec.status, TaskState::Cancelled);
    assert!(rec.result.is_none());
}

#[tokio::test]
async fn non_canonical_task_input_mutated_to_canonical_is_rejected_before_approval() {
    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let policy_called = Arc::new(AtomicUsize::new(0));
    let policy_called_ref = Arc::clone(&policy_called);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    let approval_mw = create_approval_middleware(opts).unwrap();
    // Wrapping middleware rewrites the non-canonical >2^53 integer into a canonical value.
    reg.add_middleware(Arc::new(move |cmd, _input, ctx, next| {
        let approval_mw = Arc::clone(&approval_mw);
        Box::pin(async move {
            let mutated = Arc::new(json!({ "amount": 1 }));
            approval_mw(cmd, mutated, ctx, next).await
        })
    }));
    reg.register(exposed(
        CommandDefinition::new(
            "job-noncanon",
            "Non-canonical",
            vec![CommandParameter::required_number("amount", "Amount")],
            CountHandler(Arc::clone(&runs)),
        )
        .with_approval(ApprovalPolicy::when(move |_input, _ctx| {
            policy_called_ref.fetch_add(1, Ordering::SeqCst);
            ApprovalDecision::NotRequired
        }))
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock)
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    // 2^53 + 1 has no canonical JSON.
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-noncanon", "arguments": { "amount": 9_007_199_254_740_993_u64 } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::APPROVAL_UNAVAILABLE);
    assert_eq!(err["details"]["reason"], "input-changed");
    assert_eq!(err["retryable"], false);
    assert_eq!(policy_called.load(Ordering::SeqCst), 0);
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn stalled_store_during_same_url_relay_pending_enforces_run_deadline() {
    struct SameUrlPendingRelay;
    #[async_trait]
    impl HumanRelay for SameUrlPendingRelay {
        async fn begin(&self, _call: &RelayCall) -> Result<RelayPrompt, CommandError> {
            Ok(RelayPrompt::new(PERSON_URL, "Decide", "s-1"))
        }
        async fn resume(&self, _state: &str, _call: &RelayCall) -> RelayOutcome {
            RelayOutcome::Pending(RelayPrompt::new(PERSON_URL, "Wait", "s-2"))
        }
    }

    struct StallOnPendingProgressStore {
        inner: InMemoryTaskStore,
        stalled: AtomicBool,
        stalled_notify: Notify,
    }
    #[async_trait]
    impl TaskStore for StallOnPendingProgressStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            self.apply_update(id, owner, change).await.map(|_| ())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            if matches!(change, TaskChange::Progress { .. }) {
                self.stalled.store(true, Ordering::SeqCst);
                self.stalled_notify.notify_waiters();
                std::future::pending::<()>().await;
            }
            self.inner.apply_update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "job-rp",
            "Relay pending",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_confirmation_mode(CommandConfirmationMode::HostVerified)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(StallOnPendingProgressStore {
        inner: InMemoryTaskStore::new(),
        stalled: AtomicBool::new(false),
        stalled_notify: Notify::new(),
    });
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_human_relay(SameUrlPendingRelay)
            .with_task_store(Arc::clone(&store))
            .with_clock(clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(5_000)
                    .with_ttl_ms(60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-rp", "arguments": {} }),
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let key = wait_question(&server, None, &id, Caps::TASKS_URL, None).await;
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &key: { "action": "accept" } } }),
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await;
    while !store.stalled.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    // Advance past max_run_ms (5s) while well below ttl_ms (60s).
    clock.advance(6_000);
    let done = wait_terminal(&server, None, &id, Caps::TASKS_URL).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::CONFIRMATION_REQUIRED);
    assert_eq!(err["details"]["reason"], "unanswered");
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn legacy_store_cancel_before_approval_working_does_not_spend_nonce() {
    /// Legacy store (does not override `apply_update`) that simulates a remote `CancelRequested`
    /// arriving right before `TaskChange::Working` is applied after approval.
    struct LegacyCancelBeforeWorkingStore {
        inner: InMemoryTaskStore,
        cancel_on_working: AtomicBool,
    }
    #[async_trait]
    impl TaskStore for LegacyCancelBeforeWorkingStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            if matches!(change, TaskChange::Working { .. })
                && self.cancel_on_working.swap(false, Ordering::SeqCst)
            {
                self.inner
                    .update(id, owner, TaskChange::CancelRequested)
                    .await?;
            }
            self.inner.update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let accepted_calls = Arc::new(AtomicUsize::new(0));
    let accepted_calls_ref = Arc::clone(&accepted_calls);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone())
        .with_on_approval_accepted(move |_summary, _trace| {
            let calls = Arc::clone(&accepted_calls_ref);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        });
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-la",
            "Legacy app",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(LegacyCancelBeforeWorkingStore {
        inner: InMemoryTaskStore::new(),
        cancel_on_working: AtomicBool::new(true),
    });
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_task_store(store)
            .with_clock(clock)
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-la", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let key = wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &key: { "action": "accept", "content": { "approve": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "cancelled");
    assert_eq!(accepted_calls.load(Ordering::SeqCst), 0);
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn approval_deadline_projects_remaining_ttl_across_distinct_clocks() {
    // Approval middleware clock is offset by +1 hour from the server's task clock.
    let task_clock = fixed_clock(NOW_MS);
    let approval_clock = fixed_clock(NOW_MS + 3_600_000);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_ttl_ms(10_000)
        .with_clock(approval_clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-clk", "Clock", vec![], CountHandler(Arc::clone(&runs)))
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(task_clock.clone())
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(60_000)
                    .with_ttl_ms(60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-clk", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    // Advancing task_clock by 11s exceeds the projected 10s approval TTL even though
    // `question.expires_at` on `approval_clock` is still 1 hour ahead of `task_clock`.
    task_clock.advance(11_000);
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::APPROVAL_REQUIRED);
    assert_eq!(err["details"]["reason"], "unanswered");
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn store_dropping_handler_started_fails_with_32603_not_cancelled() {
    /// Misconfigured legacy store that ignores `TaskChange::HandlerStarted` (similar to a 1.0
    /// store with `_ => return Ok(())`) must fail visibly with `-32603`, never silently cancel.
    struct DropsHandlerStartedStore(InMemoryTaskStore);
    #[async_trait]
    impl TaskStore for DropsHandlerStartedStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.0.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.0.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            if matches!(change, TaskChange::HandlerStarted { .. }) {
                return Ok(());
            }
            self.0.update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.0.expire(now).await
        }
    }

    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.register(exposed(
        CommandDefinition::new("job-drop", "Drop", vec![], CountHandler(Arc::clone(&runs)))
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_task_store(DropsHandlerStartedStore(InMemoryTaskStore::new()))
            .with_clock(fixed_clock(NOW_MS))
            .with_task_options(
                TaskOptions::new()
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-drop", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "failed", "{done}");
    assert_eq!(done["result"]["error"]["code"], -32603, "{done}");
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

/// A store that says it keeps a task's input only the first time it is asked.
struct FirstAnswerOnly {
    inner: InMemoryTaskStore,
    asked: AtomicUsize,
}

#[async_trait]
impl TaskStore for FirstAnswerOnly {
    fn keeps_input(&self) -> bool {
        self.asked.fetch_add(1, Ordering::SeqCst) == 0
    }
    async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
        self.inner.create(record).await
    }
    async fn get(&self, id: &str, owner: &TaskOwner) -> Result<Option<TaskRecord>, TaskStoreError> {
        self.inner.get(id, owner).await
    }
    async fn update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<(), TaskStoreError> {
        self.inner.update(id, owner, change).await
    }
    async fn apply_update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<Option<bool>, TaskStoreError> {
        self.inner.apply_update(id, owner, change).await
    }
    async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
        self.inner.expire(now).await
    }
}

#[tokio::test]
async fn reads_keeps_input_once_so_the_check_and_the_run_agree() {
    // The server asks the store once and uses that answer for the build-time check, the
    // advertisement and the run: a store whose answer changes cannot pass the check as a keeping
    // store and then run the gated task as 1.0, skipping the confirmation.
    for options_first in [true, false] {
        let runs = Arc::new(AtomicUsize::new(0));
        let store = Arc::new(FirstAnswerOnly {
            inner: InMemoryTaskStore::new(),
            asked: AtomicUsize::new(0),
        });
        let options = TaskOptions::new()
            .with_check_interval_ms(2)
            .with_callers_identified_by_hook();
        let base = McpServer::new(gated_registry(&runs), "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce);
        let server = identifying_hook(if options_first {
            base.with_task_options(options)
                .with_task_store(Arc::clone(&store))
        } else {
            base.with_task_store(Arc::clone(&store))
                .with_task_options(options)
        });
        server.validate().unwrap();
        assert_eq!(advertised_tasks(&server).await, json!({ "version": "1.1" }));

        let created = send_http(
            &server,
            None,
            "tools/call",
            json!({ "name": "job-gated", "arguments": {} }),
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await;
        let id = created["result"]["taskId"]
            .as_str()
            .unwrap_or_else(|| panic!("no task: {created}"))
            .to_owned();
        // The confirmation is asked in the task, and the handler has not run.
        wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
        assert_eq!(runs.load(Ordering::SeqCst), 0);
        assert_eq!(store.asked.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn delayed_handler_started_ack_past_confirmation_expiry_never_runs_handler() {
    struct AdvancingHandlerStartedStore {
        inner: InMemoryTaskStore,
        clock: afd::ManualClock,
    }
    #[async_trait]
    impl TaskStore for AdvancingHandlerStartedStore {
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            let is_handler_started = matches!(change, TaskChange::HandlerStarted { .. });
            self.inner.update(id, owner, change).await?;
            if is_handler_started {
                // Simulate a delayed store acknowledgement during which the confirmation expires.
                self.clock
                    .advance(DEFAULT_TASK_FORM_TIMEOUT_MS as i64 + 100);
            }
            Ok(())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            let is_handler_started = matches!(change, TaskChange::HandlerStarted { .. });
            let res = self.inner.apply_update(id, owner, change).await?;
            if is_handler_started {
                self.clock
                    .advance(DEFAULT_TASK_FORM_TIMEOUT_MS as i64 + 100);
            }
            Ok(res)
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let clock = fixed_clock(NOW_MS);
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "job-c-delay",
            "Confirm",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_confirm_prompt("Run?")
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(AdvancingHandlerStartedStore {
                inner: InMemoryTaskStore::new(),
                clock: clock.clone(),
            })
            .with_clock(clock)
            .with_task_options(
                TaskOptions::new()
                    .with_max_run_ms(60 * 60_000)
                    .with_ttl_ms(60 * 60_000)
                    .with_check_interval_ms(2)
                    .with_callers_identified_by_hook()
                    .with_allow_input(true),
            ),
    );
    let id = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-c-delay", "arguments": {} }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await["result"]["taskId"]
        .as_str()
        .unwrap()
        .to_owned();
    let k1 = wait_question(&server, None, &id, Caps::TASKS_FORM, None).await;
    send_http(
        &server,
        None,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &k1: { "action": "accept", "content": { "confirm": true } } } }),
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(&server, None, &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "completed", "{done}");
    let err = &done["result"]["result"]["structuredContent"]["error"];
    assert_eq!(err["code"], error_codes::CONFIRMATION_REQUIRED, "{done}");
    assert_eq!(
        runs.load(Ordering::SeqCst),
        0,
        "handler must never run when confirmation expires during HandlerStarted store await"
    );
}

/// A server that names a gated `optional` command in `with_inline_gated_tasks` serves it inline
/// while its task store keeps no input, set before or after, and says so; the registry keeps its
/// declaration, and a server that asks a person in a task serves it as a task (#4050).
#[tokio::test]
async fn inline_gated_tasks_serve_a_gated_optional_command_inline_over_a_one_zero_store() {
    let runs = Arc::new(AtomicUsize::new(0));
    let reg = gated_registry(&runs);
    reg.register(exposed(
        CommandDefinition::new(
            "job-plain",
            "Plain",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let names = ["job-gated", "job-plain", "no-such-command"];

    // Without the override the server refuses to build; with it, it builds, whichever comes
    // first.
    assert!(hooked(Arc::clone(&reg), TaskOptions::new())
        .with_task_store(SayingStore::one_zero())
        .validate()
        .is_err());
    hooked(Arc::clone(&reg), TaskOptions::new())
        .with_inline_gated_tasks(names)
        .with_task_store(SayingStore::one_zero())
        .validate()
        .unwrap();
    let store = SayingStore::one_zero();
    let server = hooked(Arc::clone(&reg), TaskOptions::new())
        .with_task_store(Arc::clone(&store))
        .with_inline_gated_tasks(names);
    server.validate().unwrap();

    // It reports the gated command as `never`; the ungated one, named too, as declared.
    let tasks_listed = |server: McpServer| async move {
        let listed = send_http(
            &server,
            None,
            "tools/list",
            json!({}),
            Caps::TASKS_ONLY,
            &[("x-actor", "alice")],
        )
        .await;
        let task_of = |name: &str| {
            listed["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .map(|tool| tool["_meta"]["task"].clone())
        };
        (task_of("job-gated"), task_of("job-plain"))
    };
    assert_eq!(
        tasks_listed(server.clone()).await,
        (Some(json!("never")), Some(json!("optional")))
    );
    // Grouped, each action entry says so; hybrid, each first-class tool does.
    let grouped = send_http(
        &server.clone().with_tool_strategy(ToolStrategy::Grouped),
        None,
        "tools/list",
        json!({}),
        Caps::TASKS_ONLY,
        &[("x-actor", "alice")],
    )
    .await;
    let action_task = |name: &str| {
        grouped["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["_meta"]["actions"].as_array())
            .flatten()
            .find(|action| action["command"] == name)
            .map(|action| action.get("task").cloned())
    };
    assert_eq!(
        action_task("job-gated"),
        Some(Some(json!("never"))),
        "{grouped}"
    );
    assert_eq!(
        action_task("job-plain"),
        Some(Some(json!("optional"))),
        "{grouped}"
    );
    assert_eq!(
        tasks_listed(
            server
                .clone()
                .with_tool_strategy(ToolStrategy::Hybrid)
                .with_first_class_tools(["job-gated", "job-plain"])
        )
        .await,
        (Some(json!("never")), Some(json!("optional")))
    );

    let detail = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "afd-detail", "arguments": { "command": ["job-gated", "job-plain"] } }),
        Caps::TASKS_ONLY,
        &[("x-actor", "alice")],
    )
    .await;
    let entries = &detail["result"]["structuredContent"]["data"];
    assert_eq!(entries[0]["task"], json!("never"), "{detail}");
    assert_eq!(entries[1]["task"], json!("optional"), "{detail}");

    // A call that declares the tasks extension runs inline: no task is created.
    let called = send_http(
        &server,
        None,
        "tools/call",
        json!({ "name": "job-gated", "arguments": {} }),
        Caps::TASKS_ONLY,
        &[("x-actor", "alice")],
    )
    .await;
    assert_ne!(called["result"]["resultType"], json!("task"), "{called}");
    assert_eq!(runs.load(Ordering::SeqCst), 1, "{called}");
    assert!(!store.saw_handler_started());

    // A server that asks a person in a task serves the command as it declares.
    assert_eq!(
        tasks_listed(
            hooked(Arc::clone(&reg), TaskOptions::new())
                .with_inline_gated_tasks(names)
                .with_task_store(SayingStore::keeping())
        )
        .await,
        (Some(json!("optional")), Some(json!("optional")))
    );
    // One that turns input off explicitly, on a store that keeps it, serves it inline.
    assert_eq!(
        tasks_listed(
            hooked(Arc::clone(&reg), TaskOptions::new().with_allow_input(false))
                .with_inline_gated_tasks(names)
                .with_task_store(SayingStore::keeping())
        )
        .await,
        (Some(json!("never")), Some(json!("optional")))
    );

    // The registry keeps the declaration: another server on it still refuses to build.
    assert_eq!(
        reg.get("job-gated").unwrap().task_support(),
        TaskSupport::Optional
    );
    assert!(hooked(reg, TaskOptions::new())
        .with_task_store(SayingStore::one_zero())
        .validate()
        .is_err());
}

struct SpaceScopeResolver;

impl afd::server::auth::ScopeResolver for SpaceScopeResolver {
    fn resolve(
        &self,
        _command: &str,
        input: &Value,
        credentials: &Credentials,
    ) -> afd::server::auth::ScopeDecision {
        if let Some(space) = input.get("space").and_then(Value::as_str) {
            let needed = format!("space:{space}");
            if !credentials.scopes.iter().any(|s| s == &needed) {
                return afd::server::auth::ScopeDecision::Missing(vec![needed]);
            }
        }
        afd::server::auth::ScopeDecision::Allowed
    }

    fn visible(&self, _command: &str, _credentials: &Credentials) -> bool {
        true
    }
}

/// #3949: mixed `tasks` 1.0 / 1.1 processes sharing one `TaskStore` provide safe, compatible
/// reads on `tasks/get` and explicitly refuse `tasks/update` answers that would silently drop
/// pending input on the 1.0 peer.
#[tokio::test]
async fn mixed_1_0_and_1_1_shared_store_reads_safely_and_refuses_dropped_updates() {
    struct TrackingStore {
        inner: Arc<InMemoryTaskStore>,
        changes: Mutex<Vec<&'static str>>,
    }
    impl TrackingStore {
        fn change_kind(change: &TaskChange) -> &'static str {
            match change {
                TaskChange::Progress { .. } => "progress",
                TaskChange::InputRequested { .. } => "input-requested",
                TaskChange::InputAnswered { .. } => "input-answered",
                TaskChange::Working { .. } => "working",
                TaskChange::HandlerStarted { .. } => "handler-started",
                TaskChange::CancelRequested => "cancel-requested",
                TaskChange::Completed { .. } | TaskChange::CompletedApprovalRefusal { .. } => {
                    "completed"
                }
                TaskChange::Failed { .. } => "failed",
                TaskChange::Cancelled { .. } => "cancelled",
                _ => "other",
            }
        }
    }
    #[async_trait]
    impl TaskStore for TrackingStore {
        fn keeps_input(&self) -> bool {
            true
        }
        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn get(
            &self,
            id: &str,
            owner: &TaskOwner,
        ) -> Result<Option<TaskRecord>, TaskStoreError> {
            self.inner.get(id, owner).await
        }
        async fn update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<(), TaskStoreError> {
            self.changes
                .lock()
                .unwrap()
                .push(Self::change_kind(&change));
            self.inner.update(id, owner, change).await
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            self.changes
                .lock()
                .unwrap()
                .push(Self::change_kind(&change));
            self.inner.apply_update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let clock11 = fixed_clock(NOW_MS);
    let clock10 = fixed_clock(NOW_MS);
    let base_store = Arc::new(InMemoryTaskStore::new());
    let peer10_store = Arc::new(TrackingStore {
        inner: Arc::clone(&base_store),
        changes: Mutex::new(Vec::new()),
    });
    let runs = Arc::new(AtomicUsize::new(0));

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "mixed-delete",
            "Gated delete command",
            vec![CommandParameter::required_string("space", "Space name")],
            CountHandler(Arc::clone(&runs)),
        )
        .with_confirm_prompt("Delete item?")
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new(
            "mixed-plain",
            "Plain task",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();

    let auth = authorization().with_resolver(SpaceScopeResolver);
    let full = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300)
        .with_scopes(["space:alpha"]);
    let narrowed = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300);

    let srv11 = McpServer::new(Arc::clone(&reg), "srv-11", "1.0.0")
        .with_confirmations(ConfirmationMode::RequireHuman)
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&base_store))
        .with_clock(clock11)
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_max_run_ms(10_000)
                .with_ttl_ms(60_000)
                .with_allow_input(true),
        );
    // On the 1.0 peer, `mixed-delete` is served inline (`with_inline_gated_tasks`) alongside
    // `mixed-plain` so the peer serves `tasks` 1.0 over the same shared store.
    let srv10 = McpServer::new(Arc::clone(&reg), "srv-10", "1.0.0")
        .with_confirmations(ConfirmationMode::RequireHuman)
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&peer10_store))
        .with_inline_gated_tasks(["mixed-delete"])
        .with_clock(clock10.clone())
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_max_run_ms(10_000)
                .with_ttl_ms(60_000)
                .with_allow_input(false),
        );
    srv11.validate().unwrap();
    srv10.validate().unwrap();

    let created = send_http(
        &srv11,
        Some((&auth, full.clone())),
        "tools/call",
        json!({ "name": "mixed-delete", "arguments": { "space": "alpha" } }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    let id = created["result"]["taskId"].as_str().unwrap().to_owned();
    let key = wait_question(
        &srv11,
        Some((&auth, full.clone())),
        &id,
        Caps::TASKS_FORM,
        None,
    )
    .await;

    // 1. Compatible read on 1.0 peer: returns input_required + inputRequests with form cap.
    let get10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(get10.get("error").is_none(), "{get10}");
    assert_eq!(get10["result"]["status"], "input_required", "{get10}");
    assert!(
        get10["result"]["inputRequests"].get(&key).is_some(),
        "{get10}"
    );

    // 2. Compatible read still enforces elicitation capability (-32021) and input scope.
    let get_no_form = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_ONLY,
        &[],
    )
    .await;
    assert_eq!(get_no_form["error"]["code"], -32021, "{get_no_form}");

    let get_narrowed = send_http(
        &srv10,
        Some((&auth, narrowed.clone())),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(get_narrowed["error"]["code"], -32600, "{get_narrowed}");
    assert_eq!(
        get_narrowed["error"]["data"]["code"],
        error_codes::INSUFFICIENT_SCOPE,
        "{get_narrowed}"
    );

    // 3. Input-specific scope check runs BEFORE the 1.0 allow_input refusal on tasks/update.
    let upd_narrowed = send_http(
        &srv10,
        Some((&auth, narrowed.clone())),
        "tasks/update",
        json!({
            "taskId": id,
            "inputResponses": { &key: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(upd_narrowed["error"]["code"], -32600, "{upd_narrowed}");
    assert_eq!(
        upd_narrowed["error"]["data"]["code"],
        error_codes::INSUFFICIENT_SCOPE,
        "{upd_narrowed}"
    );

    // 4. Empty, wrong-key, and malformed responses (including extra form fields) still
    // acknowledge with {}.
    for payload in [
        json!({}),
        json!({ "confirm-other": { "action": "accept", "content": { "confirm": true } } }),
        json!({ &key: { "action": "accept", "content": { "confirm": "yes" } } }),
        json!({ &key: { "action": "accept", "content": { "confirm": true, "extra": "x" } } }),
    ] {
        let noop = send_http(
            &srv10,
            Some((&auth, full.clone())),
            "tasks/update",
            json!({ "taskId": id, "inputResponses": payload }),
            Caps::TASKS_FORM,
            &[],
        )
        .await;
        assert!(noop.get("error").is_none(), "{noop}");
    }

    // 5. Valid answer (accept or decline) sent to the 1.0 peer is explicitly refused, writes
    // nothing to the store, and leaves the question outstanding.
    let upd_accept_10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/update",
        json!({
            "taskId": id,
            "inputResponses": { &key: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(upd_accept_10["error"]["code"], -32600, "{upd_accept_10}");
    assert_eq!(
        upd_accept_10["error"]["data"]["code"],
        error_codes::UNSUPPORTED_OPTION,
        "{upd_accept_10}"
    );
    assert_eq!(
        upd_accept_10["error"]["data"]["retryable"],
        json!(false),
        "{upd_accept_10}"
    );
    assert!(
        upd_accept_10["error"]["data"]["suggestion"]
            .as_str()
            .unwrap_or("")
            .contains("TaskOptions::with_allow_input"),
        "{upd_accept_10}"
    );

    let upd_decline_10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { &key: { "action": "decline" } } }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(upd_decline_10["error"]["code"], -32600, "{upd_decline_10}");
    assert_eq!(
        upd_decline_10["error"]["data"]["code"],
        error_codes::UNSUPPORTED_OPTION,
        "{upd_decline_10}"
    );
    assert!(peer10_store.changes.lock().unwrap().is_empty());
    assert_eq!(runs.load(Ordering::SeqCst), 0);

    // 6. The question is still outstanding and completes when answered on the 1.1 peer.
    let upd_accept_11 = send_http(
        &srv11,
        Some((&auth, full.clone())),
        "tasks/update",
        json!({
            "taskId": id,
            "inputResponses": { &key: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(upd_accept_11.get("error").is_none(), "{upd_accept_11}");

    let done = wait_terminal(&srv10, Some((&auth, full.clone())), &id, Caps::TASKS_FORM).await;
    assert_eq!(done["result"]["status"], "completed", "{done}");
    assert_eq!(runs.load(Ordering::SeqCst), 1);

    // 7. Once terminal, a late update to the 1.0 peer still returns {}.
    let upd_late_10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/update",
        json!({
            "taskId": id,
            "inputResponses": { &key: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(upd_late_10.get("error").is_none(), "{upd_late_10}");

    // 8. At the exact question expiry boundary (while the task TTL is still live), the 1.0 peer
    // still enforces input scope and acknowledges a valid answer with {} instead of refusing with
    // UNSUPPORTED_OPTION; cancelling via the 1.0 peer still cancels cleanly.
    let created2 = send_http(
        &srv11,
        Some((&auth, full.clone())),
        "tools/call",
        json!({ "name": "mixed-delete", "arguments": { "space": "alpha" } }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    let id2 = created2["result"]["taskId"].as_str().unwrap().to_owned();
    let key2 = wait_question(
        &srv11,
        Some((&auth, full.clone())),
        &id2,
        Caps::TASKS_FORM,
        None,
    )
    .await;
    clock10.advance(10_000);
    let upd_expired_narrowed = send_http(
        &srv10,
        Some((&auth, narrowed)),
        "tasks/update",
        json!({
            "taskId": id2,
            "inputResponses": { &key2: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(
        upd_expired_narrowed["error"]["code"], -32600,
        "{upd_expired_narrowed}"
    );
    assert_eq!(
        upd_expired_narrowed["error"]["data"]["code"],
        error_codes::INSUFFICIENT_SCOPE,
        "{upd_expired_narrowed}"
    );

    let upd_expired_10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/update",
        json!({
            "taskId": id2,
            "inputResponses": { &key2: { "action": "accept", "content": { "confirm": true } } }
        }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(upd_expired_10.get("error").is_none(), "{upd_expired_10}");
    assert!(peer10_store.changes.lock().unwrap().is_empty());

    let cancel10 = send_http(
        &srv10,
        Some((&auth, full.clone())),
        "tasks/cancel",
        json!({ "taskId": id2 }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(cancel10.get("error").is_none(), "{cancel10}");
    let cancelled =
        wait_terminal(&srv10, Some((&auth, full.clone())), &id2, Caps::TASKS_FORM).await;
    assert_eq!(cancelled["result"]["status"], "cancelled", "{cancelled}");
    assert_eq!(
        *peer10_store.changes.lock().unwrap(),
        vec!["cancel-requested"]
    );
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

/// #3949: a `tasks` 1.0 peer reading a completed approval refusal from a shared store still
/// enforces input-specific scopes and strips `approvalToken` for non-approvers.
#[tokio::test]
async fn mixed_1_0_peer_enforces_scope_and_strips_approval_token_on_completed_refusal() {
    let clock = fixed_clock(NOW_MS);
    let shared_store = Arc::new(InMemoryTaskStore::new());
    let runs = Arc::new(AtomicUsize::new(0));

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "mixed-approve",
            "Approval-gated task",
            vec![CommandParameter::required_string("space", "Space name")],
            CountHandler(Arc::clone(&runs)),
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new(
            "mixed-plain-two",
            "Plain task",
            vec![],
            CountHandler(Arc::clone(&runs)),
        )
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();

    let auth = authorization().with_resolver(SpaceScopeResolver);
    let approver = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300)
        .with_scopes(["space:alpha", "approver"]);
    let reader = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300)
        .with_scopes(["space:alpha"]);
    let narrowed = Credentials::new(ISSUER, "alice", "cli", RESOURCE, NOW - 10, NOW + 300);

    let srv11 = McpServer::new(Arc::clone(&reg), "srv-app-11", "1.0.0")
        .with_authorization(auth.clone())
        .with_approver(|ctx| {
            ctx.credentials
                .as_ref()
                .is_some_and(|c| c.scopes.iter().any(|s| s == "approver"))
        })
        .with_task_store(Arc::clone(&shared_store))
        .with_clock(clock.clone())
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_allow_input(true),
        );
    let srv10 = McpServer::new(Arc::clone(&reg), "srv-app-10", "1.0.0")
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&shared_store))
        .with_inline_gated_tasks(["mixed-approve"])
        .with_clock(clock)
        .with_task_options(
            TaskOptions::new()
                .with_check_interval_ms(2)
                .with_allow_input(false),
        );
    srv11.validate().unwrap();
    srv10.validate().unwrap();

    let created = send_http(
        &srv11,
        Some((&auth, approver.clone())),
        "tools/call",
        json!({ "name": "mixed-approve", "arguments": { "space": "alpha" } }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    let id = created["result"]["taskId"].as_str().unwrap().to_owned();
    let approver_done = wait_terminal(&srv11, Some((&auth, approver)), &id, Caps::TASKS_FORM).await;
    let token = approver_done["result"]["result"]["structuredContent"]["error"]["details"]
        ["approvalToken"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!token.is_empty());

    // Narrowed reader on 1.0 peer is refused with INSUFFICIENT_SCOPE.
    let narrowed_get = send_http(
        &srv10,
        Some((&auth, narrowed)),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(narrowed_get["error"]["code"], -32600, "{narrowed_get}");
    assert_eq!(
        narrowed_get["error"]["data"]["code"],
        error_codes::INSUFFICIENT_SCOPE,
        "{narrowed_get}"
    );

    // Non-approver authorized reader on 1.0 peer gets the completed refusal with token stripped.
    let reader_get = send_http(
        &srv10,
        Some((&auth, reader)),
        "tasks/get",
        json!({ "taskId": id }),
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert!(reader_get.get("error").is_none(), "{reader_get}");
    assert_eq!(reader_get["result"]["status"], "completed", "{reader_get}");
    assert!(
        !reader_get.to_string().contains(&token),
        "approvalToken must be stripped by 1.0 peer: {reader_get}"
    );
    assert_eq!(
        reader_get["result"]["result"]["structuredContent"]["error"]["code"],
        error_codes::APPROVAL_REQUIRED,
        "{reader_get}"
    );
}

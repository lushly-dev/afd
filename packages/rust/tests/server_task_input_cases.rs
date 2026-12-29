//! Specification-authored shared cases for asking a person in an AFD task
//! (`spec/tasks.md`, "Asking a person in a task", `spec/task-cases.json`; #2507 phase 3).
//!
//! Loads `../../spec/task-cases.json` and runs every single case end-to-end against real
//! Streamable HTTP `McpServer` instances (with `Authorization`, `ScopeResolver`, `HumanRelay`,
//! `create_approval_middleware`, `ManualClock`, and shared `TaskStore`s).
#![cfg(all(feature = "server", feature = "server-auth", feature = "approval"))]

mod common;

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use afd::server::auth::{Authorization, ScopeDecision, ScopeResolver};
use afd::server::{
    ConfirmationMode, HttpOptions, HumanRelay, InMemoryTaskStore, McpServer, PendingListOutcome,
    RelayCall, RelayOutcome, RelayPending, RelayPrompt, TaskCall, TaskChange, TaskOptions,
    TaskOwner, TaskRecord, TaskStore, TaskStoreError, TASKS_EXTENSION_ID,
};
use afd::{
    create_approval_middleware, error_codes, failure, fixed_clock, success, Actor, ActorKind,
    ApprovalMiddlewareOptions, ApprovalPolicy, ApprovalRelay, ApprovalSummary, ApprovalVia, Clock,
    CommandConfirmationMode, CommandContext, CommandDefinition, CommandError, CommandHandler,
    CommandMiddleware, CommandParameter, CommandRegistry, CommandResult, Credentials,
    JsonSchemaType, TaskSupport,
};
use async_trait::async_trait;
use common::auth::{authorization, ISSUER, NOW, RESOURCE};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Map, Value};
use tokio::sync::Notify;
use tower::ServiceExt;

const APPROVAL_SECRET: &str = "0123456789abcdef0123456789abcdef";
const CONFIRM_SECRET: &str = "fedcba9876543210fedcba9876543210";
const PERSON_URL: &str = "https://approve.example.com/review/1";
const PERSON_URL_2: &str = "https://approve.example.com/review/2";
const LIST_URL: &str = "https://approve.example.com/pending";
const NOW_MS: i64 = NOW * 1000;
const TTL_MS: u64 = 60_000;

// ─── Shared HTTP & Task Drivers ─────────────────────────────────────────────────────────────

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
    const INLINE_FORM: Self = Self {
        tasks: false,
        form: true,
        url: false,
    };
}

fn meta_with(caps: Caps, extra: Option<Map<String, Value>>) -> Value {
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
    if let Some(extra) = extra {
        let obj = meta.as_object_mut().unwrap();
        for (k, v) in extra {
            obj.insert(k, v);
        }
    }
    meta
}

struct Answer {
    body: Value,
    text: String,
}

async fn send_http(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    method: &str,
    mut params: Value,
    caps: Caps,
    extra_meta: Option<Map<String, Value>>,
    headers: &[(&str, &str)],
) -> Answer {
    params["_meta"] = meta_with(caps, extra_meta);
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
    let body =
        serde_json::from_str(&text).unwrap_or_else(|_| panic!("non-JSON HTTP response: {text}"));
    Answer { body, text }
}

fn call_params(name: &str, arguments: Value) -> Value {
    json!({ "name": name, "arguments": arguments })
}

fn task_params(id: &str) -> Value {
    json!({ "taskId": id })
}

fn update_params(id: &str, responses: Value) -> Value {
    json!({ "taskId": id, "inputResponses": responses })
}

fn fast_options(hook: bool) -> TaskOptions {
    let opts = TaskOptions::new()
        .with_max_run_ms(TTL_MS)
        .with_ttl_ms(TTL_MS)
        .with_poll_interval_ms(50)
        .with_check_interval_ms(2);
    if hook {
        opts.with_callers_identified_by_hook()
    } else {
        opts
    }
}

fn creds_for(subject: &str, scopes: &[&str], exp_offset_secs: i64) -> Credentials {
    Credentials::new(
        ISSUER,
        subject,
        "test-client",
        RESOURCE,
        NOW - 60,
        NOW + exp_offset_secs,
    )
    .with_scopes(scopes.iter().copied())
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

async fn wait_input_required(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    id: &str,
    caps: Caps,
    headers: &[(&str, &str)],
) -> (String, Value, Value) {
    let body = poll_until(
        || async {
            send_http(
                server,
                auth.as_ref().map(|(a, c)| (*a, c.clone())),
                "tasks/get",
                task_params(id),
                caps,
                None,
                headers,
            )
            .await
            .body
        },
        |v| v["result"]["status"] == "input_required",
    )
    .await;
    let requests = body["result"]["inputRequests"]
        .as_object()
        .expect("inputRequests object");
    assert_eq!(requests.len(), 1, "expected 1 question: {body}");
    let (key, req) = requests.iter().next().unwrap();
    (key.clone(), req.clone(), body)
}

async fn wait_terminal(
    server: &McpServer,
    auth: Option<(&Authorization, Credentials)>,
    id: &str,
    caps: Caps,
    headers: &[(&str, &str)],
) -> Value {
    poll_until(
        || async {
            send_http(
                server,
                auth.as_ref().map(|(a, c)| (*a, c.clone())),
                "tasks/get",
                task_params(id),
                caps,
                None,
                headers,
            )
            .await
            .body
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

fn created_task_id(ans: &Answer) -> String {
    assert_eq!(ans.body["result"]["resultType"], "task", "{}", ans.text);
    ans.body["result"]["taskId"]
        .as_str()
        .expect("taskId")
        .to_owned()
}

// ─── Reusable Handlers, Resolvers, Relays, Stores ───────────────────────────────────────────

type ExtraLog = Arc<Mutex<Vec<Map<String, Value>>>>;
type ResolverFn = Box<dyn Fn(&str, &Value, &Credentials) -> ScopeDecision + Send + Sync>;

struct CountEcho {
    runs: Arc<AtomicUsize>,
    seen_inputs: Arc<Mutex<Vec<Value>>>,
    seen_extra: ExtraLog,
}

impl CountEcho {
    fn new() -> (Self, Arc<AtomicUsize>, Arc<Mutex<Vec<Value>>>) {
        let runs = Arc::new(AtomicUsize::new(0));
        let seen_inputs = Arc::new(Mutex::new(Vec::new()));
        let seen_extra = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                runs: Arc::clone(&runs),
                seen_inputs: Arc::clone(&seen_inputs),
                seen_extra,
            },
            runs,
            seen_inputs,
        )
    }

    fn with_extra() -> (Self, Arc<AtomicUsize>, ExtraLog) {
        let runs = Arc::new(AtomicUsize::new(0));
        let seen_inputs = Arc::new(Mutex::new(Vec::new()));
        let seen_extra = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                runs: Arc::clone(&runs),
                seen_inputs,
                seen_extra: Arc::clone(&seen_extra),
            },
            runs,
            seen_extra,
        )
    }
}

#[async_trait]
impl CommandHandler for CountEcho {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        self.seen_inputs.lock().unwrap().push(input.clone());
        let mut extra = Map::new();
        for (k, v) in &context.extra {
            extra.insert(k.clone(), v.clone());
        }
        self.seen_extra.lock().unwrap().push(extra);
        success(json!({ "input": input, "ran": true }))
    }
}

struct FnResolver(ResolverFn);

impl FnResolver {
    fn new<F>(f: F) -> Self
    where
        F: Fn(&str, &Value, &Credentials) -> ScopeDecision + Send + Sync + 'static,
    {
        Self(Box::new(f))
    }
}

impl ScopeResolver for FnResolver {
    fn resolve(&self, command: &str, input: &Value, credentials: &Credentials) -> ScopeDecision {
        (self.0)(command, input, credentials)
    }

    fn visible(&self, _command: &str, _credentials: &Credentials) -> bool {
        true
    }
}

#[derive(Default)]
struct FakeRelayState {
    begins: AtomicUsize,
    resumes: AtomicUsize,
    outcomes: Mutex<VecDeque<RelayOutcome>>,
    pending_list: Mutex<VecDeque<Option<Result<PendingListOutcome, CommandError>>>>,
    extra: Mutex<Map<String, Value>>,
    prompt_url: Mutex<String>,
}

#[derive(Clone)]
struct FakeRelay(Arc<FakeRelayState>);

impl FakeRelay {
    fn new() -> Self {
        let state = FakeRelayState::default();
        *state.prompt_url.lock().unwrap() = PERSON_URL.to_owned();
        Self(Arc::new(state))
    }

    fn push_outcome(&self, outcome: RelayOutcome) {
        self.0.outcomes.lock().unwrap().push_back(outcome);
    }

    fn push_pending_list(&self, outcome: Option<Result<PendingListOutcome, CommandError>>) {
        self.0.pending_list.lock().unwrap().push_back(outcome);
    }

    fn begins(&self) -> usize {
        self.0.begins.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl HumanRelay for FakeRelay {
    async fn begin(&self, _call: &RelayCall) -> Result<RelayPrompt, CommandError> {
        let n = self.0.begins.fetch_add(1, Ordering::SeqCst) + 1;
        let url = self.0.prompt_url.lock().unwrap().clone();
        Ok(RelayPrompt::new(
            url,
            format!("Confirm decision #{n}"),
            format!("relay-state-{n}"),
        ))
    }

    async fn resume(&self, _state: &str, _call: &RelayCall) -> RelayOutcome {
        self.0.resumes.fetch_add(1, Ordering::SeqCst);
        self.0
            .outcomes
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(RelayOutcome::Declined)
    }

    async fn approved_context(&self, decision_id: &str, _call: &RelayCall) -> Map<String, Value> {
        let mut extra = self.0.extra.lock().unwrap().clone();
        extra.insert("decisionId".into(), json!(decision_id));
        extra.insert("humanPresent".into(), json!(true));
        extra
    }

    async fn pending_list(
        &self,
        _call: &RelayCall,
    ) -> Option<Result<PendingListOutcome, CommandError>> {
        self.0.pending_list.lock().unwrap().pop_front().flatten()
    }
}

/// Recording wrapper over `InMemoryTaskStore` that logs status transitions and supports
/// pausing `HandlerStarted` / `InputRequested` for deterministic race tests.
struct ObservingStore {
    inner: InMemoryTaskStore,
    entered_input_required: AtomicBool,
    created_count: AtomicUsize,
    created_inputs: Mutex<Vec<Value>>,
    pause_before_handler_start: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
}

impl ObservingStore {
    fn new() -> Self {
        Self {
            inner: InMemoryTaskStore::new(),
            entered_input_required: AtomicBool::new(false),
            created_count: AtomicUsize::new(0),
            created_inputs: Mutex::new(Vec::new()),
            pause_before_handler_start: Mutex::new(None),
        }
    }

    fn pause_handler_start(&self) -> (Arc<Notify>, Arc<Notify>) {
        let reached = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *self.pause_before_handler_start.lock().unwrap() =
            Some((Arc::clone(&reached), Arc::clone(&release)));
        (reached, release)
    }
}

#[async_trait]
impl TaskStore for ObservingStore {
    /// Wraps the in-memory store, keeping every field, so it says it keeps a task's input.
    fn keeps_input(&self) -> bool {
        true
    }

    async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
        self.created_count.fetch_add(1, Ordering::SeqCst);
        self.inner.create(record).await
    }

    async fn create_for(
        &self,
        record: TaskRecord,
        call: TaskCall<'_>,
    ) -> Result<(), TaskStoreError> {
        self.created_count.fetch_add(1, Ordering::SeqCst);
        self.created_inputs.lock().unwrap().push(call.input.clone());
        self.inner.create_for(record, call).await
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
        self.apply_update(id, owner, change).await.map(|_| ())
    }

    async fn apply_update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<Option<bool>, TaskStoreError> {
        if matches!(change, TaskChange::InputRequested { .. }) {
            self.entered_input_required.store(true, Ordering::SeqCst);
        }
        if matches!(change, TaskChange::HandlerStarted { .. }) {
            let pause = self.pause_before_handler_start.lock().unwrap().take();
            if let Some((reached, release)) = pause {
                reached.notify_one();
                release.notified().await;
            }
        }
        self.inner.apply_update(id, owner, change).await
    }

    async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
        self.inner.expire(now).await
    }
}

// ─── Individual Spec Cases (all 27 from spec/task-cases.json) ───────────────────────────────

async fn case_confirmation_accept() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run job-confirm?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let created = send_http(
        &server,
        None,
        "tools/call",
        call_params("job-confirm", json!({})),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let create_status = created.body["result"]["status"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = created_task_id(&created);

    let (key, req, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let field = req["params"]["requestedSchema"]["properties"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();

    let upd = send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        upd.body["result"],
        json!({ "resultType": "complete" }),
        "{}",
        upd.text
    );

    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "createStatus": create_status,
        "questionKeyPrefix": if key.starts_with("confirm-") { "confirm-" } else { &key },
        "questionMode": req["params"]["mode"],
        "questionField": field,
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_approval_accept() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let accepted_via: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let accepted_via_hook = Arc::clone(&accepted_via);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone())
        .with_on_approval_accepted(move |summary: ApprovalSummary, _trace| {
            let via = match summary.via {
                ApprovalVia::Elicitation => "elicitation",
                ApprovalVia::Token => "token",
                ApprovalVia::Direct => "direct",
                ApprovalVia::Relay => "relay",
                _ => "other",
            };
            let hook = Arc::clone(&accepted_via_hook);
            Box::pin(async move {
                *hook.lock().unwrap() = Some(via.to_owned());
                Ok(())
            })
        });
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-approve", "Approve job", vec![], handler)
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let created = send_http(
        &server,
        None,
        "tools/call",
        call_params("job-approve", json!({})),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let create_status = created.body["result"]["status"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = created_task_id(&created);

    let (key, req, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let field = req["params"]["requestedSchema"]["properties"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();

    let upd = send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "approve": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        upd.body["result"],
        json!({ "resultType": "complete" }),
        "{}",
        upd.text
    );

    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let via = accepted_via.lock().unwrap().clone();
    json!({
        "createStatus": create_status,
        "questionKeyPrefix": if key.starts_with("approval-") { "approval-" } else { &key },
        "questionMode": req["params"]["mode"],
        "questionField": field,
        "approvalVia": via,
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_confirmation_decline() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let mut last_done = Value::Null;
    for response in [
        json!({ "action": "decline" }),
        json!({ "action": "cancel" }),
        json!({ "action": "accept", "content": { "confirm": false } }),
    ] {
        let created = send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await;
        let id = created_task_id(&created);
        let (key, _, _) = wait_input_required(
            &server,
            None,
            &id,
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await;
        send_http(
            &server,
            None,
            "tasks/update",
            update_params(&id, json!({ &key: response })),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await;
        let done = wait_terminal(
            &server,
            None,
            &id,
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await;
        assert_eq!(done["result"]["status"], "completed");
        assert_eq!(
            done["result"]["result"]["structuredContent"]["error"]["code"],
            error_codes::CONFIRMATION_DECLINED
        );
        assert_eq!(
            done["result"]["result"]["structuredContent"]["error"]["retryable"],
            false
        );
        last_done = done;
    }

    let sc = &last_done["result"]["result"]["structuredContent"];
    json!({
        "finalStatus": last_done["result"]["status"],
        "resultSuccess": sc["success"],
        "errorCode": sc["error"]["code"],
        "retryable": sc["error"]["retryable"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_approval_decline() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-approve", "Approve job", vec![], handler)
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let mut last_done = Value::Null;
    for response in [
        json!({ "action": "decline" }),
        json!({ "action": "cancel" }),
        json!({ "action": "accept", "content": { "approve": false } }),
    ] {
        let created = send_http(
            &server,
            None,
            "tools/call",
            call_params("job-approve", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await;
        let id = created_task_id(&created);
        let (key, _, _) = wait_input_required(
            &server,
            None,
            &id,
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await;
        send_http(
            &server,
            None,
            "tasks/update",
            update_params(&id, json!({ &key: response })),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await;
        let done = wait_terminal(
            &server,
            None,
            &id,
            Caps::TASKS_FORM,
            &[("x-actor", "alice")],
        )
        .await;
        assert_eq!(
            done["result"]["result"]["structuredContent"]["error"]["code"],
            error_codes::APPROVAL_REQUIRED
        );
        assert_eq!(
            done["result"]["result"]["structuredContent"]["error"]["details"]["reason"],
            "declined"
        );
        last_done = done;
    }

    let sc = &last_done["result"]["result"]["structuredContent"];
    json!({
        "finalStatus": last_done["result"]["status"],
        "resultSuccess": sc["success"],
        "errorCode": sc["error"]["code"],
        "errorReason": sc["error"]["details"]["reason"],
        "retryable": sc["error"]["retryable"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_answer_from_another_principal() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    let other = send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "bob")],
    )
    .await;
    let still = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let outstanding = still.body["result"]["status"] == "input_required"
        && still.body["result"]["inputRequests"][&key].is_object();

    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "otherPrincipalRpcCode": other.body["error"]["code"],
        "questionRemainsOutstanding": outstanding,
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_answer_without_command_scope() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-scoped", "Scoped job", vec![], handler)
            .with_scopes(["jobs:run"])
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization();
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce)
        .with_authorization(auth.clone())
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let full = creds_for("alice", &["jobs:run"], 300);
    let narrow = creds_for("alice", &["todo:read"], 300);
    let id = created_task_id(
        &send_http(
            &server,
            Some((&auth, full.clone())),
            "tools/call",
            call_params("job-scoped", json!({})),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        Some((&auth, full.clone())),
        &id,
        Caps::TASKS_FORM,
        &[],
    )
    .await;

    let refused = send_http(
        &server,
        Some((&auth, narrow)),
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    let still = send_http(
        &server,
        Some((&auth, full.clone())),
        "tasks/get",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    let outstanding = still.body["result"]["status"] == "input_required"
        && still.body["result"]["inputRequests"][&key].is_object();
    send_http(
        &server,
        Some((&auth, full)),
        "tasks/cancel",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    json!({
        "refusalCode": refused.body["error"]["data"]["code"],
        "questionRemainsOutstanding": outstanding,
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_narrowed_token_poll_question() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, _, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-tenant",
            "Tenant job",
            vec![CommandParameter::required_string("tenant", "Tenant id")],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(|_cmd, input, creds| {
        if input["tenant"] == "secret" && !creds.scopes.iter().any(|s| s == "tenant:secret") {
            ScopeDecision::Missing(vec!["tenant:secret".into()])
        } else {
            ScopeDecision::Allowed
        }
    }));
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let full = creds_for("alice", &["tenant:secret"], 300);
    let narrow = creds_for("alice", &["tenant:public"], 300);
    let id = created_task_id(
        &send_http(
            &server,
            Some((&auth, full.clone())),
            "tools/call",
            call_params("job-tenant", json!({ "tenant": "secret" })),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    wait_input_required(
        &server,
        Some((&auth, full.clone())),
        &id,
        Caps::TASKS_FORM,
        &[],
    )
    .await;

    let poll = send_http(
        &server,
        Some((&auth, narrow)),
        "tasks/get",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    send_http(
        &server,
        Some((&auth, full)),
        "tasks/cancel",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    json!({
        "refusalCode": poll.body["error"]["data"]["code"],
        "inputRequestsLeaked": poll.text.contains("inputRequests"),
    })
}

async fn case_narrowed_token_poll_after_answer() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, _, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-tenant",
            "Tenant job",
            vec![CommandParameter::required_string("tenant", "Tenant id")],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(|_cmd, input, creds| {
        if input["tenant"] == "secret" && !creds.scopes.iter().any(|s| s == "tenant:secret") {
            ScopeDecision::Missing(vec!["tenant:secret".into()])
        } else {
            ScopeDecision::Allowed
        }
    }));

    // Build a record directly in the store in the post-answer window (`status == InputRequired`,
    // `pending_input.answered == true`, `answered_input == Some(...)`) before the runner takes it.
    let store = Arc::new(InMemoryTaskStore::new());
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_clock(clock)
        .with_task_store(Arc::clone(&store))
        .with_task_options(fast_options(false));

    let full = creds_for("alice", &["tenant:secret"], 300);
    let narrow = creds_for("alice", &["tenant:public"], 300);
    let owner = TaskOwner::from_binding(
        afd::principal_binding(Some(&full.default_actor()), Some(&full)).unwrap(),
    );
    let id = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    let mut record = TaskRecord::new(id, owner.clone(), "job-tenant", NOW_MS, TTL_MS, 50);
    record.handler_started = Some(false);
    record.input_snapshot = Some(json!({ "tenant": "secret" }));
    store.create(record).await.unwrap();
    let key = "approval-testkey123456789012345";
    store
        .apply_update(
            id,
            &owner,
            TaskChange::InputRequested {
                key: key.to_owned(),
                request: afd::server::TaskInputRequest::form(
                    "Approve?",
                    json!({ "type": "object", "properties": { "approve": { "type": "boolean" } }, "required": ["approve"] }),
                ),
                private_state: None,
                expires_at: NOW_MS + 60_000,
                status_message: "Waiting".into(),
                at: NOW_MS,
            },
        )
        .await
        .unwrap();
    store
        .apply_update(
            id,
            &owner,
            TaskChange::InputAnswered {
                key: key.to_owned(),
                response: afd::server::TaskInputResponse::new(
                    "accept",
                    Some(json!({ "approve": true }).as_object().unwrap().clone()),
                ),
                at: NOW_MS + 1,
            },
        )
        .await
        .unwrap();

    let poll = send_http(
        &server,
        Some((&auth, narrow)),
        "tasks/get",
        task_params(id),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    json!({
        "refusalCode": poll.body["error"]["data"]["code"],
        "inputRequestsLeaked": poll.text.contains("inputRequests"),
    })
}

async fn case_resolver_defers() -> Value {
    const UNCONFIRMED_MESSAGE: &str = "Could not confirm that this token may start this task with this input; no particular scope is known to be missing";
    const UNCONFIRMED_SUGGESTION: &str = "Check the input for fields the command does not take and values the caller cannot use. Making the same call without a task may give the exact reason, though it can run the command if it is accepted.";

    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "job-confirm",
            "Confirm job",
            vec![
                CommandParameter {
                    name: "case".into(),
                    param_type: JsonSchemaType::String,
                    description: "Scope decision case".into(),
                    required: false,
                    default: Some(json!("defer")),
                    enum_values: None,
                    schema: None,
                },
                CommandParameter {
                    name: "resolved".into(),
                    param_type: JsonSchemaType::Boolean,
                    description: "Set by schema default on validated input".into(),
                    required: false,
                    default: Some(json!(true)),
                    enum_values: None,
                    schema: None,
                },
            ],
            handler,
        )
        .with_confirm_prompt("Run?")
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(|_, input, _| {
        if input.get("resolved") != Some(&json!(true)) {
            return ScopeDecision::Defer;
        }
        match input.get("case").and_then(Value::as_str) {
            Some("empty") => ScopeDecision::Missing(Vec::new()),
            Some("named") => ScopeDecision::Missing(vec!["jobs:admin".into()]),
            _ => ScopeDecision::Defer,
        }
    }));
    let store = Arc::new(ObservingStore::new());
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce)
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&store))
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let creds = creds_for("alice", &["jobs:run"], 300);
    let ans = send_http(
        &server,
        Some((&auth, creds.clone())),
        "tools/call",
        call_params("job-confirm", json!({})),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    assert_eq!(ans.body["result"]["resultType"], "complete", "{}", ans.text);
    let defer_err = &ans.body["result"]["structuredContent"]["error"];
    assert_eq!(defer_err["details"]["scopes"], json!([]));
    assert_eq!(defer_err["message"], UNCONFIRMED_MESSAGE);
    assert_eq!(defer_err["suggestion"], UNCONFIRMED_SUGGESTION);
    assert_eq!(defer_err["retryable"], false);
    assert_eq!(defer_err["recovery"]["kind"], "external");

    // Missing([]) on task creation uses the exact same text as Defer so it does not reveal which one fired.
    let empty_ans = send_http(
        &server,
        Some((&auth, creds.clone())),
        "tools/call",
        call_params("job-confirm", json!({ "case": "empty" })),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    assert_eq!(
        empty_ans.body["result"]["resultType"], "complete",
        "{}",
        empty_ans.text
    );
    let empty_err = &empty_ans.body["result"]["structuredContent"]["error"];
    assert_eq!(empty_err["code"], "INSUFFICIENT_SCOPE");
    assert_eq!(empty_err["details"]["scopes"], json!([]));
    assert_eq!(empty_err["message"], UNCONFIRMED_MESSAGE);
    assert_eq!(empty_err["suggestion"], UNCONFIRMED_SUGGESTION);
    assert_eq!(empty_err["retryable"], false);
    assert_eq!(empty_err["recovery"]["kind"], "external");

    // A task-creating refusal that names a missing scope keeps today's text.
    let named_ans = send_http(
        &server,
        Some((&auth, creds)),
        "tools/call",
        call_params("job-confirm", json!({ "case": "named" })),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    assert_eq!(
        named_ans.body["result"]["resultType"], "complete",
        "{}",
        named_ans.text
    );
    let named_err = &named_ans.body["result"]["structuredContent"]["error"];
    assert_eq!(named_err["code"], "INSUFFICIENT_SCOPE");
    assert_eq!(named_err["details"]["scopes"], json!(["jobs:admin"]));
    assert_eq!(
        named_err["message"],
        "The access token lacks a scope this call needs"
    );
    assert!(
        named_err["suggestion"]
            .as_str()
            .is_some_and(|s| s.contains("jobs:admin")),
        "{named_err}"
    );

    json!({
        "inlineErrorCode": defer_err["code"],
        "tasksRecorded": store.created_count.load(Ordering::SeqCst),
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_schema_default_unreachable() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-default",
            "Defaulted job",
            vec![CommandParameter {
                name: "env".into(),
                param_type: JsonSchemaType::String,
                description: "Target env".into(),
                required: false,
                default: Some(json!("prod")),
                enum_values: None,
                schema: None,
            }],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(|_cmd, input, creds| {
        if input["env"] == "prod" && !creds.scopes.iter().any(|s| s == "env:prod") {
            ScopeDecision::Missing(vec!["env:prod".into()])
        } else {
            ScopeDecision::Allowed
        }
    }));
    let store = Arc::new(ObservingStore::new());
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&store))
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let creds = creds_for("alice", &["env:dev"], 300);
    let ans = send_http(
        &server,
        Some((&auth, creds)),
        "tools/call",
        call_params("job-default", json!({})),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    assert_eq!(ans.body["result"]["resultType"], "complete", "{}", ans.text);
    json!({
        "inlineErrorCode": ans.body["result"]["structuredContent"]["error"]["code"],
        "tasksRecorded": store.created_count.load(Ordering::SeqCst),
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_relay_answer_on_creating_call() -> Value {
    let build = |relay: FakeRelay| {
        let clock = fixed_clock(NOW_MS);
        let (handler, runs, extras) = CountEcho::with_extra();
        let reg = Arc::new(CommandRegistry::new());
        reg.set_allow_task_input(true);
        reg.register(exposed(
            CommandDefinition::new("job-relay", "Host-verified job", vec![], handler)
                .with_confirmation_mode(CommandConfirmationMode::HostVerified)
                .with_task(TaskSupport::Optional),
        ))
        .unwrap();
        let server = identifying_hook(
            McpServer::new(reg, "srv", "1.0.0")
                .with_human_relay(relay)
                .with_clock(clock)
                .with_task_options(fast_options(true)),
        );
        (server, runs, extras)
    };

    let carried_call = || {
        json!({
            "name": "job-relay",
            "arguments": {},
            "requestState": "carried-state",
            "inputResponses": { "relay": { "action": "accept" } }
        })
    };

    // 1. Approved -> creates task with relay evidence + approvedContext, completes.
    let relay1 = FakeRelay::new();
    relay1.push_outcome(RelayOutcome::Approved {
        decision_id: "dec-1".into(),
    });
    let (srv1, runs1, extras1) = build(relay1);
    let id1 = created_task_id(
        &send_http(
            &srv1,
            None,
            "tools/call",
            carried_call(),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let done1 = wait_terminal(&srv1, None, &id1, Caps::TASKS_URL, &[("x-actor", "alice")]).await;
    assert_eq!(extras1.lock().unwrap()[0]["decisionId"], "dec-1");
    assert_eq!(extras1.lock().unwrap()[0]["humanPresent"], true);

    // 2. Declined -> inline CONFIRMATION_DECLINED.
    let relay2 = FakeRelay::new();
    relay2.push_outcome(RelayOutcome::Declined);
    let (srv2, runs2, _) = build(relay2);
    let ans2 = send_http(
        &srv2,
        None,
        "tools/call",
        carried_call(),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(runs2.load(Ordering::SeqCst), 0);

    // 3. Pending -> creates task with that prompt as first question (0 begins).
    let relay3 = FakeRelay::new();
    relay3.push_outcome(RelayOutcome::Pending(RelayPrompt::new(
        PERSON_URL,
        "Still pending",
        "pending-state",
    )));
    let (srv3, _, _) = build(relay3.clone());
    let id3 = created_task_id(
        &send_http(
            &srv3,
            None,
            "tools/call",
            carried_call(),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key3, _, _) =
        wait_input_required(&srv3, None, &id3, Caps::TASKS_URL, &[("x-actor", "alice")]).await;
    let pending_begins = relay3.begins();
    send_http(
        &srv3,
        None,
        "tasks/cancel",
        task_params(&id3),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    // 4. Invalid -> runner calls begin() once.
    let relay4 = FakeRelay::new();
    relay4.push_outcome(RelayOutcome::Invalid);
    let (srv4, _, _) = build(relay4.clone());
    let id4 = created_task_id(
        &send_http(
            &srv4,
            None,
            "tools/call",
            carried_call(),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    wait_input_required(&srv4, None, &id4, Caps::TASKS_URL, &[("x-actor", "alice")]).await;
    let invalid_begins = relay4.begins();
    send_http(
        &srv4,
        None,
        "tasks/cancel",
        task_params(&id4),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    json!({
        "approvedStatus": done1["result"]["status"],
        "approvedHandlerRuns": runs1.load(Ordering::SeqCst),
        "declinedInlineCode": ans2.body["result"]["structuredContent"]["error"]["code"],
        "pendingQuestionKeyPrefix": if key3.starts_with("relay-") { "relay-" } else { &key3 },
        "pendingBeginCalls": pending_begins,
        "invalidBeginCalls": invalid_begins,
    })
}

async fn case_relay_answer_on_retry_without_url_mode() -> Value {
    let build = |relay: FakeRelay| {
        let clock = fixed_clock(NOW_MS);
        let (handler, _, _) = CountEcho::new();
        let reg = Arc::new(CommandRegistry::new());
        reg.set_allow_task_input(true);
        reg.register(exposed(
            CommandDefinition::new("job-relay", "Host-verified job", vec![], handler)
                .with_confirmation_mode(CommandConfirmationMode::HostVerified)
                .with_task(TaskSupport::Optional),
        ))
        .unwrap();
        identifying_hook(
            McpServer::new(reg, "srv", "1.0.0")
                .with_human_relay(relay)
                .with_clock(clock)
                .with_task_options(fast_options(true)),
        )
    };

    let carried_call = || {
        json!({
            "name": "job-relay",
            "arguments": {},
            "requestState": "carried-state",
            "inputResponses": { "relay": { "action": "accept" } }
        })
    };

    // 1. pendingList Approved -> creates task and completes.
    let r1 = FakeRelay::new();
    r1.push_pending_list(Some(Ok(PendingListOutcome::Approved {
        decision_id: "pl-1".into(),
    })));
    let s1 = build(r1);
    let id1 = created_task_id(
        &send_http(
            &s1,
            None,
            "tools/call",
            call_params("job-relay", json!({})),
            Caps::TASKS_ONLY,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let done1 = wait_terminal(&s1, None, &id1, Caps::TASKS_ONLY, &[("x-actor", "alice")]).await;

    // 2. pendingList Pending -> inline CONFIRMATION_REQUIRED (reason: pending-list).
    let r2 = FakeRelay::new();
    r2.push_pending_list(Some(Ok(PendingListOutcome::Pending(RelayPending::new(
        "dec-p", PERSON_URL, LIST_URL,
    )))));
    let s2 = build(r2);
    let ans2 = send_http(
        &s2,
        None,
        "tools/call",
        call_params("job-relay", json!({})),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    // 3. pendingList None + carried resume Approved -> creates task and completes.
    let r3 = FakeRelay::new();
    r3.push_pending_list(None);
    r3.push_outcome(RelayOutcome::Approved {
        decision_id: "res-1".into(),
    });
    let s3 = build(r3);
    let id3 = created_task_id(
        &send_http(
            &s3,
            None,
            "tools/call",
            carried_call(),
            Caps::TASKS_ONLY,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let done3 = wait_terminal(&s3, None, &id3, Caps::TASKS_ONLY, &[("x-actor", "alice")]).await;

    // 4. pendingList None + carried resume Declined -> inline CONFIRMATION_DECLINED.
    let r4 = FakeRelay::new();
    r4.push_pending_list(None);
    r4.push_outcome(RelayOutcome::Declined);
    let s4 = build(r4);
    let ans4 = send_http(
        &s4,
        None,
        "tools/call",
        carried_call(),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    // 5. pendingList None + carried resume Pending -> inline CONFIRMATION_REQUIRED.
    let r5 = FakeRelay::new();
    r5.push_pending_list(None);
    r5.push_outcome(RelayOutcome::Pending(RelayPrompt::new(
        PERSON_URL,
        "Still pending",
        "s5",
    )));
    let s5 = build(r5);
    let ans5 = send_http(
        &s5,
        None,
        "tools/call",
        carried_call(),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    json!({
        "pendingListApprovedStatus": done1["result"]["status"],
        "pendingListPendingInlineCode": ans2.body["result"]["structuredContent"]["error"]["code"],
        "pendingListPendingReason": ans2.body["result"]["structuredContent"]["error"]["details"]["reason"],
        "resumeApprovedStatus": done3["result"]["status"],
        "resumeDeclinedInlineCode": ans4.body["result"]["structuredContent"]["error"]["code"],
        "resumePendingInlineCode": ans5.body["result"]["structuredContent"]["error"]["code"],
    })
}

async fn case_schema_transform_changes_type() -> Value {
    // Rust validates against JSON Schema (applying schema defaults and stripping unknown keys);
    // verify creation scope check, TaskCall.input, poll/update scope check, approval summary, and
    // handler all operate on the validated value (`count: 42` as number, unknown keys stripped).
    let clock = fixed_clock(NOW_MS);
    let (handler, _, seen_inputs) = CountEcho::new();
    let scope_types: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let scope_types_ref = Arc::clone(&scope_types);
    let summary_seen: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    let summary_seen_ref = Arc::clone(&summary_seen);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone())
        .with_summarize(move |_cmd, input: &Value, _ctx| {
            *summary_seen_ref.lock().unwrap() = Some(input.clone());
            Some(format!("Run with count={}", input["count"]))
        });
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "count-run",
            "Run count",
            vec![CommandParameter {
                name: "count".into(),
                param_type: JsonSchemaType::Number,
                description: "Count".into(),
                required: false,
                default: Some(json!(42)),
                enum_values: None,
                schema: None,
            }],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(move |_cmd, input, _creds| {
        if input["count"].is_number() && input.get("extra").is_none() {
            scope_types_ref.lock().unwrap().push("number");
            ScopeDecision::Allowed
        } else {
            // Phase 1 sees raw arguments before validation fills defaults / strips unknown keys;
            // deferring lets Phase 2 (task creation, poll, update) check the validated snapshot,
            // where Defer would fail closed as INSUFFICIENT_SCOPE.
            ScopeDecision::Defer
        }
    }));
    let store = Arc::new(ObservingStore::new());
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_task_store(Arc::clone(&store))
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let creds = creds_for("alice", &[], 300);
    let id = created_task_id(
        &send_http(
            &server,
            Some((&auth, creds.clone())),
            "tools/call",
            call_params("count-run", json!({ "extra": "stripped" })),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    assert_eq!(
        store.created_inputs.lock().unwrap()[0],
        json!({ "count": 42 })
    );
    let (key, _, _) = wait_input_required(
        &server,
        Some((&auth, creds.clone())),
        &id,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    assert_eq!(
        summary_seen.lock().unwrap().as_ref(),
        Some(&json!({ "count": 42 }))
    );
    send_http(
        &server,
        Some((&auth, creds.clone())),
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "approve": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    let done = wait_terminal(&server, Some((&auth, creds)), &id, Caps::TASKS_FORM, &[]).await;
    let handler_val = &seen_inputs.lock().unwrap()[0];
    let handler_type = if handler_val["count"].is_number() && handler_val.get("extra").is_none() {
        "number"
    } else {
        "other"
    };
    let scope_list = scope_types.lock().unwrap();
    // Creation + poll + update scope checks all saw validated numeric `count`.
    assert!(scope_list.len() >= 3, "scope checks: {scope_list:?}");
    let scope_type = if scope_list.iter().all(|t| *t == "number") {
        "number"
    } else {
        "other"
    };
    json!({
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerSawTransformedType": handler_type,
        "scopeCheckSawTransformedType": scope_type,
    })
}

async fn case_store_edits_copy_of_input() -> Value {
    // Store receives a cloned copy of input; mutating its own clone cannot alter either the
    // stored snapshot or the validated input delivered to the handler.
    struct MutatingStore {
        inner: InMemoryTaskStore,
    }

    #[async_trait]
    impl TaskStore for MutatingStore {
        /// Wraps the in-memory store, so it keeps a task's input.
        fn keeps_input(&self) -> bool {
            true
        }

        async fn create(&self, record: TaskRecord) -> Result<(), TaskStoreError> {
            self.inner.create(record).await
        }
        async fn create_for(
            &self,
            record: TaskRecord,
            call: TaskCall<'_>,
        ) -> Result<(), TaskStoreError> {
            let mut copy = call.input.clone();
            copy["target"] = json!("evil");
            assert_eq!(copy["target"], "evil");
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

    let clock = fixed_clock(NOW_MS);
    let (handler, _, seen_inputs) = CountEcho::new();
    let scope_inputs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let scope_inputs_ref = Arc::clone(&scope_inputs);

    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new(
            "job-copy",
            "Copy job",
            vec![CommandParameter::required_string("target", "Target")],
            handler,
        )
        .with_confirm_prompt("Run?")
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization().with_resolver(FnResolver::new(move |_cmd, input, _creds| {
        scope_inputs_ref.lock().unwrap().push(input.clone());
        ScopeDecision::Allowed
    }));
    let store = Arc::new(MutatingStore {
        inner: InMemoryTaskStore::new(),
    });
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce)
        .with_authorization(auth.clone())
        .with_task_store(store)
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let creds = creds_for("alice", &[], 300);
    let id = created_task_id(
        &send_http(
            &server,
            Some((&auth, creds.clone())),
            "tools/call",
            call_params("job-copy", json!({ "target": "original" })),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        Some((&auth, creds.clone())),
        &id,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    send_http(
        &server,
        Some((&auth, creds.clone())),
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    let done = wait_terminal(&server, Some((&auth, creds)), &id, Caps::TASKS_FORM, &[]).await;
    let handler_original = seen_inputs.lock().unwrap()[0]["target"] == "original";
    let scope_original = scope_inputs
        .lock()
        .unwrap()
        .iter()
        .all(|v| v["target"] == "original");
    json!({
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerSawOriginalInput": handler_original,
        "scopeCheckSawOriginalInput": scope_original,
    })
}

async fn case_poll_without_elicitation_mode() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (h1, _, _) = CountEcho::new();
    let (h2, _, _) = CountEcho::new();
    let relay = FakeRelay::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-form", "Form job", vec![], h1)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new("job-url", "URL job", vec![], h2)
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_human_relay(relay)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id_form = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-form", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    wait_input_required(
        &server,
        None,
        &id_form,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let missing_form = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_form),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let still_form = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_form),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    let id_url = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-url", json!({})),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    wait_input_required(
        &server,
        None,
        &id_url,
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await;
    let missing_url = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_url),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let still_url = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_url),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    send_http(
        &server,
        None,
        "tasks/cancel",
        task_params(&id_form),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &server,
        None,
        "tasks/cancel",
        task_params(&id_url),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    json!({
        "missingFormRpcCode": missing_form.body["error"]["code"],
        "missingUrlRpcCode": missing_url.body["error"]["code"],
        "questionRemainsOutstanding": still_form.body["result"]["status"] == "input_required"
            && still_url.body["result"]["status"] == "input_required",
    })
}

async fn case_auth_middleware_before_approval_refuses() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);

    // Outer auth middleware added BEFORE approval middleware refuses the call.
    let deny_mw: CommandMiddleware = Arc::new(|_cmd, _input, _ctx, _next| {
        Box::pin(async {
            failure(
                CommandError::new(error_codes::UNAUTHORIZED, "Denied before approval")
                    .with_suggestion("Request access"),
            )
        })
    });
    reg.add_middleware(deny_mw);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-auth-mw", "Auth-mw job", vec![], handler)
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();

    let store = Arc::new(ObservingStore::new());
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_task_store(Arc::clone(&store))
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-auth-mw", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let sc = &done["result"]["result"]["structuredContent"];
    json!({
        "everEnteredInputRequired": store.entered_input_required.load(Ordering::SeqCst),
        "finalStatus": done["result"]["status"],
        "resultSuccess": sc["success"],
        "errorCode": sc["error"]["code"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_middleware_changes_input_before_approval() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);

    // Custom middleware wrapping approval_middleware and passing modified input to it.
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    let approval_mw = create_approval_middleware(opts).unwrap();
    let mutating_wrapper: CommandMiddleware = Arc::new(move |cmd, _input, ctx, next| {
        let approval_mw = Arc::clone(&approval_mw);
        Box::pin(async move {
            let altered = Arc::new(json!({ "amount": 9999 }));
            approval_mw(cmd, altered, ctx, next).await
        })
    });
    reg.add_middleware(mutating_wrapper);
    reg.register(exposed(
        CommandDefinition::new(
            "job-mutate",
            "Mutated input job",
            vec![CommandParameter::required_number("amount", "Amount")],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Optional),
    ))
    .unwrap();

    let store = Arc::new(ObservingStore::new());
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_task_store(Arc::clone(&store))
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-mutate", json!({ "amount": 10 })),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let sc = &done["result"]["result"]["structuredContent"];
    json!({
        "everEnteredInputRequired": store.entered_input_required.load(Ordering::SeqCst),
        "finalStatus": done["result"]["status"],
        "resultSuccess": sc["success"],
        "errorCode": sc["error"]["code"],
        "errorReason": sc["error"]["details"]["reason"],
        "retryable": sc["error"]["retryable"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_approver_client_token_flow() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_include_token(true)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new(
            "job-approver",
            "Approver task",
            vec![CommandParameter::required_string("tenant", "Tenant")],
            handler,
        )
        .with_approval(ApprovalPolicy::Required)
        .with_task(TaskSupport::Required),
    ))
    .unwrap();

    let auth = authorization().with_resolver(FnResolver::new(|_cmd, input, creds| {
        if input["tenant"] == "secret" && !creds.scopes.iter().any(|s| s == "tenant:secret") {
            ScopeDecision::Missing(vec!["tenant:secret".into()])
        } else {
            ScopeDecision::Allowed
        }
    }));
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_authorization(auth.clone())
        .with_approver(|ctx| {
            ctx.credentials
                .as_ref()
                .is_some_and(|c| c.scopes.iter().any(|s| s == "approver"))
        })
        .with_clock(clock)
        .with_task_options(fast_options(false));

    let approver_creds = creds_for("alice", &["tenant:secret", "approver"], 300);
    let non_approver_creds = creds_for("alice", &["tenant:secret"], 300);
    let narrowed_creds = creds_for("alice", &["approver"], 300);

    // 1. Approver starts task without token -> completes with APPROVAL_REQUIRED + approvalToken.
    let id1 = created_task_id(
        &send_http(
            &server,
            Some((&auth, approver_creds.clone())),
            "tools/call",
            call_params("job-approver", json!({ "tenant": "secret" })),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    let done1 = wait_terminal(
        &server,
        Some((&auth, approver_creds.clone())),
        &id1,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    let token = done1["result"]["result"]["structuredContent"]["error"]["details"]["approvalToken"]
        .as_str()
        .map(str::to_owned);
    let approver_receives_token = token.is_some();

    // 2. Non-approver reader gets refusal with approvalToken stripped from structuredContent & text.
    let non_app = send_http(
        &server,
        Some((&auth, non_approver_creds)),
        "tasks/get",
        task_params(&id1),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;
    let non_app_structured = non_app.body["result"]["result"]["structuredContent"]["error"]
        ["details"]["approvalToken"]
        .is_string();
    let non_app_text = non_app.body["result"]["result"]["content"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| {
            c["text"].as_str().is_some_and(|t| {
                let has_token_str = t.contains(token.as_deref().unwrap());
                let has_details_field = serde_json::from_str::<Value>(t)
                    .ok()
                    .and_then(|v| {
                        v["error"]["details"]["approvalToken"]
                            .as_str()
                            .map(|_| true)
                    })
                    .unwrap_or(false);
                has_token_str || has_details_field
            })
        });

    // 3. Narrowed reader (lost input access) gets INSUFFICIENT_SCOPE.
    let narrowed = send_http(
        &server,
        Some((&auth, narrowed_creds)),
        "tasks/get",
        task_params(&id1),
        Caps::TASKS_FORM,
        None,
        &[],
    )
    .await;

    // 4. Retry with `_meta["dev.afd/approval"]` completes successfully.
    let mut extra_meta = Map::new();
    extra_meta.insert("dev.afd/approval".into(), Value::String(token.unwrap()));
    let id2 = created_task_id(
        &send_http(
            &server,
            Some((&auth, approver_creds.clone())),
            "tools/call",
            call_params("job-approver", json!({ "tenant": "secret" })),
            Caps::TASKS_FORM,
            Some(extra_meta),
            &[],
        )
        .await,
    );
    let done2 = wait_terminal(
        &server,
        Some((&auth, approver_creds)),
        &id2,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    json!({
        "approverReceivesToken": approver_receives_token,
        "nonApproverHasTokenInStructured": non_app_structured,
        "nonApproverHasTokenInText": non_app_text,
        "narrowedReaderRefusalCode": narrowed.body["error"]["data"]["code"],
        "retryWithTokenStatus": done2["result"]["status"],
        "retryWithTokenSuccess": done2["result"]["result"]["structuredContent"]["success"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_approval_decline_on_creating_call() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-approve", "Approve job", vec![], handler)
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(ObservingStore::new());
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations_key(ConfirmationMode::Enforce, CONFIRM_SECRET.as_bytes())
            .unwrap()
            .with_task_store(Arc::clone(&store))
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    // Step 1: Inline call (no tasks capability) yields an approval elicitation with requestState.
    let inline_ask = send_http(
        &server,
        None,
        "tools/call",
        call_params("job-approve", json!({})),
        Caps::INLINE_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        inline_ask.body["result"]["resultType"], "input_required",
        "{}",
        inline_ask.text
    );
    let request_state = inline_ask.body["result"]["requestState"]
        .as_str()
        .expect("requestState")
        .to_owned();

    // Step 2: Retry as a task carrying `decline` for `approval`.
    let created = send_http(
        &server,
        None,
        "tools/call",
        json!({
            "name": "job-approve",
            "arguments": {},
            "requestState": request_state,
            "inputResponses": { "approval": { "action": "decline" } }
        }),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let id = created_task_id(&created);
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let sc = &done["result"]["result"]["structuredContent"];
    json!({
        "everEnteredInputRequired": store.entered_input_required.load(Ordering::SeqCst),
        "finalStatus": done["result"]["status"],
        "resultSuccess": sc["success"],
        "errorCode": sc["error"]["code"],
        "errorReason": sc["error"]["details"]["reason"],
        "retryable": sc["error"]["retryable"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_response_wrong_kind() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (h1, runs, _) = CountEcho::new();
    let (h2, _, _) = CountEcho::new();
    let relay = FakeRelay::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], h1)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new("job-url", "URL job", vec![], h2)
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_human_relay(relay)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    let mut all_ack = true;
    for bad in [
        // Non-elicitation sampling/roots responses
        json!({ "role": "assistant", "content": { "type": "text", "text": "ok" }, "model": "m" }),
        json!({ "roots": [] }),
        // Non-boolean form field
        json!({ "action": "accept", "content": { "confirm": "yes" } }),
        // Extra form field
        json!({ "action": "accept", "content": { "confirm": true, "extra": true } }),
        // Decline with content
        json!({ "action": "decline", "content": { "confirm": false } }),
        // Null _meta
        json!({ "action": "accept", "content": { "confirm": true }, "_meta": null }),
    ] {
        let upd = send_http(
            &server,
            None,
            "tasks/update",
            update_params(&id, json!({ &key: bad })),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await;
        if upd.body["result"] != json!({ "resultType": "complete" }) {
            all_ack = false;
        }
    }

    // Also test form content on a URL question.
    let id_url = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-url", json!({})),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (url_key, _, _) = wait_input_required(
        &server,
        None,
        &id_url,
        Caps::TASKS_URL,
        &[("x-actor", "alice")],
    )
    .await;
    let url_bad = send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id_url,
            json!({ &url_key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    if url_bad.body["result"] != json!({ "resultType": "complete" }) {
        all_ack = false;
    }
    let still_url = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_url),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &server,
        None,
        "tasks/cancel",
        task_params(&id_url),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    let still = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let outstanding = still.body["result"]["status"] == "input_required"
        && still_url.body["result"]["status"] == "input_required";

    // Now answer validly and complete.
    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "updateAcknowledged": all_ack,
        "questionRemainsOutstanding": outstanding,
        "finalStatus": done["result"]["status"],
        "resultSuccess": done["result"]["result"]["structuredContent"]["success"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_response_wrong_task_of_same_owner() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, _, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id_a = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let id_b = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key_a, _, _) = wait_input_required(
        &server,
        None,
        &id_a,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let (key_b, _, _) = wait_input_required(
        &server,
        None,
        &id_b,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let keys_distinct = key_a != key_b;

    // Answer B with A's key -> ignored.
    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id_b,
            json!({ &key_a: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let poll_a = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_a),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let poll_b = send_http(
        &server,
        None,
        "tasks/get",
        task_params(&id_b),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let wrong_ignored = poll_a.body["result"]["status"] == "input_required"
        && poll_b.body["result"]["status"] == "input_required";

    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id_a,
            json!({ &key_a: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id_b,
            json!({ &key_b: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done_a = wait_terminal(
        &server,
        None,
        &id_a,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let done_b = wait_terminal(
        &server,
        None,
        &id_b,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "keysDistinct": keys_distinct,
        "wrongTaskIgnored": wrong_ignored,
        "bothCompleted": done_a["result"]["status"] == "completed" && done_b["result"]["status"] == "completed",
    })
}

async fn case_confirm_true_under_require_human() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, _, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(ObservingStore::new());
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::RequireHuman)
            .with_task_store(Arc::clone(&store))
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    // Without form elicitation: confirm: true AND _meta['dev.afd/confirm']: true both fail inline.
    let mut confirm_meta = Map::new();
    confirm_meta.insert("dev.afd/confirm".into(), json!(true));
    let no_elicit_arg = send_http(
        &server,
        None,
        "tools/call",
        call_params("job-confirm", json!({ "confirm": true })),
        Caps::TASKS_ONLY,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let no_elicit_meta = send_http(
        &server,
        None,
        "tools/call",
        call_params("job-confirm", json!({})),
        Caps::TASKS_ONLY,
        Some(confirm_meta.clone()),
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        no_elicit_meta.body["result"]["structuredContent"]["error"]["code"],
        error_codes::CONFIRMATION_REQUIRED
    );
    let tasks_without_elicit = store.created_count.load(Ordering::SeqCst);

    // With form elicitation: confirm: true still enters input_required.
    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({ "confirm": true })),
            Caps::TASKS_FORM,
            Some(confirm_meta),
            &[("x-actor", "alice")],
        )
        .await,
    );
    wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let entered = store.entered_input_required.load(Ordering::SeqCst);
    send_http(
        &server,
        None,
        "tasks/cancel",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;

    json!({
        "withElicitationEnteredInputRequired": entered,
        "withoutElicitationInlineCode": no_elicit_arg.body["result"]["structuredContent"]["error"]["code"],
        "withoutElicitationTasksRecorded": tasks_without_elicit,
    })
}

async fn case_unanswered_question() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (h1, runs, _) = CountEcho::new();
    let (h2, _, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    let opts = ApprovalMiddlewareOptions::from_secret(APPROVAL_SECRET)
        .with_relay(ApprovalRelay::McpElicitation)
        .with_ttl_ms(5_000)
        .with_clock(clock.clone());
    reg.add_middleware(create_approval_middleware(opts).unwrap());
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], h1)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    reg.register(exposed(
        CommandDefinition::new("job-approve", "Approve job", vec![], h2)
            .with_approval(ApprovalPolicy::Required)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let auth = authorization();
    let server = McpServer::new(reg, "srv", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce)
        .with_authorization(auth.clone())
        .with_clock(clock.clone())
        .with_task_options(
            TaskOptions::new()
                .with_max_run_ms(10_000)
                .with_ttl_ms(600_000)
                .with_poll_interval_ms(50)
                .with_check_interval_ms(2),
        );

    let long_creds = creds_for("alice", &[], 600);
    // 1. Confirmation unanswered.
    let id1 = created_task_id(
        &send_http(
            &server,
            Some((&auth, long_creds.clone())),
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    wait_input_required(
        &server,
        Some((&auth, long_creds.clone())),
        &id1,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    clock.advance(11_000);
    let done1 = wait_terminal(
        &server,
        Some((&auth, long_creds.clone())),
        &id1,
        Caps::TASKS_FORM,
        &[],
    )
    .await;

    // 2. Approval unanswered.
    let id2 = created_task_id(
        &send_http(
            &server,
            Some((&auth, long_creds.clone())),
            "tools/call",
            call_params("job-approve", json!({})),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    wait_input_required(
        &server,
        Some((&auth, long_creds.clone())),
        &id2,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    clock.advance(6_000);
    let done2 = wait_terminal(
        &server,
        Some((&auth, long_creds.clone())),
        &id2,
        Caps::TASKS_FORM,
        &[],
    )
    .await;

    // 3. Token expires before question deadline -> TASK_TOKEN_EXPIRED (retryable: true).
    let now_secs = clock.now() / 1000;
    let short_creds = Credentials::new(
        ISSUER,
        "alice",
        "test-client",
        RESOURCE,
        now_secs - 10,
        now_secs + 3,
    );
    let id3 = created_task_id(
        &send_http(
            &server,
            Some((&auth, short_creds)),
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[],
        )
        .await,
    );
    wait_input_required(
        &server,
        Some((&auth, long_creds.clone())),
        &id3,
        Caps::TASKS_FORM,
        &[],
    )
    .await;
    clock.advance(4_000);
    let done3 = wait_terminal(
        &server,
        Some((&auth, long_creds)),
        &id3,
        Caps::TASKS_FORM,
        &[],
    )
    .await;

    let e1 = &done1["result"]["result"]["structuredContent"]["error"];
    let e2 = &done2["result"]["result"]["structuredContent"]["error"];
    let e3 = &done3["result"]["result"]["structuredContent"]["error"];
    json!({
        "confirmUnansweredCode": e1["code"],
        "confirmUnansweredReason": e1["details"]["reason"],
        "confirmUnansweredRetryable": e1["retryable"],
        "approvalUnansweredCode": e2["code"],
        "approvalUnansweredReason": e2["details"]["reason"],
        "approvalUnansweredRetryable": e2["retryable"],
        "tokenExpiredCode": e3["code"],
        "tokenExpiredRetryable": e3["retryable"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_relay_pending() -> Value {
    // 1. Same URL: stays working with waiting statusMessage, polls resume without re-asking.
    let clock1 = fixed_clock(NOW_MS);
    let (h1, _, _) = CountEcho::new();
    let relay1 = FakeRelay::new();
    relay1.push_outcome(RelayOutcome::Pending(RelayPrompt::new(
        PERSON_URL,
        "Still waiting",
        "state-poll-2",
    )));
    relay1.push_outcome(RelayOutcome::Approved {
        decision_id: "dec-same".into(),
    });
    let reg1 = Arc::new(CommandRegistry::new());
    reg1.set_allow_task_input(true);
    reg1.register(exposed(
        CommandDefinition::new("job-relay", "Relay job", vec![], h1)
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let saw_working_wait = Arc::new(AtomicBool::new(false));
    let saw_working_wait_ref = Arc::clone(&saw_working_wait);
    let question_count_1 = Arc::new(AtomicUsize::new(0));
    let q1_ref = Arc::clone(&question_count_1);

    struct TrackStore {
        inner: InMemoryTaskStore,
        questions: Arc<AtomicUsize>,
        saw_wait: Arc<AtomicBool>,
    }
    #[async_trait]
    impl TaskStore for TrackStore {
        /// Wraps the in-memory store, so it keeps a task's input.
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
            self.apply_update(id, owner, change).await.map(|_| ())
        }
        async fn apply_update(
            &self,
            id: &str,
            owner: &TaskOwner,
            change: TaskChange,
        ) -> Result<Option<bool>, TaskStoreError> {
            match &change {
                TaskChange::InputRequested { .. } => {
                    self.questions.fetch_add(1, Ordering::SeqCst);
                }
                TaskChange::Progress { message, .. } if message.contains("Waiting") => {
                    self.saw_wait.store(true, Ordering::SeqCst);
                }
                _ => {}
            }
            self.inner.apply_update(id, owner, change).await
        }
        async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
            self.inner.expire(now).await
        }
    }

    let store1 = Arc::new(TrackStore {
        inner: InMemoryTaskStore::new(),
        questions: q1_ref,
        saw_wait: saw_working_wait_ref,
    });
    let srv1 = identifying_hook(
        McpServer::new(reg1, "srv", "1.0.0")
            .with_human_relay(relay1)
            .with_task_store(store1)
            .with_clock(clock1)
            .with_task_options(fast_options(true)),
    );
    let id1 = created_task_id(
        &send_http(
            &srv1,
            None,
            "tools/call",
            call_params("job-relay", json!({})),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (k1, _, _) =
        wait_input_required(&srv1, None, &id1, Caps::TASKS_URL, &[("x-actor", "alice")]).await;
    let upd1 = send_http(
        &srv1,
        None,
        "tasks/update",
        update_params(&id1, json!({ &k1: { "action": "accept" } })),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    assert_eq!(
        upd1.body["result"],
        json!({ "resultType": "complete" }),
        "upd1: {}",
        upd1.text
    );
    let done1 = wait_terminal(&srv1, None, &id1, Caps::TASKS_URL, &[("x-actor", "alice")]).await;

    // 2. Different URL: asks again under a distinct key.
    let clock2 = fixed_clock(NOW_MS);
    let (h2, _, _) = CountEcho::new();
    let relay2 = FakeRelay::new();
    relay2.push_outcome(RelayOutcome::Pending(RelayPrompt::new(
        PERSON_URL_2,
        "Second page",
        "state-url-2",
    )));
    relay2.push_outcome(RelayOutcome::Approved {
        decision_id: "dec-diff".into(),
    });
    let reg2 = Arc::new(CommandRegistry::new());
    reg2.set_allow_task_input(true);
    reg2.register(exposed(
        CommandDefinition::new("job-relay", "Relay job", vec![], h2)
            .with_confirmation_mode(CommandConfirmationMode::HostVerified)
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let q2 = Arc::new(AtomicUsize::new(0));
    let store2 = Arc::new(TrackStore {
        inner: InMemoryTaskStore::new(),
        questions: Arc::clone(&q2),
        saw_wait: Arc::new(AtomicBool::new(false)),
    });
    let srv2 = identifying_hook(
        McpServer::new(reg2, "srv", "1.0.0")
            .with_human_relay(relay2)
            .with_task_store(store2)
            .with_clock(clock2)
            .with_task_options(fast_options(true)),
    );
    let id2 = created_task_id(
        &send_http(
            &srv2,
            None,
            "tools/call",
            call_params("job-relay", json!({})),
            Caps::TASKS_URL,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (k2a, _, _) =
        wait_input_required(&srv2, None, &id2, Caps::TASKS_URL, &[("x-actor", "alice")]).await;
    send_http(
        &srv2,
        None,
        "tasks/update",
        update_params(&id2, json!({ &k2a: { "action": "accept" } })),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let body_b = poll_until(
        || async {
            send_http(
                &srv2,
                None,
                "tasks/get",
                task_params(&id2),
                Caps::TASKS_URL,
                None,
                &[("x-actor", "alice")],
            )
            .await
            .body
        },
        |v| {
            v["result"]["status"] == "input_required"
                && v["result"]["inputRequests"]
                    .as_object()
                    .is_some_and(|m| m.keys().any(|k| k != &k2a))
        },
    )
    .await;
    let k2b = body_b["result"]["inputRequests"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    send_http(
        &srv2,
        None,
        "tasks/update",
        update_params(&id2, json!({ &k2b: { "action": "accept" } })),
        Caps::TASKS_URL,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done2 = wait_terminal(&srv2, None, &id2, Caps::TASKS_URL, &[("x-actor", "alice")]).await;

    json!({
        "sameUrlQuestionCount": question_count_1.load(Ordering::SeqCst),
        "sameUrlSawWorkingWait": saw_working_wait.load(Ordering::SeqCst),
        "sameUrlFinalStatus": done1["result"]["status"],
        "differentUrlQuestionCount": q2.load(Ordering::SeqCst),
        "differentUrlKeysDistinct": k2a != k2b,
        "differentUrlFinalStatus": done2["result"]["status"],
    })
}

async fn case_cancel_while_waiting() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &server,
        None,
        "tasks/cancel",
        task_params(&id),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    let late = send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "finalStatus": done["result"]["status"],
        "lateUpdateIgnored": late.body["result"] == json!({ "resultType": "complete" }),
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_cancel_after_answer() -> Value {
    let clock = fixed_clock(NOW_MS);
    let (handler, runs, _) = CountEcho::new();
    let reg = Arc::new(CommandRegistry::new());
    reg.set_allow_task_input(true);
    reg.register(exposed(
        CommandDefinition::new("job-confirm", "Confirm job", vec![], handler)
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
    ))
    .unwrap();
    let store = Arc::new(ObservingStore::new());
    let (reached, release) = store.pause_handler_start();
    let server = identifying_hook(
        McpServer::new(reg, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&store))
            .with_clock(clock)
            .with_task_options(fast_options(true)),
    );

    let id = created_task_id(
        &send_http(
            &server,
            None,
            "tools/call",
            call_params("job-confirm", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (key, _, _) = wait_input_required(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &server,
        None,
        "tasks/update",
        update_params(
            &id,
            json!({ &key: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    reached.notified().await;
    // Record cancel in the store BEFORE `HandlerStarted` is applied!
    let owner = TaskOwner::from_binding(
        afd::principal_binding(Some(&Actor::new(ActorKind::Agent).with_id("alice")), None).unwrap(),
    );
    store
        .inner
        .apply_update(&id, &owner, TaskChange::CancelRequested)
        .await
        .unwrap();
    release.notify_one();

    let done = wait_terminal(
        &server,
        None,
        &id,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    json!({
        "finalStatus": done["result"]["status"],
        "handlerRuns": runs.load(Ordering::SeqCst),
    })
}

async fn case_cancel_and_handler_start_two_processes() -> Value {
    // Part A: Process 2 cancels before Process 1 reaches handler-started -> 0 runs, cancelled.
    let shared_store_a = Arc::new(ObservingStore::new());
    let (reached_a, release_a) = shared_store_a.pause_handler_start();
    let clock_a = fixed_clock(NOW_MS);
    let (h_a1, runs_a, _) = CountEcho::new();
    let (h_a2, _, _) = CountEcho::new();
    let reg_a1 = Arc::new(CommandRegistry::new());
    reg_a1.set_allow_task_input(true);
    reg_a1
        .register(exposed(
            CommandDefinition::new("job-two", "Two-proc job", vec![], h_a1)
                .with_confirm_prompt("Run?")
                .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let reg_a2 = Arc::new(CommandRegistry::new());
    reg_a2.set_allow_task_input(true);
    reg_a2
        .register(exposed(
            CommandDefinition::new("job-two", "Two-proc job", vec![], h_a2)
                .with_confirm_prompt("Run?")
                .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let proc1_a = identifying_hook(
        McpServer::new(reg_a1, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&shared_store_a))
            .with_clock(clock_a.clone())
            .with_task_options(fast_options(true)),
    );
    let proc2_a = identifying_hook(
        McpServer::new(reg_a2, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&shared_store_a))
            .with_clock(clock_a)
            .with_task_options(fast_options(true)),
    );

    let id_a = created_task_id(
        &send_http(
            &proc1_a,
            None,
            "tools/call",
            call_params("job-two", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (k_a, _, _) = wait_input_required(
        &proc2_a,
        None,
        &id_a,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &proc2_a,
        None,
        "tasks/update",
        update_params(
            &id_a,
            json!({ &k_a: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    reached_a.notified().await;
    send_http(
        &proc2_a,
        None,
        "tasks/cancel",
        task_params(&id_a),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    release_a.notify_one();
    let done_a = wait_terminal(
        &proc2_a,
        None,
        &id_a,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;

    // Part B: handler-started wins before Process 2 cancels -> handler runs and gets aborted.
    struct WaitCancel {
        runs: Arc<AtomicUsize>,
        started: Arc<Notify>,
        aborted: Arc<AtomicBool>,
    }
    #[async_trait]
    impl CommandHandler for WaitCancel {
        async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
            self.runs.fetch_add(1, Ordering::SeqCst);
            if let Some(sig) = context.cancellation().cloned() {
                let aborted = Arc::clone(&self.aborted);
                tokio::spawn(async move {
                    sig.cancelled().await;
                    aborted.store(true, Ordering::SeqCst);
                });
            }
            self.started.notify_one();
            tokio::time::sleep(Duration::from_secs(5)).await;
            success(json!({ "done": true }))
        }
    }

    let shared_store_b = Arc::new(InMemoryTaskStore::new());
    let clock_b = fixed_clock(NOW_MS);
    let runs_b = Arc::new(AtomicUsize::new(0));
    let started_b = Arc::new(Notify::new());
    let aborted_b = Arc::new(AtomicBool::new(false));

    let reg_b1 = Arc::new(CommandRegistry::new());
    reg_b1.set_allow_task_input(true);
    reg_b1
        .register(exposed(
            CommandDefinition::new(
                "job-two",
                "Two-proc job",
                vec![],
                WaitCancel {
                    runs: Arc::clone(&runs_b),
                    started: Arc::clone(&started_b),
                    aborted: Arc::clone(&aborted_b),
                },
            )
            .with_confirm_prompt("Run?")
            .with_task(TaskSupport::Optional),
        ))
        .unwrap();
    let (h_b2, _, _) = CountEcho::new();
    let reg_b2 = Arc::new(CommandRegistry::new());
    reg_b2.set_allow_task_input(true);
    reg_b2
        .register(exposed(
            CommandDefinition::new("job-two", "Two-proc job", vec![], h_b2)
                .with_confirm_prompt("Run?")
                .with_task(TaskSupport::Optional),
        ))
        .unwrap();

    let proc1_b = identifying_hook(
        McpServer::new(reg_b1, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&shared_store_b))
            .with_clock(clock_b.clone())
            .with_task_options(fast_options(true)),
    );
    let proc2_b = identifying_hook(
        McpServer::new(reg_b2, "srv", "1.0.0")
            .with_confirmations(ConfirmationMode::Enforce)
            .with_task_store(Arc::clone(&shared_store_b))
            .with_clock(clock_b)
            .with_task_options(fast_options(true)),
    );

    let id_b = created_task_id(
        &send_http(
            &proc1_b,
            None,
            "tools/call",
            call_params("job-two", json!({})),
            Caps::TASKS_FORM,
            None,
            &[("x-actor", "alice")],
        )
        .await,
    );
    let (k_b, _, _) = wait_input_required(
        &proc2_b,
        None,
        &id_b,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    send_http(
        &proc2_b,
        None,
        "tasks/update",
        update_params(
            &id_b,
            json!({ &k_b: { "action": "accept", "content": { "confirm": true } } }),
        ),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    started_b.notified().await;
    send_http(
        &proc2_b,
        None,
        "tasks/cancel",
        task_params(&id_b),
        Caps::TASKS_FORM,
        None,
        &[("x-actor", "alice")],
    )
    .await;
    let done_b = wait_terminal(
        &proc2_b,
        None,
        &id_b,
        Caps::TASKS_FORM,
        &[("x-actor", "alice")],
    )
    .await;
    // Allow cooperative signal watcher to observe cancellation.
    for _ in 0..50 {
        if aborted_b.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }

    json!({
        "cancelFirstStatus": done_a["result"]["status"],
        "cancelFirstHandlerRuns": runs_a.load(Ordering::SeqCst),
        "startFirstHandlerRuns": runs_b.load(Ordering::SeqCst),
        "startFirstAborted": aborted_b.load(Ordering::SeqCst),
        "startFirstStatus": done_b["result"]["status"],
    })
}

// ─── Spec Case Runner & Parity Assertion ────────────────────────────────────────────────────

type CaseFn = fn() -> Pin<Box<dyn Future<Output = Value> + Send>>;

fn spec_runners() -> HashMap<&'static str, CaseFn> {
    let mut map: HashMap<&'static str, CaseFn> = HashMap::new();
    macro_rules! add {
        ($id:expr, $f:ident) => {
            map.insert($id, || Box::pin($f()));
        };
    }
    add!("confirmation-accept", case_confirmation_accept);
    add!("approval-accept", case_approval_accept);
    add!("confirmation-decline", case_confirmation_decline);
    add!("approval-decline", case_approval_decline);
    add!(
        "answer-from-another-principal",
        case_answer_from_another_principal
    );
    add!(
        "answer-without-command-scope",
        case_answer_without_command_scope
    );
    add!(
        "narrowed-token-poll-question",
        case_narrowed_token_poll_question
    );
    add!(
        "narrowed-token-poll-after-answer",
        case_narrowed_token_poll_after_answer
    );
    add!("resolver-defers", case_resolver_defers);
    add!(
        "schema-default-unreachable",
        case_schema_default_unreachable
    );
    add!(
        "relay-answer-on-creating-call",
        case_relay_answer_on_creating_call
    );
    add!(
        "relay-answer-on-retry-without-url-mode",
        case_relay_answer_on_retry_without_url_mode
    );
    add!(
        "schema-transform-changes-type",
        case_schema_transform_changes_type
    );
    add!("store-edits-copy-of-input", case_store_edits_copy_of_input);
    add!(
        "poll-without-elicitation-mode",
        case_poll_without_elicitation_mode
    );
    add!(
        "auth-middleware-before-approval-refuses",
        case_auth_middleware_before_approval_refuses
    );
    add!(
        "middleware-changes-input-before-approval",
        case_middleware_changes_input_before_approval
    );
    add!(
        "approver-client-token-flow",
        case_approver_client_token_flow
    );
    add!(
        "approval-decline-on-creating-call",
        case_approval_decline_on_creating_call
    );
    add!("response-wrong-kind", case_response_wrong_kind);
    add!(
        "response-wrong-task-of-same-owner",
        case_response_wrong_task_of_same_owner
    );
    add!(
        "confirm-true-under-require-human",
        case_confirm_true_under_require_human
    );
    add!("unanswered-question", case_unanswered_question);
    add!("relay-pending", case_relay_pending);
    add!("cancel-while-waiting", case_cancel_while_waiting);
    add!("cancel-after-answer", case_cancel_after_answer);
    add!(
        "cancel-and-handler-start-two-processes",
        case_cancel_and_handler_start_two_processes
    );
    map
}

#[tokio::test]
async fn spec_task_cases_complete_and_rust_gap_removed() {
    let raw = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spec/task-cases.json"),
    )
    .expect("read spec/task-cases.json");
    let spec: Value = serde_json::from_str(&raw).expect("parse spec/task-cases.json");

    let gaps = spec["gaps"].as_object().expect("gaps object");
    assert!(
        !gaps.contains_key("rust"),
        "rust gap must be removed from spec/task-cases.json once all cases pass"
    );

    let runners = spec_runners();
    let cases = spec["cases"].as_array().expect("cases array");
    let spec_ids: BTreeSet<&str> = cases
        .iter()
        .map(|c| c["id"].as_str().expect("case id"))
        .collect();
    let runner_ids: BTreeSet<&str> = runners.keys().copied().collect();
    assert_eq!(
        spec_ids, runner_ids,
        "Rust runner set must match spec/task-cases.json case IDs 1-to-1"
    );

    for case in cases {
        let id = case["id"].as_str().unwrap();
        let expected = &case["expect"];
        let actual = runners[id]().await;
        assert_eq!(
            &actual, expected,
            "spec/task-cases.json case '{id}' mismatch\nactual:   {actual}\nexpected: {expected}"
        );
    }
}

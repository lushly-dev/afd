//! Single-command dispatch-order vectors (`spec/dispatch.md`, `spec/vectors/dispatch.json`).
//!
//! Runs every registry case through `CommandRegistry::execute` and, when the `server` feature is
//! enabled, every MCP case through `McpServer::with_confirmations`. Verifies that
//! `spec/vectors/dispatch.json`'s `gaps` lists no language.

#[cfg(feature = "server")]
mod common;
mod spec_vectors;

use std::sync::{Arc, Mutex};

use afd::context_fields::ContextField;
#[cfg(feature = "approval")]
use afd::{create_approval_middleware, ApprovalMiddlewareOptions};
use afd::{
    register_context_commands, success, Actor, ActorKind, ApprovalDecision, CommandContext,
    CommandDefinition, CommandHandler, CommandInterface, CommandMiddleware, CommandRegistry,
    CommandResult, ContextConfig, ExposeOptions,
};
use async_trait::async_trait;
use serde_json::{json, Value};

fn vectors() -> Value {
    spec_vectors::load("dispatch.json")
}

/// The file as an implementation of the core alone runs it (#2904, #4414).
fn core_vectors() -> Value {
    spec_vectors::load_for("dispatch.json", &[])
}

/// The cases `spec/registry.json`'s `parts` gives to the contexts, approvals and confirmations
/// profiles, which the core alone leaves out.
const PROFILE_CASES: [&str; 5] = [
    "out-of-context",
    "out-of-context-before-validation",
    "approval-required",
    "mcp-confirmation-required",
    "mcp-confirmation-acknowledged",
];

struct ScriptedHandler {
    behavior: String,
    hooks: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl CommandHandler for ScriptedHandler {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        self.hooks.lock().unwrap().push("handler".to_string());
        if self.behavior == "throw" {
            panic!("sensitive handler crash at /srv/secret");
        }
        success(input)
    }
}

fn interface_from(name: &str) -> CommandInterface {
    serde_json::from_value(json!(name)).unwrap_or_else(|error| panic!("interface {name}: {error}"))
}

fn actor_kind_from(name: &str) -> ActorKind {
    serde_json::from_value(json!(name)).unwrap_or_else(|error| panic!("actorKind {name}: {error}"))
}

fn build_registry(
    vectors: &Value,
    case: &Value,
    hooks: Arc<Mutex<Vec<String>>>,
) -> CommandRegistry {
    let surface = case["surface"].as_str().unwrap();
    let registry = CommandRegistry::new();
    for cmd in vectors["setup"]["commands"].as_array().unwrap() {
        let name = cmd["name"].as_str().unwrap();
        let description = cmd["description"].as_str().unwrap();
        let version = cmd["version"].as_str().unwrap();
        let expose: ExposeOptions = serde_json::from_value(cmd["expose"].clone()).unwrap();
        let mut def = CommandDefinition::new(
            name,
            description,
            vec![],
            ScriptedHandler {
                behavior: cmd["behavior"].as_str().unwrap().to_string(),
                hooks: Arc::clone(&hooks),
            },
        )
        .with_version(version)
        .with_expose(expose);
        if let Some(contexts) = cmd.get("contexts").and_then(Value::as_array) {
            def = def.with_contexts(
                contexts
                    .iter()
                    .map(|value| value.as_str().unwrap().to_string())
                    .collect::<Vec<_>>(),
            );
        }
        if let Some(prompt) = cmd.get("confirmPrompt").and_then(Value::as_str) {
            def = def.with_confirm_prompt(prompt);
        }
        if let Some("required") = cmd.get("approval").and_then(Value::as_str) {
            def = def.with_approval(ApprovalDecision::Required);
        }
        registry
            .register_with_schema(def, cmd["input"].clone())
            .unwrap();
    }

    // `setup.contextCommands: "plain"` (registry surface only): the context commands as plain
    // commands, with no tool surface and no bootstrap or help commands.
    if surface == "registry" && vectors["setup"]["contextCommands"] == json!("plain") {
        let contexts = vectors["setup"]["contexts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| ContextConfig::new(name.as_str().unwrap()))
            .collect();
        register_context_commands(&registry, contexts).unwrap();
    }

    if case.get("withContextFields").and_then(Value::as_bool) == Some(true) {
        let fields: Vec<ContextField> = vectors["setup"]["contextFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|field| {
                let mut cf = ContextField::new(
                    field["name"].as_str().unwrap(),
                    field["meta"].as_str().unwrap(),
                    field["schema"].clone(),
                );
                if field.get("required").and_then(Value::as_bool) == Some(true) {
                    cf = cf.with_required(true);
                }
                cf
            })
            .collect();
        registry.set_context_fields(fields).unwrap();
    }

    if case.get("middleware").and_then(Value::as_str) == Some("throw") {
        let h = Arc::clone(&hooks);
        let mw: CommandMiddleware = Arc::new(move |_, _, _, _| {
            let h = Arc::clone(&h);
            Box::pin(async move {
                h.lock().unwrap().push("mw1:before".to_string());
                panic!("sensitive middleware crash at /srv/secret");
            })
        });
        registry.add_middleware(mw);
    } else {
        let h1 = Arc::clone(&hooks);
        let mw1: CommandMiddleware = Arc::new(move |_name, _, context, next| {
            let h1 = Arc::clone(&h1);
            Box::pin(async move {
                h1.lock().unwrap().push("mw1:before".to_string());
                let res = next(context).await;
                h1.lock().unwrap().push("mw1:after".to_string());
                res
            })
        });
        let h2 = Arc::clone(&hooks);
        let mw2: CommandMiddleware = Arc::new(move |_name, _, context, next| {
            let h2 = Arc::clone(&h2);
            Box::pin(async move {
                h2.lock().unwrap().push("mw2:before".to_string());
                let res = next(context).await;
                h2.lock().unwrap().push("mw2:after".to_string());
                res
            })
        });
        registry.add_middleware(mw1);
        #[cfg(feature = "approval")]
        if case.get("withApprovalMiddleware").and_then(Value::as_bool) == Some(true) {
            let approval = create_approval_middleware(ApprovalMiddlewareOptions::new(
                "dispatch-vector-test-secret-key-32b",
                registry.list(),
            ))
            .expect("approval middleware");
            registry.add_middleware(approval);
        }
        registry.add_middleware(mw2);
    }

    registry
}

#[test]
fn dispatch_vectors_have_no_gaps() {
    spec_vectors::assert_no_gaps(&vectors());
}

#[tokio::test]
async fn registry_dispatch_vectors() {
    run_registry_cases(&vectors(), 13).await;
}

#[test]
fn the_core_alone_leaves_out_every_contexts_and_profile_case() {
    let full = vectors();
    let core = core_vectors();
    let setup = &core["setup"];
    assert!(setup.get("contexts").is_none());
    assert!(setup.get("contextCommands").is_none());
    let commands = setup["commands"].as_array().unwrap();
    assert!(commands
        .iter()
        .all(|command| command.get("contexts").is_none()));
    let cases = spec_vectors::cases(&core, &["cases"]);
    assert!(cases
        .iter()
        .all(|case| case["call"].get("activeContext").is_none()));
    for case in cases {
        assert!(!PROFILE_CASES.contains(&case["id"].as_str().unwrap()));
    }
    assert_eq!(
        cases.len(),
        full["cases"].as_array().unwrap().len() - PROFILE_CASES.len()
    );
    // The file on disk is not changed.
    assert_eq!(vectors(), full);
}

#[test]
fn registry_paths_pick_members_every_element_and_keyed_elements() {
    use spec_vectors::{remove, select, Slot};

    let mut data = json!({
        "a": [{ "id": "x", "b": 1 }, { "id": "y", "b": 2 }, { "id": 3 }, "text"],
        "c": { "d": 4 }
    });
    let member = |name: &str| Slot::Member(name.to_string());
    assert_eq!(select(&data, "c/d"), [vec![member("c"), member("d")]]);
    assert_eq!(select(&data, "a[*]/b").len(), 2);
    assert_eq!(
        select(&data, "a[id=y]"),
        [vec![member("a"), Slot::Element(1)]]
    );
    assert_eq!(
        select(&data, "a[id=3]"),
        [vec![member("a"), Slot::Element(2)]]
    );
    assert!(select(&data, "missing/b").is_empty());
    assert!(select(&data, "c[*]").is_empty());
    assert!(select(&data, "a[id]").is_empty());
    let slots = [select(&data, "a[*]/b"), select(&data, "c/d")].concat();
    remove(&mut data, &slots);
    assert_eq!(
        data,
        json!({ "a": [{ "id": "x" }, { "id": "y" }, { "id": 3 }, "text"], "c": {} })
    );
    let every = select(&data, "a[*]");
    remove(&mut data, &every);
    assert_eq!(data["a"], json!([]));

    // removeNames takes the listed names out of each list, and a claimed profile keeps its setup.
    let full = spec_vectors::load("tool-strategies.json");
    assert_eq!(
        spec_vectors::load_for("tool-strategies.json", &["contexts", "confirmations"]),
        full
    );
    let core = spec_vectors::load_for("tool-strategies.json", &[]);
    let context_tools = full["contextTools"].as_array().unwrap();
    let ttl = |file: &Value| {
        file["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|server| server["id"] == "ttl")
            .unwrap()["lists"][0]["tools"]
            .clone()
    };
    let kept: Vec<Value> = ttl(&full)
        .as_array()
        .unwrap()
        .iter()
        .filter(|tool| !context_tools.contains(tool))
        .cloned()
        .collect();
    assert!(kept.len() < ttl(&full).as_array().unwrap().len());
    assert_eq!(ttl(&core), Value::Array(kept));
}

/// Each core registry case keeps its expected result with the profiles' setup removed (#4414).
#[tokio::test]
async fn registry_dispatch_vectors_core_alone() {
    run_registry_cases(&core_vectors(), 13).await;
}

/// Run the file's registry cases, at least `minimum` of them.
async fn run_registry_cases(vectors: &Value, minimum: usize) {
    let mut executed = 0;

    for case in spec_vectors::cases(vectors, &["cases"]) {
        if case["surface"].as_str() != Some("registry") {
            continue;
        }
        let id = case["id"].as_str().unwrap();
        #[cfg(not(feature = "approval"))]
        if case.get("withApprovalMiddleware").and_then(Value::as_bool) == Some(true) {
            continue;
        }

        let hooks = Arc::new(Mutex::new(Vec::<String>::new()));
        let registry = build_registry(vectors, case, Arc::clone(&hooks));
        let on_command_calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let on_error_calls: Arc<Mutex<Vec<String>>> = Arc::default();
        {
            let calls = Arc::clone(&on_command_calls);
            let throws = case.get("onCommandThrows").and_then(Value::as_bool) == Some(true);
            registry.set_on_command(move |name, input, _result| {
                calls
                    .lock()
                    .unwrap()
                    .push((name.to_string(), input.clone()));
                if throws {
                    panic!("onCommand hook failure");
                }
            });
            let errors = Arc::clone(&on_error_calls);
            registry.set_on_error(move |error| {
                errors.lock().unwrap().push(error.to_string());
            });
        }
        let call = &case["call"];
        let mut context = CommandContext::new();
        if let Some(iface) = call.get("interface").and_then(Value::as_str) {
            context = context.with_interface(interface_from(iface));
        }
        if let Some(active) = call.get("activeContext").and_then(Value::as_str) {
            context = context.with_active_context(active);
        }
        if let Some(trace_id) = call.get("traceId").and_then(Value::as_str) {
            context = context.with_trace_id(trace_id);
        }
        if let Some(kind) = call.get("actorKind").and_then(Value::as_str) {
            context = context.with_actor(Actor::new(actor_kind_from(kind)));
        }
        if let Some(fields) = call.get("contextFields").and_then(Value::as_object) {
            for (k, v) in fields {
                context = context.with_extra(k, v.clone());
            }
        }

        let command_name = call["command"].as_str().unwrap();
        let raw_input = call["input"].clone();
        let result = registry
            .execute(command_name, raw_input.clone(), Some(context))
            .await;

        let expected = &case["expect"];
        assert!(expected["success"].is_boolean(), "{id}: expect.success");
        // `null` is no recovery (`spec/recovery.md`, "Engine errors").
        spec_vectors::assert_result(&spec_vectors::as_json(&result), expected, id);
        let expected_hooks: Vec<String> = expected["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_string())
            .collect();
        assert_eq!(*hooks.lock().unwrap(), expected_hooks, "{id}");

        let observed_on_command = on_command_calls.lock().unwrap();
        let observed_on_error = on_error_calls.lock().unwrap();
        if let Some(expect_on_command) = expected.get("onCommand").and_then(Value::as_bool) {
            assert_eq!(
                !observed_on_command.is_empty(),
                expect_on_command,
                "{id}: onCommand"
            );
        }
        if expected
            .get("onCommandSeesRawInput")
            .and_then(Value::as_bool)
            == Some(true)
        {
            assert_eq!(
                observed_on_command.as_slice(),
                &[(command_name.to_string(), raw_input)],
                "{id}: onCommand raw input"
            );
        }
        if let Some(expect_on_error) = expected.get("onError").and_then(Value::as_bool) {
            assert_eq!(
                !observed_on_error.is_empty(),
                expect_on_error,
                "{id}: onError"
            );
        }

        if let Some(stamped) = expected.get("stamped").and_then(Value::as_array) {
            let metadata = result
                .metadata
                .as_ref()
                .unwrap_or_else(|| panic!("{id}: expected stamped metadata"));
            for item in stamped {
                match item.as_str().unwrap() {
                    "executionTimeMs" => {
                        let ms = metadata
                            .execution_time_ms
                            .unwrap_or_else(|| panic!("{id}: missing executionTimeMs"));
                        assert!(ms >= 0.0, "{id}: negative executionTimeMs {ms}");
                    }
                    "commandVersion" => {
                        let expected_version = vectors["setup"]["commands"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|c| c["name"].as_str() == Some(command_name))
                            .and_then(|c| c["version"].as_str());
                        assert_eq!(
                            metadata.command_version.as_deref(),
                            expected_version,
                            "{id}: commandVersion"
                        );
                    }
                    "traceId" => {
                        assert_eq!(
                            metadata.trace_id.as_deref(),
                            call.get("traceId").and_then(Value::as_str),
                            "{id}: traceId"
                        );
                    }
                    "actorKind" => {
                        if let Some(kind) = call.get("actorKind").and_then(Value::as_str) {
                            assert_eq!(
                                metadata.actor_kind,
                                Some(actor_kind_from(kind)),
                                "{id}: actorKind"
                            );
                        }
                    }
                    other => panic!("{id}: unknown stamped field {other}"),
                }
            }
        }
        executed += 1;
    }

    assert!(
        executed >= minimum,
        "expected at least {minimum} registry cases to run, ran {executed}"
    );
}

#[cfg(feature = "server")]
#[tokio::test]
async fn mcp_dispatch_vectors() {
    run_mcp_cases(&vectors(), false, 3).await;
}

/// Each core MCP case keeps its expected result without confirmations enforced (#4414).
#[cfg(feature = "server")]
#[tokio::test]
async fn mcp_dispatch_vectors_core_alone() {
    run_mcp_cases(&core_vectors(), true, 1).await;
}

/// Run the file's MCP cases, at least `minimum` of them. Enforcing `confirmPrompt` is the
/// confirmations profile's, so the core alone leaves it off.
#[cfg(feature = "server")]
async fn run_mcp_cases(vectors: &Value, core_alone: bool, minimum: usize) {
    use afd::server::{ConfirmationMode, McpServer};
    use common::call_tool;

    let mut executed = 0;

    for case in spec_vectors::cases(vectors, &["cases"]) {
        if case["surface"].as_str() != Some("mcp") {
            continue;
        }
        let id = case["id"].as_str().unwrap();
        let hooks = Arc::new(Mutex::new(Vec::<String>::new()));
        let registry = build_registry(vectors, case, Arc::clone(&hooks));
        let mut server = McpServer::new(Arc::new(registry), "dispatch-vectors", "1.0.0");
        if !core_alone {
            server = server.with_confirmations(ConfirmationMode::Enforce);
        }

        let call = &case["call"];
        let mut args = json!({
            "command": call["command"],
            "input": call["input"],
        });
        if let Some(confirm) = call.get("confirm") {
            args["confirm"] = confirm.clone();
        }
        let result = call_tool(&server, "afd-call", args).await;

        let expected = &case["expect"];
        assert_eq!(result["success"], expected["success"], "{id}");
        // `null` is no recovery: the error carries no `recovery` member.
        spec_vectors::assert_result(&result, expected, id);
        let expected_hooks: Vec<String> = expected["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_string())
            .collect();
        assert_eq!(*hooks.lock().unwrap(), expected_hooks, "{id}");
        executed += 1;
    }

    assert!(
        executed >= minimum,
        "expected at least {minimum} MCP dispatch cases, ran {executed}"
    );
}

#[tokio::test]
async fn trace_id_vectors() {
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use afd::middleware::{create_auto_trace_id_middleware, TraceIdOptions};
    use afd::{
        execute_pipeline, BatchCommand, BatchRequest, CommandExecutor, PipelineRequest,
        PipelineStep, RandomSource,
    };

    struct ScriptedRandom {
        values: Vec<f64>,
        cursor: AtomicUsize,
    }

    impl RandomSource for ScriptedRandom {
        fn next(&self) -> f64 {
            let index = self.cursor.fetch_add(1, Ordering::SeqCst);
            self.values[index]
        }
    }

    struct TraceEcho {
        draws: Arc<Mutex<Vec<f64>>>,
        draw: bool,
    }

    #[async_trait]
    impl CommandHandler for TraceEcho {
        async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
            if self.draw {
                let sample = context.random.as_ref().expect("random").next();
                self.draws.lock().unwrap().push(sample);
            }
            success(json!({ "traceId": context.trace_id }))
        }
    }

    let vectors = vectors();
    let section = &vectors["traceId"];
    let pattern = regex::Regex::new(section["format"]["pattern"].as_str().unwrap()).unwrap();
    let expected_len = section["format"]["length"].as_u64().unwrap() as usize;
    let non_zero = section["format"]["nonZero"].as_bool().unwrap_or(false);
    let check_well_formed = |id: &str, case_id: &str| {
        assert_eq!(id.len(), expected_len, "{case_id}: bad length for {id}");
        assert!(pattern.is_match(id), "{case_id}: bad format for {id}");
        if non_zero {
            assert!(
                id.bytes().any(|byte| byte != b'0'),
                "{case_id}: trace id must be non-zero"
            );
        }
    };

    let cases = section["cases"].as_array().unwrap();
    assert!(cases.len() >= 6);

    for case in cases {
        let id = case["id"].as_str().unwrap();
        let run = &case["run"];
        let expect = &case["expect"];
        let kind = run["kind"].as_str().unwrap();
        let draws = Arc::new(Mutex::new(Vec::<f64>::new()));

        let registry = CommandRegistry::new();
        registry.add_middleware(create_auto_trace_id_middleware(TraceIdOptions::default()));
        registry
            .register(CommandDefinition::new(
                "item-echo",
                "Echo trace id",
                vec![],
                TraceEcho {
                    draws: Arc::clone(&draws),
                    draw: kind == "batch-random",
                },
            ))
            .unwrap();

        let mut seen: Vec<String> = Vec::new();
        let mut metadata_trace: Option<String> = None;

        match kind {
            "calls" => {
                let count = run["count"].as_u64().unwrap() as usize;
                for _ in 0..count {
                    let result = registry.execute("item-echo", json!({}), None).await;
                    assert!(result.success, "{id}");
                    seen.push(result.data.unwrap()["traceId"].as_str().unwrap().to_owned());
                }
            }
            "call" => {
                let trace = run["traceId"].as_str().unwrap();
                let result = registry
                    .execute(
                        "item-echo",
                        json!({}),
                        Some(CommandContext::new().with_trace_id(trace)),
                    )
                    .await;
                assert!(result.success, "{id}");
                seen.push(result.data.unwrap()["traceId"].as_str().unwrap().to_owned());
            }
            "batch" | "batch-random" => {
                let count = run["count"].as_u64().unwrap() as usize;
                let commands = (0..count)
                    .map(|_| BatchCommand::new("item-echo", json!({})))
                    .collect();
                let mut ctx = CommandContext::new();
                if let Some(trace) = run.get("traceId").and_then(Value::as_str) {
                    ctx = ctx.with_trace_id(trace);
                }
                if let Some(values) = run.get("random").and_then(Value::as_array) {
                    ctx = ctx.with_random(Arc::new(ScriptedRandom {
                        values: values.iter().map(|v| v.as_f64().unwrap()).collect(),
                        cursor: AtomicUsize::new(0),
                    }));
                }
                let result = registry
                    .execute_batch_with_context(BatchRequest::new(commands), ctx)
                    .await;
                assert!(result.success, "{id}");
                metadata_trace = result.metadata.and_then(|meta| meta.trace_id);
                for entry in result.results {
                    seen.push(
                        entry.result.data.unwrap()["traceId"]
                            .as_str()
                            .unwrap()
                            .to_owned(),
                    );
                }
            }
            "pipeline" => {
                let count = run["count"].as_u64().unwrap() as usize;
                let mut request = PipelineRequest::new(
                    (0..count).map(|_| PipelineStep::new("item-echo")).collect(),
                );
                if let Some(pipe_id) = run.get("id").and_then(Value::as_str) {
                    request.id = Some(pipe_id.to_owned());
                }
                let registry = Arc::new(registry);
                let executor: CommandExecutor = Arc::new(move |command, input, step_ctx| {
                    let registry = Arc::clone(&registry);
                    let mut ctx = CommandContext::new();
                    if let Some(trace) = step_ctx.get("traceId").and_then(Value::as_str) {
                        ctx = ctx.with_trace_id(trace);
                    }
                    Box::pin(async move { registry.execute(&command, input, Some(ctx)).await })
                });
                let mut base = std::collections::HashMap::new();
                if let Some(trace) = run.get("traceId").and_then(Value::as_str) {
                    base.insert("traceId".to_string(), json!(trace));
                }
                let result = execute_pipeline(&request, &executor, Some(base)).await;
                for step in result.steps {
                    seen.push(step.data.unwrap()["traceId"].as_str().unwrap().to_owned());
                }
            }
            other => panic!("{id}: unknown traceId vector kind {other}"),
        }

        if let Some(expected_trace) = expect.get("traceId").and_then(Value::as_str) {
            assert_eq!(seen, vec![expected_trace.to_owned()], "{id}");
        }
        if let Some(expected_meta) = expect.get("metadataTraceId").and_then(Value::as_str) {
            assert_eq!(metadata_trace.as_deref(), Some(expected_meta), "{id}");
        }
        if expect.get("metadataWellFormed") == Some(&json!(true)) {
            let meta = metadata_trace
                .as_deref()
                .unwrap_or_else(|| panic!("{id}: missing batch metadata traceId"));
            check_well_formed(meta, id);
        }
        if expect.get("metadataDistinctFromItems") == Some(&json!(true)) {
            let meta = metadata_trace.as_deref().unwrap();
            assert!(
                !seen.iter().any(|item| item == meta),
                "{id}: metadata equals item trace id"
            );
        }
        if expect.get("wellFormed") == Some(&json!(true)) {
            for trace in &seen {
                check_well_formed(trace, id);
            }
        }
        if let Some(distinct) = expect.get("distinctIds").and_then(Value::as_u64) {
            let unique: HashSet<&str> = seen.iter().map(String::as_str).collect();
            assert_eq!(unique.len(), distinct as usize, "{id}: {seen:?}");
        }
        if let Some(forbidden) = expect.get("neverContains").and_then(Value::as_array) {
            for trace in &seen {
                for needle in forbidden {
                    let needle = needle.as_str().unwrap();
                    assert!(
                        !trace.contains(needle),
                        "{id}: trace {trace} must not contain {needle}"
                    );
                }
            }
        }
        if let Some(expected_draws) = expect.get("handlerDraws").and_then(Value::as_array) {
            let expected_draws: Vec<f64> =
                expected_draws.iter().map(|v| v.as_f64().unwrap()).collect();
            assert_eq!(*draws.lock().unwrap(), expected_draws, "{id}");
        }
    }
}

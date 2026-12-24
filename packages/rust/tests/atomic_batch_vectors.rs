//! Specification-authored vectors and integration tests for atomic batches
//! (`spec/atomic-batch.md`, `spec/vectors/atomic-batch.json`, #276).

#![cfg(all(feature = "native", feature = "approval"))]

#[cfg(feature = "server")]
mod common;
mod spec_vectors;

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use afd::{
    create_approval_middleware, error_codes, failure, success, success_with,
    ApprovalMiddlewareOptions, ApprovalPolicy, BatchCommand, BatchOptions, BatchRequest,
    BatchResult, CancellationSignal, CommandContext, CommandDefinition, CommandError,
    CommandHandler, CommandParameter, CommandRegistry, CommandResult, ExposeOptions,
    IdempotencyOptions, IdempotencySupport, ResultOptions, RUST_SUPPORTED_PROFILES,
};
use async_trait::async_trait;
use serde_json::{json, Value};

fn vectors() -> Value {
    spec_vectors::load("atomic-batch.json")
}

struct FnHandler<F>(F);

#[async_trait]
impl<F, Fut> CommandHandler for FnHandler<F>
where
    F: Fn(Value, CommandContext) -> Fut + Send + Sync,
    Fut: std::future::Future<Output = CommandResult<Value>> + Send,
{
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        (self.0)(input, context).await
    }
}

fn handler<F, Fut>(f: F) -> FnHandler<F>
where
    F: Fn(Value, CommandContext) -> Fut + Send + Sync,
    Fut: std::future::Future<Output = CommandResult<Value>> + Send,
{
    FnHandler(f)
}

fn mcp_expose() -> ExposeOptions {
    ExposeOptions::new().with_mcp(true)
}

struct Harness {
    registry: CommandRegistry,
    executed: Arc<Mutex<Vec<String>>>,
    idempotency_keys: Arc<Mutex<Vec<Value>>>,
    peak_concurrency: Arc<AtomicUsize>,
}

fn undo_opts(cmd: &str, args: Value) -> ResultOptions<Value> {
    let undo_args = args
        .as_object()
        .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect());
    ResultOptions {
        undo_command: Some(cmd.to_owned()),
        undo_args,
        ..Default::default()
    }
}

fn build_harness() -> Harness {
    let executed = Arc::new(Mutex::new(Vec::<String>::new()));
    let idempotency_keys = Arc::new(Mutex::new(Vec::<Value>::new()));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));

    let registry = CommandRegistry::new();
    registry
        .set_idempotency(IdempotencyOptions::new())
        .expect("idempotency");

    let name_param = || CommandParameter::required_string("name", "Item name");

    {
        let executed = Arc::clone(&executed);
        let keys = Arc::clone(&idempotency_keys);
        let in_flight = Arc::clone(&in_flight);
        let peak = Arc::clone(&peak);
        registry
            .register(
                CommandDefinition::new(
                    "item-create",
                    "Create item with undo",
                    vec![name_param()],
                    handler(move |input, ctx| {
                        let executed = Arc::clone(&executed);
                        let keys = Arc::clone(&keys);
                        let in_flight = Arc::clone(&in_flight);
                        let peak = Arc::clone(&peak);
                        async move {
                            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(cur, Ordering::SeqCst);
                            tokio::time::sleep(Duration::from_millis(5)).await;
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            let call = format!("item-create:{name}");
                            executed.lock().unwrap().push(call.clone());
                            if let Some(k) = ctx.idempotency_key.as_deref() {
                                keys.lock().unwrap().push(json!({ "call": call, "key": k }));
                            }
                            in_flight.fetch_sub(1, Ordering::SeqCst);
                            success_with(
                                json!({ "name": name }),
                                undo_opts("item-delete", json!({ "name": name })),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_idempotency(IdempotencySupport::Keyed)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        let keys = Arc::clone(&idempotency_keys);
        registry
            .register(
                CommandDefinition::new(
                    "item-delete",
                    "Delete item",
                    vec![name_param()],
                    handler(move |input, ctx| {
                        let executed = Arc::clone(&executed);
                        let keys = Arc::clone(&keys);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            let call = format!("item-delete:{name}");
                            executed.lock().unwrap().push(call.clone());
                            if let Some(k) = ctx.idempotency_key.as_deref() {
                                keys.lock().unwrap().push(json!({ "call": call, "key": k }));
                            }
                            success(json!({ "deleted": name }))
                        }
                    }),
                )
                .with_mutation(true)
                .with_idempotency(IdempotencySupport::Keyed)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-create-bad-undo",
                    "Create item whose undo fails",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed
                                .lock()
                                .unwrap()
                                .push(format!("item-create-bad-undo:{name}"));
                            success_with(
                                json!({ "name": name }),
                                undo_opts("item-delete-fail", json!({ "name": name })),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-delete-fail",
                    "Failing undo command",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed
                                .lock()
                                .unwrap()
                                .push(format!("item-delete-fail:{name}"));
                            failure(
                                CommandError::new(
                                    error_codes::COMMAND_EXECUTION_ERROR,
                                    format!("Undo failed for {name}"),
                                )
                                .with_suggestion("Reconcile manually")
                                .with_retryable(false),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-create-gated-undo",
                    "Create item whose undo requires approval",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed
                                .lock()
                                .unwrap()
                                .push(format!("item-create-gated-undo:{name}"));
                            success_with(
                                json!({ "name": name }),
                                undo_opts("item-delete-gated", json!({ "name": name })),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-delete-gated",
                    "Approval-gated undo",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed
                                .lock()
                                .unwrap()
                                .push(format!("item-delete-gated:{name}"));
                            success(json!({ "deleted": name }))
                        }
                    }),
                )
                .with_mutation(true)
                .with_approval(ApprovalPolicy::Required)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-read",
                    "Read-only command without undo",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed.lock().unwrap().push(format!("item-read:{name}"));
                            success(json!({ "name": name }))
                        }
                    }),
                )
                .with_mutation(false)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        registry
            .register(
                CommandDefinition::new(
                    "item-unset-no-undo",
                    "Command with mutation unset and no undo",
                    vec![name_param()],
                    handler(move |input, _ctx| {
                        let executed = Arc::clone(&executed);
                        async move {
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            executed
                                .lock()
                                .unwrap()
                                .push(format!("item-unset-no-undo:{name}"));
                            success(json!({ "name": name }))
                        }
                    }),
                )
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    {
        let executed = Arc::clone(&executed);
        let keys = Arc::clone(&idempotency_keys);
        let in_flight = Arc::clone(&in_flight);
        let peak = Arc::clone(&peak);
        registry
            .register(
                CommandDefinition::new(
                    "item-fail",
                    "Always fails",
                    vec![name_param()],
                    handler(move |input, ctx| {
                        let executed = Arc::clone(&executed);
                        let keys = Arc::clone(&keys);
                        let in_flight = Arc::clone(&in_flight);
                        let peak = Arc::clone(&peak);
                        async move {
                            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(cur, Ordering::SeqCst);
                            tokio::time::sleep(Duration::from_millis(5)).await;
                            let name = input["name"].as_str().unwrap_or("").to_owned();
                            let call = format!("item-fail:{name}");
                            executed.lock().unwrap().push(call.clone());
                            if let Some(k) = ctx.idempotency_key.as_deref() {
                                keys.lock().unwrap().push(json!({ "call": call, "key": k }));
                            }
                            in_flight.fetch_sub(1, Ordering::SeqCst);
                            failure(
                                CommandError::new(
                                    error_codes::CONFLICT,
                                    format!("Failed on {name}"),
                                )
                                .with_suggestion("Resolve conflict and retry"),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_idempotency(IdempotencySupport::Keyed)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    registry.add_middleware(
        create_approval_middleware(ApprovalMiddlewareOptions::new(
            "a".repeat(32),
            registry.list(),
        ))
        .expect("approval mw"),
    );

    Harness {
        registry,
        executed,
        idempotency_keys,
        peak_concurrency: peak,
    }
}

#[test]
fn envelope_rejection_vectors_refuse_non_boolean_atomic() {
    let v = vectors();
    for tc in v["envelopeRejections"]
        .as_array()
        .expect("envelopeRejections")
    {
        let parsed: Result<BatchRequest, _> = serde_json::from_value(tc["request"].clone());
        assert!(
            parsed.is_err(),
            "expected envelope rejection for {}",
            tc["id"]
        );
    }
}

#[tokio::test]
async fn execution_vectors() {
    let v = vectors();
    for tc in v["execution"].as_array().expect("execution") {
        let id = tc["id"].as_str().unwrap();
        let harness = build_harness();
        let request: BatchRequest =
            serde_json::from_value(tc["request"].clone()).expect("parse request");
        let mut ctx = CommandContext::new();
        if let Some(key) = tc["idempotencyKey"].as_str() {
            ctx = ctx.with_idempotency_key(key);
        }
        let result: BatchResult = harness
            .registry
            .execute_batch_with_context(request, ctx)
            .await;
        let wire = serde_json::to_value(&result).expect("serialize result");
        let exp = &tc["expect"];

        assert_eq!(result.success, exp["success"].as_bool().unwrap(), "{id}");
        if let Some(code) = exp["errorCode"].as_str() {
            assert_eq!(
                result.error.as_ref().map(|e| e.code.as_str()),
                Some(code),
                "{id}"
            );
        }
        if let Some(len) = exp["resultsLength"].as_u64() {
            assert_eq!(result.results.len(), len as usize, "{id}");
        }
        if let Some(skipped) = exp["skippedIndices"].as_array() {
            for idx in skipped {
                let i = idx.as_u64().unwrap() as usize;
                assert_eq!(
                    result.results[i]
                        .result
                        .error
                        .as_ref()
                        .map(|e| e.code.as_str()),
                    Some(error_codes::COMMAND_SKIPPED),
                    "{id}"
                );
                assert_eq!(result.results[i].duration_ms, 0.0, "{id}");
            }
        }
        if let Some(peak) = exp["peakConcurrency"].as_u64() {
            assert!(
                harness.peak_concurrency.load(Ordering::SeqCst) <= peak as usize,
                "{id}"
            );
        }
        assert_eq!(wire["summary"], exp["summary"], "{id}");
        if let Some(omitted) = exp["omitSummaryKeys"].as_array() {
            let summary_obj = wire["summary"].as_object().unwrap();
            for key in omitted {
                assert!(
                    !summary_obj.contains_key(key.as_str().unwrap()),
                    "{id} should omit {key}"
                );
            }
        }
        if let Some(executed) = exp["executed"].as_array() {
            let expected: Vec<String> = executed
                .iter()
                .map(|x| x.as_str().unwrap().to_owned())
                .collect();
            assert_eq!(*harness.executed.lock().unwrap(), expected, "{id}");
        }
        if let Some(keys) = exp["idempotencyKeys"].as_array() {
            assert_eq!(*harness.idempotency_keys.lock().unwrap(), *keys, "{id}");
        }
    }
}

#[tokio::test]
async fn ordinary_batch_with_unknown_option_behaves_as_on_main() {
    let harness = build_harness();
    let request: BatchRequest = serde_json::from_value(json!({
        "commands": [{ "id": "c0", "command": "item-create", "input": { "name": "a" } }],
        "options": { "futureOption": "ignored", "maxFailures": 2 }
    }))
    .expect("unknown option must be ignored on ordinary batch");
    let result = harness.registry.execute_batch(request).await;
    assert!(result.success);
    let wire = serde_json::to_value(&result).unwrap();
    let summary = wire["summary"].as_object().unwrap();
    assert!(!summary.contains_key("atomic"));
    assert!(!summary.contains_key("rolledBack"));
    assert!(!summary.contains_key("notRolledBack"));
    assert_eq!(*harness.executed.lock().unwrap(), vec!["item-create:a"]);
}

#[tokio::test]
async fn deadline_timeout_keeps_entry_error_and_notes_uncertain_outcome() {
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let registry = CommandRegistry::new();

    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "fast-create",
                    "Fast",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("fast-create".into());
                            success_with(json!({ "ok": true }), undo_opts("fast-undo", json!({})))
                        }
                    }),
                )
                .with_mutation(true),
            )
            .unwrap();
    }
    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "fast-undo",
                    "Undo",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("fast-undo".into());
                            success(json!({ "undone": true }))
                        }
                    }),
                )
                .with_mutation(true),
            )
            .unwrap();
    }
    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "slow-write",
                    "Slow",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("slow-write".into());
                            tokio::time::sleep(Duration::from_millis(250)).await;
                            success(json!({ "late": true }))
                        }
                    }),
                )
                .with_mutation(true),
            )
            .unwrap();
    }

    let request = BatchRequest::new(vec![
        BatchCommand::new("fast-create", json!({})).with_id("c0"),
        BatchCommand::new("slow-write", json!({})).with_id("c1"),
    ])
    .with_options(BatchOptions::new().with_atomic(true).with_timeout(40.0));

    let result = registry.execute_batch(request).await;
    assert!(!result.success);
    assert_eq!(
        result.results[1]
            .result
            .error
            .as_ref()
            .map(|e| e.code.as_str()),
        Some(error_codes::BATCH_TIMEOUT)
    );
    assert_eq!(
        result.error.as_ref().map(|e| e.code.as_str()),
        Some(error_codes::BATCH_TIMEOUT)
    );
    assert!(result.reasoning.contains("may still have taken effect"));
    assert_eq!(result.error.as_ref().and_then(|e| e.retryable), Some(false));
    assert_eq!(result.summary.atomic, Some(true));
    assert_eq!(result.summary.rolled_back, Some(0));
    assert_eq!(result.summary.not_rolled_back, Some(vec!["c0".to_owned()]));
    assert_eq!(*calls.lock().unwrap(), vec!["fast-create", "slow-write"]);
}

#[tokio::test]
async fn pre_and_in_flight_cancellation() {
    let harness = build_harness();
    let cancel = CancellationSignal::new();
    cancel.cancel();
    let pre = harness
        .registry
        .execute_batch_with_context(
            BatchRequest::new(vec![BatchCommand::new(
                "item-create",
                json!({ "name": "a" }),
            )
            .with_id("c0")])
            .with_options(BatchOptions::new().with_atomic(true)),
            CommandContext::new().with_cancellation(cancel),
        )
        .await;
    assert!(!pre.success);
    assert_eq!(
        pre.error.as_ref().map(|e| e.code.as_str()),
        Some(error_codes::COMMAND_CANCELLED)
    );
    assert!(pre.results.is_empty());
    assert!(harness.executed.lock().unwrap().is_empty());

    // In-flight cancelled entry keeps COMMAND_CANCELLED and notes uncertain outcome (FM Addition 1).
    let cancel_mid = CancellationSignal::new();
    let cancel_clone = cancel_mid.clone();
    let registry = CommandRegistry::new();
    registry
        .register(
            CommandDefinition::new(
                "cancel-write",
                "Cancel",
                vec![],
                handler(move |_, _| {
                    let cancel_clone = cancel_clone.clone();
                    async move {
                        cancel_clone.cancel();
                        failure(
                            CommandError::new(
                                error_codes::COMMAND_CANCELLED,
                                "Cancelled in flight",
                            )
                            .with_suggestion("Check state")
                            .with_retryable(false),
                        )
                    }
                }),
            )
            .with_mutation(true),
        )
        .unwrap();
    let mid = registry
        .execute_batch_with_context(
            BatchRequest::new(vec![
                BatchCommand::new("cancel-write", json!({})).with_id("c0")
            ])
            .with_options(BatchOptions::new().with_atomic(true)),
            CommandContext::new().with_cancellation(cancel_mid),
        )
        .await;
    assert!(!mid.success);
    assert_eq!(
        mid.results[0]
            .result
            .error
            .as_ref()
            .map(|e| e.code.as_str()),
        Some(error_codes::COMMAND_CANCELLED)
    );
    assert_eq!(
        mid.error.as_ref().map(|e| e.code.as_str()),
        Some(error_codes::COMMAND_CANCELLED)
    );
    assert!(mid.reasoning.contains("may still have taken effect"));
    assert_eq!(mid.error.as_ref().and_then(|e| e.retryable), Some(false));
}

#[test]
fn rust_supported_profiles_includes_atomic_batch() {
    assert!(RUST_SUPPORTED_PROFILES
        .iter()
        .any(|(id, ver)| *id == "atomic-batch" && *ver == "1.0"));
}

#[cfg(feature = "server")]
#[tokio::test]
async fn mcp_server_advertises_atomic_and_enforces_confirmations_on_undo() {
    use afd::server::{ConfirmationMode, McpServer};

    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let registry = Arc::new(CommandRegistry::new());
    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "item-create",
                    "Create",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("create".into());
                            success_with(
                                json!({ "ok": true }),
                                undo_opts("item-undo-confirm", json!({})),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }
    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "item-undo-confirm",
                    "Confirm undo",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("undo-confirm".into());
                            success(json!({ "undone": true }))
                        }
                    }),
                )
                .with_mutation(true)
                .with_confirm_prompt("Confirm undo?")
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }
    {
        let calls = Arc::clone(&calls);
        registry
            .register(
                CommandDefinition::new(
                    "item-fail",
                    "Fail",
                    vec![],
                    handler(move |_, _| {
                        let calls = Arc::clone(&calls);
                        async move {
                            calls.lock().unwrap().push("fail".into());
                            failure(
                                CommandError::new(error_codes::CONFLICT, "boom")
                                    .with_suggestion("retry"),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }

    let server = McpServer::new(registry, "atomic-mcp", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce);
    let tools = server.tools();
    let batch_tool = tools
        .iter()
        .find(|t| t["name"] == "afd-batch")
        .expect("afd-batch listed");
    assert_eq!(
        batch_tool["inputSchema"]["properties"]["options"]["properties"]["atomic"]["type"],
        json!("boolean")
    );

    // Execute MCP afd-batch and assert confirmation refusal on undo + handler sequence.
    let resp = common::modern_post(
        &server,
        "tools/call",
        json!({
            "name": "afd-batch",
            "arguments": {
                "commands": [
                    { "id": "c0", "command": "item-create", "input": {} },
                    { "id": "c1", "command": "item-fail", "input": {} }
                ],
                "options": { "atomic": true }
            }
        }),
        &[],
    )
    .await;
    let sc = &resp["result"]["structuredContent"];
    assert_eq!(sc["success"], json!(false));
    assert_eq!(sc["summary"]["atomic"], json!(true));
    assert_eq!(sc["summary"]["rolledBack"], json!(0));
    assert_eq!(sc["summary"]["notRolledBack"], json!(["c0"]));
    assert_eq!(
        *calls.lock().unwrap(),
        vec!["create".to_string(), "fail".to_string()]
    );

    // Host-verified undo command MUST be refused even on default server (ConfirmationMode::Off, no human_relay).
    let hv_calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let hv_reg = Arc::new(CommandRegistry::new());
    {
        let hv_calls = Arc::clone(&hv_calls);
        hv_reg
            .register(
                CommandDefinition::new(
                    "hv-create",
                    "Create",
                    vec![],
                    handler(move |_, _| {
                        let hv_calls = Arc::clone(&hv_calls);
                        async move {
                            hv_calls.lock().unwrap().push("create".into());
                            success_with(json!({}), undo_opts("hv-undo", json!({})))
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }
    {
        let hv_calls = Arc::clone(&hv_calls);
        hv_reg
            .register(
                CommandDefinition::new(
                    "hv-undo",
                    "Host-verified undo",
                    vec![],
                    handler(move |_, _| {
                        let hv_calls = Arc::clone(&hv_calls);
                        async move {
                            hv_calls.lock().unwrap().push("hv-undo".into());
                            success(json!({ "undone": true }))
                        }
                    }),
                )
                .with_mutation(true)
                .with_confirmation_mode(afd::CommandConfirmationMode::HostVerified)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }
    {
        let hv_calls = Arc::clone(&hv_calls);
        hv_reg
            .register(
                CommandDefinition::new(
                    "hv-fail",
                    "Fail",
                    vec![],
                    handler(move |_, _| {
                        let hv_calls = Arc::clone(&hv_calls);
                        async move {
                            hv_calls.lock().unwrap().push("fail".into());
                            failure(
                                CommandError::new(error_codes::CONFLICT, "boom")
                                    .with_suggestion("retry"),
                            )
                        }
                    }),
                )
                .with_mutation(true)
                .with_expose(mcp_expose()),
            )
            .unwrap();
    }
    let default_server = McpServer::new(hv_reg, "atomic-default-hv", "1.0.0");
    let hv_resp = common::modern_post(
        &default_server,
        "tools/call",
        json!({
            "name": "afd-batch",
            "arguments": {
                "commands": [
                    { "id": "c0", "command": "hv-create", "input": {} },
                    { "id": "c1", "command": "hv-fail", "input": {} }
                ],
                "options": { "atomic": true }
            }
        }),
        &[],
    )
    .await;
    let hv_sc = &hv_resp["result"]["structuredContent"];
    assert_eq!(hv_sc["success"], json!(false));
    assert_eq!(hv_sc["summary"]["notRolledBack"], json!(["c0"]));
    assert_eq!(
        *hv_calls.lock().unwrap(),
        vec!["create".to_string(), "fail".to_string()]
    );
}

#[cfg(feature = "server")]
#[tokio::test]
async fn unexposed_undo_does_not_leak_confirm_prompt() {
    use afd::server::{ConfirmationMode, McpServer};
    let leak_reg = Arc::new(CommandRegistry::new());
    leak_reg
        .register(
            CommandDefinition::new(
                "leak-create",
                "Create",
                vec![],
                handler(|_, _| async {
                    success_with(json!({}), undo_opts("private-undo", json!({})))
                }),
            )
            .with_mutation(true)
            .with_expose(mcp_expose()),
        )
        .unwrap();
    leak_reg
        .register(
            CommandDefinition::new(
                "private-undo",
                "Private undo",
                vec![],
                handler(|_, _| async { success(json!({})) }),
            )
            .with_mutation(true)
            .with_confirm_prompt("SECRET_UNDO_PROMPT_LEAK")
            .with_expose(ExposeOptions {
                mcp: false,
                ..ExposeOptions::default()
            }),
        )
        .unwrap();
    leak_reg
        .register(
            CommandDefinition::new(
                "leak-fail",
                "Fail",
                vec![],
                handler(|_, _| async {
                    failure(CommandError::new(error_codes::CONFLICT, "boom").with_suggestion("r"))
                }),
            )
            .with_mutation(true)
            .with_expose(mcp_expose()),
        )
        .unwrap();
    let leak_server = McpServer::new(leak_reg, "atomic-leak", "1.0.0")
        .with_confirmations(ConfirmationMode::Enforce);
    let leak_resp = common::modern_post(
        &leak_server,
        "tools/call",
        json!({
            "name": "afd-batch",
            "arguments": {
                "commands": [
                    { "id": "c0", "command": "leak-create", "input": {} },
                    { "id": "c1", "command": "leak-fail", "input": {} }
                ],
                "options": { "atomic": true }
            }
        }),
        &[],
    )
    .await;
    let leak_text = leak_resp.to_string();
    assert!(!leak_text.contains("SECRET_UNDO_PROMPT_LEAK"));
    assert_eq!(
        leak_resp["result"]["structuredContent"]["error"]["details"]["rollbackError"]["code"],
        json!(error_codes::COMMAND_NOT_FOUND)
    );
}

#[tokio::test]
async fn pre_execution_limit_stamps_atomic_summary_and_undo_names_are_not_trimmed() {
    let small_reg = CommandRegistry::new();
    small_reg.set_max_batch_size(1).unwrap();
    let lim = small_reg
        .execute_batch(
            BatchRequest::new(vec![
                BatchCommand::new("a", json!({})),
                BatchCommand::new("b", json!({})),
            ])
            .with_options(BatchOptions::new().with_atomic(true)),
        )
        .await;
    assert!(!lim.success);
    assert_eq!(lim.summary.atomic, Some(true));
    assert_eq!(lim.summary.rolled_back, Some(0));
    assert_eq!(lim.summary.not_rolled_back, Some(vec![]));

    let trim_reg = CommandRegistry::new();
    let trim_calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let trim_calls = Arc::clone(&trim_calls);
        trim_reg
            .register(
                CommandDefinition::new(
                    "trim-create",
                    "Create",
                    vec![],
                    handler(move |_, _| {
                        let trim_calls = Arc::clone(&trim_calls);
                        async move {
                            trim_calls.lock().unwrap().push("create".into());
                            success_with(json!({}), undo_opts(" item-undo ", json!({})))
                        }
                    }),
                )
                .with_mutation(true),
            )
            .unwrap();
    }
    {
        let trim_calls = Arc::clone(&trim_calls);
        trim_reg
            .register(
                CommandDefinition::new(
                    "item-undo",
                    "Undo",
                    vec![],
                    handler(move |_, _| {
                        let trim_calls = Arc::clone(&trim_calls);
                        async move {
                            trim_calls.lock().unwrap().push("item-undo".into());
                            success(json!({}))
                        }
                    }),
                )
                .with_mutation(true),
            )
            .unwrap();
    }
    trim_reg
        .register(
            CommandDefinition::new(
                "trim-fail",
                "Fail",
                vec![],
                handler(|_, _| async {
                    failure(CommandError::new(error_codes::CONFLICT, "boom").with_suggestion("r"))
                }),
            )
            .with_mutation(true),
        )
        .unwrap();
    let trim_res = trim_reg
        .execute_batch(
            BatchRequest::new(vec![
                BatchCommand::new("trim-create", json!({})).with_id("c0"),
                BatchCommand::new("trim-fail", json!({})).with_id("c1"),
            ])
            .with_options(BatchOptions::new().with_atomic(true)),
        )
        .await;
    assert_eq!(trim_res.summary.rolled_back, Some(0));
    assert_eq!(trim_res.summary.not_rolled_back, Some(vec!["c0".into()]));
    assert_eq!(*trim_calls.lock().unwrap(), vec!["create".to_string()]);
}

#[cfg(feature = "server")]
#[tokio::test]
async fn mcp_invalid_idempotency_key_stamps_atomic_summary() {
    use afd::server::McpServer;

    let reg = Arc::new(CommandRegistry::new());
    reg.register(
        CommandDefinition::new(
            "op-write",
            "Write",
            vec![],
            handler(|_, _| async { success(json!({})) }),
        )
        .with_mutation(true)
        .with_expose(mcp_expose()),
    )
    .unwrap();
    let server = McpServer::new(reg, "atomic-key", "1.0.0");
    let resp = common::modern_post_with_meta(
        &server,
        "tools/call",
        json!({
            "name": "afd-batch",
            "arguments": {
                "commands": [{ "id": "c0", "command": "op-write", "input": {} }],
                "options": { "atomic": true }
            }
        }),
        json!({ "dev.afd/idempotencyKey": "bad:key:with:colons" }),
        &[],
    )
    .await;
    let sc = &resp["result"]["structuredContent"];
    assert_eq!(sc["success"], json!(false));
    assert_eq!(sc["error"]["code"], json!(error_codes::VALIDATION_ERROR));
    assert_eq!(sc["summary"]["atomic"], json!(true));
    assert_eq!(sc["summary"]["rolledBack"], json!(0));
    assert_eq!(sc["summary"]["notRolledBack"], json!([]));
}

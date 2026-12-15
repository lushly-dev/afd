//! Registry runtime parity with TypeScript (#546): result metadata stamping, the `on_command`
//! and `on_error` hooks, `list_by_tags` and example validation at registration.

use afd::{
    failure, fixed_clock, success, Actor, ActorKind, CommandContext, CommandDefinition,
    CommandError, CommandExample, CommandHandler, CommandParameter, CommandRegistry, CommandResult,
    DispatchError, DispatchErrorStage, ManualClock, RegistryError, ResultMetadata, TagMatch,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Advances its clock by `ms` while it runs; panics on `{"panic": true}` and fails on
/// `{"fail": true}`. Its result claims metadata the registry must overwrite.
struct Work {
    clock: ManualClock,
    ms: i64,
}

#[async_trait]
impl CommandHandler for Work {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        self.clock.advance(self.ms);
        if input["panic"] == json!(true) {
            panic!("secret detail");
        }
        if input["fail"] == json!(true) {
            return failure(CommandError::new("NOPE", "Refused").with_suggestion("Don't"));
        }
        let mut result = success(json!({"ok": true}));
        let mut metadata = ResultMetadata::new();
        metadata.execution_time_ms = Some(999.0);
        metadata.command_version = Some("handler".to_string());
        result.metadata = Some(metadata);
        result
    }
}

fn flags() -> Vec<CommandParameter> {
    let mut panic = CommandParameter::required_boolean("panic", "Panic");
    panic.required = false;
    let mut fail = CommandParameter::required_boolean("fail", "Fail");
    fail.required = false;
    vec![panic, fail]
}

fn registry(clock: &ManualClock, version: Option<&str>) -> CommandRegistry {
    let registry = CommandRegistry::new();
    let mut definition = CommandDefinition::new(
        "work-run",
        "Run work",
        flags(),
        Work {
            clock: clock.clone(),
            ms: 7,
        },
    );
    if let Some(version) = version {
        definition = definition.with_version(version);
    }
    registry.register(definition).unwrap();
    registry
}

fn context(clock: &ManualClock) -> CommandContext {
    CommandContext::new().with_clock(clock.clone())
}

// ═══════════════════════════════════════════════════════════════════════════════
// STAMPING
// ═══════════════════════════════════════════════════════════════════════════════

#[tokio::test]
async fn results_carry_execution_time_version_trace_and_actor() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, Some("2.1.0"));
    let result = registry
        .execute(
            "work-run",
            json!({}),
            Some(
                context(&clock)
                    .with_trace_id("trace-9")
                    .with_actor(Actor::new(ActorKind::Human)),
            ),
        )
        .await;
    let metadata = result.metadata.unwrap();
    // From the context clock, overwriting the handler's own values.
    assert_eq!(metadata.execution_time_ms, Some(7.0));
    assert_eq!(metadata.command_version.as_deref(), Some("2.1.0"));
    assert_eq!(metadata.trace_id.as_deref(), Some("trace-9"));
    assert_eq!(metadata.actor_kind, Some(ActorKind::Human));
}

#[tokio::test]
async fn failures_are_stamped_and_an_unversioned_command_reports_no_version() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let result = registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    let wire = serde_json::to_value(&result).unwrap();
    // As TypeScript spreads `commandVersion: command.version`, the handler's value is replaced.
    assert_eq!(wire["metadata"], json!({"executionTimeMs": 7}));

    let failed = registry
        .execute("work-run", json!({"fail": true}), Some(context(&clock)))
        .await;
    assert_eq!(failed.metadata.unwrap().execution_time_ms, Some(7.0));
}

#[tokio::test]
async fn a_clock_moving_backwards_reports_zero() {
    let clock = fixed_clock(1_000);
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new(
            "work-rewind",
            "Rewind",
            vec![],
            Work {
                clock: clock.clone(),
                ms: -50,
            },
        ))
        .unwrap();
    let result = registry
        .execute("work-rewind", json!({}), Some(context(&clock)))
        .await;
    assert_eq!(result.metadata.unwrap().execution_time_ms, Some(0.0));
}

#[tokio::test]
async fn refused_calls_are_not_stamped() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, Some("1.0.0"));
    let result = registry
        .execute("work-run", json!({"panic": "no"}), Some(context(&clock)))
        .await;
    assert_eq!(result.error.unwrap().code, "VALIDATION_ERROR");
    assert!(result.metadata.is_none());
}

// ═══════════════════════════════════════════════════════════════════════════════
// HOOKS
// ═══════════════════════════════════════════════════════════════════════════════

type Seen = Arc<Mutex<Vec<(String, Value, Option<String>)>>>;

fn watched(registry: &CommandRegistry) -> (Seen, Arc<Mutex<Vec<DispatchError>>>) {
    let seen = Seen::default();
    let errors = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    registry.set_on_command(move |name, input, result| {
        let code = result.error.as_ref().map(|error| error.code.clone());
        sink.lock()
            .unwrap()
            .push((name.to_string(), input.clone(), code));
    });
    let sink = Arc::clone(&errors);
    registry.set_on_error(move |error| sink.lock().unwrap().push(error.clone()));
    (seen, errors)
}

#[tokio::test]
async fn on_command_sees_the_sent_input_and_every_result_the_chain_returns() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let (seen, errors) = watched(&registry);
    registry
        .execute("work-run", json!({"undeclared": 1}), Some(context(&clock)))
        .await;
    registry
        .execute("work-run", json!({"fail": true}), Some(context(&clock)))
        .await;
    assert_eq!(
        *seen.lock().unwrap(),
        [
            // The input as sent, before validation dropped the undeclared key.
            ("work-run".to_string(), json!({"undeclared": 1}), None),
            (
                "work-run".to_string(),
                json!({"fail": true}),
                Some("NOPE".to_string())
            ),
        ]
    );
    assert!(errors.lock().unwrap().is_empty());
}

#[tokio::test]
async fn checks_before_the_chain_call_no_hook() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let (seen, errors) = watched(&registry);
    registry.execute("work-missing", json!({}), None).await;
    registry
        .execute("work-run", json!({"fail": "yes"}), None)
        .await;
    assert!(seen.lock().unwrap().is_empty());
    assert!(errors.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_panic_goes_to_on_error_with_its_payload_and_skips_on_command() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let (seen, errors) = watched(&registry);
    let result = registry
        .execute("work-run", json!({"panic": true}), Some(context(&clock)))
        .await;
    let error = result.error.unwrap();
    assert_eq!(error.code, "COMMAND_EXECUTION_ERROR");
    assert!(!error.message.contains("secret"), "{}", error.message);
    assert!(seen.lock().unwrap().is_empty());
    let errors = errors.lock().unwrap();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].command, "work-run");
    assert_eq!(errors[0].stage, DispatchErrorStage::Execution);
    assert_eq!(errors[0].message, "secret detail");
}

#[tokio::test]
async fn a_panicking_on_command_is_reported_and_leaves_the_result() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let (_, errors) = watched(&registry);
    registry.set_on_command(|_, _, _| panic!("hook broke"));
    let result = registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    assert!(result.success);
    let errors = errors.lock().unwrap();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].stage, DispatchErrorStage::OnCommand);
    assert_eq!(errors[0].message, "hook broke");
}

#[tokio::test]
async fn a_panicking_on_error_is_dropped() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    registry.set_on_command(|_, _, _| panic!("hook broke"));
    registry.set_on_error(|_| panic!("so did this"));
    let result = registry
        .execute("work-run", json!({"panic": true}), Some(context(&clock)))
        .await;
    assert_eq!(result.error.unwrap().code, "COMMAND_EXECUTION_ERROR");
    let result = registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    assert!(result.success);
}

#[cfg(feature = "native")]
#[tokio::test]
async fn on_command_sees_a_timeout() {
    struct Slow;
    #[async_trait]
    impl CommandHandler for Slow {
        async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            success(Value::Null)
        }
    }
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new("slow-run", "Slow", vec![], Slow))
        .unwrap();
    let (seen, _) = watched(&registry);
    let result = registry
        .execute(
            "slow-run",
            json!({}),
            Some(CommandContext::new().with_timeout(10)),
        )
        .await;
    assert_eq!(result.error.unwrap().code, "TIMEOUT");
    assert_eq!(
        *seen.lock().unwrap(),
        [(
            "slow-run".to_string(),
            json!({}),
            Some("TIMEOUT".to_string())
        )]
    );
}

// ═══════════════════════════════════════════════════════════════════════════════
// LIST BY TAGS
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn list_by_tags_matches_all_or_any() {
    let clock = fixed_clock(0);
    let registry = CommandRegistry::new();
    for (name, tags) in [
        ("todo-create", vec!["todo", "write"]),
        ("todo-list", vec!["todo", "read"]),
        ("note-list", vec!["note", "read"]),
        ("misc-run", vec![]),
    ] {
        registry
            .register(
                CommandDefinition::new(
                    name,
                    name,
                    vec![],
                    Work {
                        clock: clock.clone(),
                        ms: 0,
                    },
                )
                .with_tags(tags.into_iter().map(String::from).collect()),
            )
            .unwrap();
    }
    let names = |commands: Vec<Arc<CommandDefinition>>| -> Vec<String> {
        commands
            .iter()
            .map(|command| command.name.clone())
            .collect()
    };
    assert_eq!(
        names(registry.list_by_tags(&["todo", "read"], TagMatch::All)),
        ["todo-list"]
    );
    assert_eq!(
        names(registry.list_by_tags(&["write", "note"], TagMatch::Any)),
        ["todo-create", "note-list"]
    );
    assert!(registry.list_by_tags::<&str>(&[], TagMatch::Any).is_empty());
    assert!(registry.list_by_tags(&["absent"], TagMatch::Any).is_empty());
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXAMPLES
// ═══════════════════════════════════════════════════════════════════════════════

fn titled(examples: Vec<CommandExample>) -> CommandDefinition {
    CommandDefinition::new(
        "todo-create",
        "Create a todo",
        vec![CommandParameter::required_string("title", "Title")],
        Work {
            clock: fixed_clock(0),
            ms: 0,
        },
    )
    .with_examples(examples)
}

#[test]
fn valid_examples_register() {
    let registry = CommandRegistry::new();
    registry
        .register(titled(vec![CommandExample::new(
            "Buy milk",
            json!({"title": "Buy milk"}),
        )]))
        .unwrap();
}

#[test]
fn an_invalid_example_refuses_registration() {
    let registry = CommandRegistry::new();
    let error = registry
        .register(titled(vec![
            CommandExample::new("Fine", json!({"title": "x"})),
            CommandExample::new("No title", json!({"title": 3})),
        ]))
        .unwrap_err();
    assert!(matches!(error, RegistryError::InvalidExample(_)), "{error}");
    let text = error.to_string();
    assert!(
        text.starts_with(
            "Example \"No title\" for command \"todo-create\" fails schema validation: "
        ),
        "{text}"
    );
    // The issue itself, past the prefix (the example's title alone would not say `title`).
    let (_, issues) = text.split_once("validation: ").unwrap();
    assert!(issues.contains("title"), "{text}");
    assert!(!registry.has("todo-create"));
}

#[test]
fn whole_schema_examples_are_checked_against_that_schema() {
    let registry = CommandRegistry::new();
    let schema = json!({
        "type": "object",
        "properties": {"count": {"type": "integer", "minimum": 1}},
        "required": ["count"],
    });
    let definition = |input: Value| {
        CommandDefinition::new(
            "item-count",
            "Count",
            vec![],
            Work {
                clock: fixed_clock(0),
                ms: 0,
            },
        )
        .with_examples(vec![CommandExample::new("Some", input)])
    };
    let error = registry
        .register_with_schema(definition(json!({"count": 0})), schema.clone())
        .unwrap_err();
    assert!(matches!(error, RegistryError::InvalidExample(_)), "{error}");
    assert!(error.to_string().contains("\"Some\""), "{error}");
    registry
        .register_with_schema(definition(json!({"count": 2})), schema)
        .unwrap();
}

// ═══════════════════════════════════════════════════════════════════════════════
// EDGES
// ═══════════════════════════════════════════════════════════════════════════════

/// Returns a result whose metadata has a trace ID and stamp keys written into `extra`.
struct Claims;

#[async_trait]
impl CommandHandler for Claims {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        let mut result = success(Value::Null);
        let mut metadata = ResultMetadata::new();
        metadata.trace_id = Some("handler-trace".to_string());
        metadata
            .extra
            .insert("executionTimeMs".to_string(), json!(500));
        metadata
            .extra
            .insert("commandVersion".to_string(), json!("x"));
        result.metadata = Some(metadata);
        result
    }
}

#[tokio::test]
async fn a_handlers_trace_id_stays_without_one_on_the_context_and_extra_keys_go() {
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new("claim-run", "Claim", vec![], Claims).with_version("3"))
        .unwrap();
    let result = registry
        .execute(
            "claim-run",
            json!({}),
            Some(CommandContext::new().with_clock(fixed_clock(5))),
        )
        .await;
    let wire = serde_json::to_value(&result).unwrap();
    assert_eq!(
        wire["metadata"],
        json!({"executionTimeMs": 0, "commandVersion": "3", "traceId": "handler-trace"})
    );
}

#[tokio::test]
async fn on_command_runs_after_the_journal_records_the_call() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let sink = Arc::new(afd::MemoryJournalSink::new());
    registry.set_journal(afd::JournalRecorder::new(Arc::clone(&sink) as _));
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let (seen_sink, seen) = (Arc::clone(&sink), Arc::clone(&recorded));
    registry.set_on_command(move |_, _, _| {
        seen.lock().unwrap().push(seen_sink.entries().len());
    });
    registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    assert_eq!(*recorded.lock().unwrap(), [1]);
}

#[tokio::test]
async fn a_short_circuiting_middleware_result_is_unstamped_and_reaches_on_command() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, Some("1.0.0"));
    registry.add_middleware(Arc::new(|_name, _input, _context, _next| {
        Box::pin(async { failure(CommandError::new("HELD", "Held").with_suggestion("Wait")) })
    }));
    let (seen, _) = watched(&registry);
    let result = registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    assert!(result.metadata.is_none());
    assert_eq!(seen.lock().unwrap()[0].2.as_deref(), Some("HELD"));
}

#[test]
fn register_with_schemas_checks_examples_against_the_validation_schema() {
    let registry = CommandRegistry::new();
    let validation = json!({
        "type": "object",
        "properties": {"count": {"type": "integer"}},
        "required": ["count"],
    });
    let error = registry
        .register_with_schemas(
            CommandDefinition::new(
                "item-total",
                "Total",
                vec![],
                Work {
                    clock: fixed_clock(0),
                    ms: 0,
                },
            )
            .with_examples(vec![CommandExample::new("Missing", json!({}))]),
            validation,
            json!({"type": "object"}),
        )
        .unwrap_err();
    assert!(matches!(error, RegistryError::InvalidExample(_)), "{error}");
    assert!(error.to_string().contains("\"Missing\""), "{error}");
}

#[tokio::test]
async fn an_empty_context_trace_id_keeps_the_handlers() {
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new("claim-run", "Claim", vec![], Claims))
        .unwrap();
    let result = registry
        .execute(
            "claim-run",
            json!({}),
            Some(CommandContext::new().with_trace_id("")),
        )
        .await;
    assert_eq!(
        result.metadata.unwrap().trace_id.as_deref(),
        Some("handler-trace")
    );
}

#[test]
fn check_examples_answers_as_registration_does() {
    let definition = titled(vec![CommandExample::new("Wrong", json!({"title": 1}))]);
    let error = CommandRegistry::check_examples(&definition, None).unwrap_err();
    assert!(matches!(error, RegistryError::InvalidExample(_)), "{error}");
    assert!(
        error
            .to_string()
            .starts_with("Example \"Wrong\" for command \"todo-create\" fails schema validation: "),
        "{error}"
    );
    let schema = json!({"type": "object", "properties": {"title": {"type": "integer"}}});
    CommandRegistry::check_examples(&definition, Some(&schema)).unwrap();
}

#[tokio::test]
async fn on_error_runs_after_journal_finish_on_panic() {
    let clock = fixed_clock(1_767_225_600_000);
    let registry = CommandRegistry::new();
    let sink = Arc::new(afd::MemoryJournalSink::new());
    let sink_dyn: Arc<dyn afd::JournalSink> = sink.clone();
    registry.set_journal(afd::JournalRecorder::new(sink_dyn).with_record_failures(true));
    registry
        .register(CommandDefinition::new(
            "item-boom",
            "Boom",
            flags(),
            Work {
                clock: clock.clone(),
                ms: 0,
            },
        ))
        .unwrap();

    let seen_entries = Arc::new(Mutex::new(Vec::<usize>::new()));
    let seen_entries_hook = Arc::clone(&seen_entries);
    let sink_hook = Arc::clone(&sink);
    registry.set_on_error(move |error| {
        assert_eq!(error.stage, DispatchErrorStage::Execution);
        seen_entries_hook
            .lock()
            .unwrap()
            .push(sink_hook.entries().len());
    });

    let result = registry
        .execute(
            "item-boom",
            json!({"panic": true}),
            Some(CommandContext::new().with_clock(Arc::new(clock))),
        )
        .await;
    assert!(!result.success);
    assert_eq!(
        *seen_entries.lock().unwrap(),
        vec![1],
        "on_error must run after recorder.finish records the failure entry"
    );
}

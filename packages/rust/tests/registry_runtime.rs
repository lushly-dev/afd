//! Registry runtime parity with TypeScript (#546): the `on_command` and `on_error` hooks,
//! `list_by_tags` and `check_examples`.

use afd::{
    failure, fixed_clock, success, CommandContext, CommandDefinition, CommandError, CommandExample,
    CommandHandler, CommandParameter, CommandRegistry, CommandResult, DispatchError,
    DispatchErrorStage, ManualClock, RegistryError, ResultMetadata, TagMatch,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Advances its clock by `ms` while it runs; panics on `{"panic": true}` and fails on
/// `{"fail": true}`. Its result carries its own metadata.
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

#[tokio::test]
async fn clearing_the_hooks_stops_them() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, None);
    let (seen, errors) = watched(&registry);
    for cleared in [false, true] {
        if cleared {
            registry.clear_on_command();
            registry.clear_on_error();
        }
        for input in [json!({}), json!({"panic": true})] {
            registry
                .execute("work-run", input, Some(context(&clock)))
                .await;
        }
        assert_eq!(seen.lock().unwrap().len(), 1, "cleared: {cleared}");
        assert_eq!(errors.lock().unwrap().len(), 1, "cleared: {cleared}");
    }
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
    assert!(registry.list_by_tags::<&str>(&[], TagMatch::All).is_empty());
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
fn check_examples_refuses_what_registration_accepts() {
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

    let error = CommandRegistry::check_examples(&definition, Some(&json!(true))).unwrap_err();
    assert!(matches!(error, RegistryError::InvalidSchema(_)), "{error}");

    // Registration stores the same example without checking it, on every path.
    CommandRegistry::new().register(definition).unwrap();
    let wrong = || titled(vec![CommandExample::new("Wrong", json!({"title": 1}))]);
    let strict = json!({"type": "object", "properties": {"title": {"type": "string"}}});
    CommandRegistry::new()
        .register_with_schema(wrong(), strict.clone())
        .unwrap();
    CommandRegistry::new()
        .register_with_schemas(wrong(), strict.clone(), strict)
        .unwrap();
}

// ═══════════════════════════════════════════════════════════════════════════════
// EDGES
// ═══════════════════════════════════════════════════════════════════════════════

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
async fn a_short_circuiting_middleware_result_reaches_on_command() {
    let clock = fixed_clock(1_000);
    let registry = registry(&clock, Some("1.0.0"));
    registry.add_middleware(Arc::new(|_name, _input, _context, _next| {
        Box::pin(async { failure(CommandError::new("HELD", "Held").with_suggestion("Wait")) })
    }));
    let (seen, _) = watched(&registry);
    let result = registry
        .execute("work-run", json!({}), Some(context(&clock)))
        .await;
    assert_eq!(result.error.unwrap().code, "HELD");
    assert_eq!(seen.lock().unwrap()[0].2.as_deref(), Some("HELD"));
}

/// Hooks only observe: results and journal entries are the same with and without them, and the
/// registry adds no metadata and no clock reading of its own.
#[tokio::test]
async fn hooks_change_no_result_and_no_journal_tape() {
    let mut runs = Vec::new();
    for hooked in [false, true] {
        let clock = fixed_clock(1_000);
        let registry = registry(&clock, Some("2.1.0"));
        let sink = Arc::new(afd::MemoryJournalSink::new());
        registry.set_journal(
            afd::JournalRecorder::new(Arc::clone(&sink) as _).with_record_failures(true),
        );
        if hooked {
            watched(&registry);
        }
        let mut results = Vec::new();
        for input in [json!({}), json!({"fail": true}), json!({"panic": true})] {
            let call = context(&clock).with_trace_id("trace-9");
            let result = registry.execute("work-run", input, Some(call)).await;
            results.push(serde_json::to_value(&result).unwrap());
        }
        assert_eq!(
            results[0]["metadata"],
            json!({"executionTimeMs": 999, "commandVersion": "handler"})
        );
        assert!(results[1].get("metadata").is_none(), "{}", results[1]);
        let entries = sink.entries();
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().all(|entry| entry.tape.is_none()));
        // The panic payload is for `on_error` alone.
        let entries = serde_json::to_value(&entries).unwrap();
        assert!(!format!("{results:?}{entries}").contains("secret detail"));
        runs.push((results, entries));
    }
    assert_eq!(runs[0], runs[1]);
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

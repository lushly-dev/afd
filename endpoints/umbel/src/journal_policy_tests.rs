use super::*;
use afd::{CommandDefinition, CommandRegistry, success};

#[derive(Default)]
struct Memory(Mutex<Vec<u8>>);

impl JournalStorage for Arc<Memory> {
    fn append_ahead(&self, line: &[u8]) -> io::Result<()> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend_from_slice(line);
        Ok(())
    }
    fn read_ahead(&self) -> io::Result<Vec<u8>> {
        Ok(self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone())
    }
    fn check_ahead(&self) -> io::Result<()> {
        Ok(())
    }
}

fn records(memory: &Memory) -> Vec<Value> {
    let bytes = memory
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn opened(memory: &Arc<Memory>) -> Arc<Policies> {
    JournalPolicies::new()
        .with("job-start", JournalPolicy::Required)
        .with_storage(Arc::clone(memory))
        .open(PathBuf::new(), None, BTreeMap::new())
        .unwrap_or_else(|problem| panic!("{problem}"))
}

struct Counter(Arc<AtomicUsize>);

#[async_trait]
impl afd::CommandHandler for Counter {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        success(json!({}))
    }
}

fn counting(runs: &Arc<AtomicUsize>) -> MiddlewareNext {
    let runs = Arc::clone(runs);
    Arc::new(move |_| {
        runs.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { success(json!({})) })
    })
}

#[tokio::test]
async fn a_required_call_with_no_dispatch_id_is_refused_before_the_handler() {
    let memory = Arc::new(Memory::default());
    let layer = middleware(opened(&memory));
    let runs = Arc::new(AtomicUsize::new(0));
    // Called outside a registry: the context has no dispatch id.
    let result = layer(
        "job-start".to_owned(),
        Arc::new(json!({})),
        CommandContext::new(),
        counting(&runs),
    )
    .await;
    let error = result.error.unwrap_or_else(|| panic!("refused"));
    assert_eq!(error.code, DISPATCH_ID_MISSING);
    assert_eq!(error.retryable, Some(false));
    assert_eq!(runs.load(Ordering::SeqCst), 0);
    assert!(records(&memory).is_empty());
    // A command with no policy passes untouched, dispatch id or not.
    let passed = layer(
        "job-look".to_owned(),
        Arc::new(json!({})),
        CommandContext::new(),
        counting(&runs),
    )
    .await;
    assert!(passed.success);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_retry_outside_the_policy_is_a_new_attempt_under_the_same_id() {
    let memory = Arc::new(Memory::default());
    let registry = CommandRegistry::new();
    // A retrying middleware outside the policy's: it runs the inner links twice.
    registry.add_middleware(Arc::new(
        |_name: String, _input: Arc<Value>, context: CommandContext, next: MiddlewareNext| {
            Box::pin(async move {
                let _ = next(context.clone()).await;
                next(context).await
            }) as BoxFuture<'static, CommandResult<Value>>
        },
    ));
    registry.add_middleware(middleware(opened(&memory)));
    let runs = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&runs);
    registry
        .register(CommandDefinition::new(
            "job-start",
            "Start a job",
            vec![],
            Counter(counter),
        ))
        .unwrap_or_else(|problem| panic!("{problem}"));
    let result = registry.execute("job-start", json!({}), None).await;
    assert!(result.success, "{result:?}");
    assert_eq!(runs.load(Ordering::SeqCst), 2);
    let written = records(&memory);
    let kinds: Vec<&str> = written.iter().filter_map(|r| r["kind"].as_str()).collect();
    assert_eq!(kinds, vec!["intent", "outcome", "intent", "outcome"]);
    assert_eq!(written[0]["dispatchId"], written[2]["dispatchId"]);
    assert_ne!(written[0]["seq"], written[2]["seq"]);
    // Read back, the two are attempts 1 and 2, both settled.
    let report = read_report(&memory.read_ahead().unwrap_or_default());
    assert!(report.unsettled.is_empty());
    assert_eq!(report.next_seq, 3);
}

#[test]
fn an_append_after_a_torn_line_starts_a_line_of_its_own() {
    let dir = std::env::temp_dir().join(format!(
        "umbel-ahead-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    std::fs::create_dir_all(&dir).unwrap_or_else(|error| panic!("{error}"));
    let path = dir.join("journal.ahead.jsonl");
    let storage = FileStorage::new(path.clone(), false);
    assert!(storage.check_ahead().is_ok());
    assert!(!path.exists(), "the check makes no file");
    // A crash tore the last record.
    std::fs::write(&path, br#"{"v":1,"kind":"intent","seq":1,"dispa"#)
        .unwrap_or_else(|error| panic!("{error}"));
    let line =
        b"{\"v\":1,\"kind\":\"intent\",\"seq\":2,\"dispatchId\":\"b\",\"command\":\"x\",\"at\":\"t\"}\n";
    storage
        .append_ahead(line)
        .unwrap_or_else(|error| panic!("{error}"));
    let report = read_report(&storage.read_ahead().unwrap_or_default());
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(report.unreadable, 1);
    assert_eq!(report.unsettled.len(), 1, "the new intent is read");
    assert_eq!(report.unsettled[0].dispatch_id, "b");
}

#[test]
fn a_second_open_of_one_set_of_policies_is_refused() {
    let memory = Arc::new(Memory::default());
    let policies = JournalPolicies::new()
        .with("job-start", JournalPolicy::Required)
        .with_storage(Arc::clone(&memory));
    let health = policies.health();
    assert!(policies.open(PathBuf::new(), None, BTreeMap::new()).is_ok());
    let again = JournalPolicies {
        health,
        ..JournalPolicies::new()
    };
    assert!(again.open(PathBuf::new(), None, BTreeMap::new()).is_err());
}

#[test]
fn the_report_pairs_outcomes_with_attempts_and_skips_a_torn_line() {
    let file = concat!(
        r#"{"v":1,"kind":"intent","seq":1,"dispatchId":"a","command":"x","at":"t"}"#,
        "\n",
        r#"{"v":1,"kind":"outcome","seq":1,"dispatchId":"a","success":true}"#,
        "\n",
        r#"{"v":1,"kind":"intent","seq":2,"dispatchId":"a","command":"x","at":"t"}"#,
        "\n",
        r#"{"v":1,"kind":"approval","dispatchId":"a","approval":{"via":"token"}}"#,
        "\n",
        r#"{"v":1,"kind":"intent","seq":3,"dispatchId":"b","command":"y","at":"t","input":{"k":1}}"#,
        "\n",
        r#"{"v":1,"kind":"outcome","seq":3,"dispatchId":"b","success":false,"code":"E"}"#,
        "\n",
        r#"{"v":1,"kind":"intent","seq":9,"dispa"#,
    );
    let report = read_report(file.as_bytes());
    assert_eq!(report.unreadable, 1);
    assert_eq!(report.next_seq, 4);
    assert_eq!(report.unsettled.len(), 1);
    let left = &report.unsettled[0];
    assert_eq!(
        (left.dispatch_id.as_str(), left.attempt, left.seq),
        ("a", 2, 2)
    );
    assert_eq!(left.approval, Some(json!({"via": "token"})));
}

#[test]
fn abort_policy_guard_fences_move_id_mismatch_cleanup_and_committed_receipt() {
    let dir = std::env::temp_dir().join(format!(
        "umbel-abort-guard-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap_or_else(|e| panic!("{e}"));
    let ahead = state_dir.join("journal.ahead.jsonl");
    let marker = state_dir.join("state-move.json");
    let approval_line =
        b"{\"v\":1,\"kind\":\"approval\",\"dispatchId\":\"d\",\"approval\":{\"via\":\"token\"}}\n";
    let intent_line = b"{\"v\":1,\"kind\":\"intent\",\"seq\":1,\"dispatchId\":\"d\",\"command\":\"store-move-abort\",\"at\":\"t\"}\n";
    let outcome_line =
        b"{\"v\":1,\"kind\":\"outcome\",\"seq\":1,\"dispatchId\":\"d\",\"success\":true}\n";

    let receipt_committed = Arc::new(AtomicBool::new(false));
    let rc = Arc::clone(&receipt_committed);
    let storage = AbortGuardedStorage {
        inner: Arc::new(FileStorage::new(ahead.clone(), true)),
        state_dir: state_dir.clone(),
        guard: AbortPolicyGuard {
            expected_move_id: "move-aaa".to_owned(),
            lock_and_verify_no_receipt: Arc::new(move || {
                if rc.load(Ordering::SeqCst) {
                    Err("receipt already committed".to_owned())
                } else {
                    Ok(Box::new(()) as Box<dyn Send>)
                }
            }),
        },
        intent_recorded: AtomicBool::new(false),
    };

    // 0. Disappeared marker BEFORE intent -> refused, no file created (Astra B2).
    assert!(storage.append_ahead(intent_line).is_err());
    assert!(!ahead.exists());
    assert!(storage.append_ahead(outcome_line).is_err());
    assert!(!ahead.exists());

    // 1. Mismatched moveId -> refused, no file created.
    std::fs::write(&marker, r#"{"moveId":"move-bbb","phase":"copy"}"#)
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(storage.append_ahead(intent_line).is_err());
    assert!(!ahead.exists());

    // 2. Matching moveId in `cleanup` phase -> refused, no file created.
    std::fs::write(&marker, r#"{"moveId":"move-aaa","phase":"cleanup"}"#)
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(storage.append_ahead(intent_line).is_err());
    assert!(!ahead.exists());

    // 3. Matching moveId in `copy` phase BUT PG receipt committed -> refused, no file created.
    std::fs::write(&marker, r#"{"moveId":"move-aaa","phase":"copy"}"#)
        .unwrap_or_else(|e| panic!("{e}"));
    receipt_committed.store(true, Ordering::SeqCst);
    assert!(storage.append_ahead(intent_line).is_err());
    assert!(!ahead.exists());

    // 3b. An `"approval"` record does NOT set `intent_recorded` (Claude I1): if the marker
    //     disappears before an `"intent"` record, an `"outcome"` is still refused.
    receipt_committed.store(false, Ordering::SeqCst);
    assert!(storage.append_ahead(approval_line).is_ok());
    std::fs::remove_file(&marker).unwrap_or_else(|e| panic!("{e}"));
    assert!(storage.append_ahead(outcome_line).is_err());

    // 4. Matching moveId in `copy` phase with no receipt -> intent allowed.
    std::fs::write(&marker, r#"{"moveId":"move-aaa","phase":"copy"}"#)
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(storage.append_ahead(intent_line).is_ok());
    assert!(ahead.exists());

    // 5. After abort deletes `state-move.json`, settling the outcome is allowed (while a new
    //    intent on a vanished marker is still refused).
    std::fs::remove_file(&marker).unwrap_or_else(|e| panic!("{e}"));
    assert!(storage.append_ahead(intent_line).is_err());
    assert!(storage.append_ahead(outcome_line).is_ok());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn custom_storage_with_abort_guard_blocks_intent_when_receipt_commits() {
    // Astra B1: `JournalPolicies::with_storage(...)` MUST still be wrapped by
    // `AbortGuardedStorage` on `open_with_abort_guard`, so a receipt committed after preflight
    // prevents the custom recording sink from receiving an abort intent AND prevents dispatch.
    let dir = std::env::temp_dir().join(format!(
        "umbel-custom-abort-guard-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap_or_else(|e| panic!("{e}"));
    let ahead = state_dir.join("journal.ahead.jsonl");
    let marker = state_dir.join("state-move.json");
    std::fs::write(&marker, r#"{"moveId":"move-custom","phase":"copy"}"#)
        .unwrap_or_else(|e| panic!("{e}"));

    let receipt_committed = Arc::new(AtomicBool::new(false));
    let rc = Arc::clone(&receipt_committed);
    let memory = Arc::new(Memory::default());
    let opened = JournalPolicies::new()
        .with("store-move-abort", JournalPolicy::Required)
        .with_storage(Arc::clone(&memory))
        .open_with_abort_guard(
            ahead,
            None,
            BTreeMap::new(),
            Some(AbortPolicyGuard {
                expected_move_id: "move-custom".to_owned(),
                lock_and_verify_no_receipt: Arc::new(move || {
                    if rc.load(Ordering::SeqCst) {
                        Err("receipt already committed".to_owned())
                    } else {
                        Ok(Box::new(()) as Box<dyn Send>)
                    }
                }),
            }),
        )
        .unwrap_or_else(|problem| panic!("{problem}"));

    // Receipt commits after policy open / preflight, before middleware appends intent!
    receipt_committed.store(true, Ordering::SeqCst);

    let registry = CommandRegistry::new();
    registry.add_middleware(middleware(opened));
    let runs = Arc::new(AtomicUsize::new(0));
    registry
        .register(CommandDefinition::new(
            "store-move-abort",
            "Abort move",
            vec![],
            Counter(Arc::clone(&runs)),
        ))
        .unwrap_or_else(|problem| panic!("{problem}"));

    let res = registry.execute("store-move-abort", json!({}), None).await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(!res.success, "committed receipt must refuse abort: {res:?}");
    assert_eq!(
        res.error.as_ref().map(|e| e.code.as_str()),
        Some(JOURNAL_UNAVAILABLE)
    );
    assert_eq!(runs.load(Ordering::SeqCst), 0, "handler must not run");
    assert!(
        records(&memory).is_empty(),
        "custom recording storage must receive ZERO records after receipt commit: {:?}",
        records(&memory)
    );
}

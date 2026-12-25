//! The guard of an atomic batch's idempotency key (`spec/atomic-batch.md`, A13) beyond the shared
//! vectors: running and dropped batches, a store that fails, the record's lifetime and which caller
//! a refusal reaches (#5692). Also an entry that another call is still running (A14, #5938). Mirrors
//! `packages/server/src/atomic-batch-guard.test.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use afd::{
    failure, success, success_with, Actor, ActorKind, BatchCommand, BatchOptions, BatchRequest,
    BatchResult, CommandContext, CommandDefinition, CommandError, CommandHandler,
    CommandMiddleware, CommandRegistry, CommandResult, IdempotencyOptions, IdempotencyRecord,
    IdempotencyReservation, IdempotencyReserveOutcome, IdempotencySettlement, IdempotencyStore,
    IdempotencyStoreError, IdempotencySupport, InMemoryIdempotencyStore, ManualClock,
    ResultOptions,
};
use async_trait::async_trait;
use serde_json::{json, Value};

const TTL_MS: i64 = 100_000;
const LEASE_MS: i64 = 1_000;
const ROLLS_BACK: [&str; 2] = ["credit-add", "always-fail"];

type Hook = Arc<dyn Fn(CommandContext) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

fn hook<F, Fut>(run: F) -> Hook
where
    F: Fn(CommandContext) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    Arc::new(move |context| Box::pin(run(context)))
}

/// What a host's commands share.
struct Shared {
    clock: ManualClock,
    ran: Mutex<Vec<String>>,
    errors: Mutex<Vec<String>>,
    /// Runs inside the named command's handler, before it answers.
    during: Mutex<HashMap<&'static str, Hook>>,
    registry: OnceLock<Weak<CommandRegistry>>,
}

impl Shared {
    fn registry(&self) -> Arc<CommandRegistry> {
        self.registry.get().unwrap().upgrade().unwrap()
    }
}

struct Recorded {
    name: &'static str,
    shared: Arc<Shared>,
}

#[async_trait]
impl CommandHandler for Recorded {
    async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
        self.shared.ran.lock().unwrap().push(self.name.to_owned());
        let during = self.shared.during.lock().unwrap().get(self.name).cloned();
        if let Some(during) = during {
            during(context).await;
        }
        answer(self.name)
    }
}

fn answer(name: &str) -> CommandResult<Value> {
    match name {
        "credit-add" => success_with(
            json!({}),
            ResultOptions {
                undo_command: Some("credit-remove".to_owned()),
                ..Default::default()
            },
        ),
        "always-fail" => failure(CommandError::new("CONFLICT", "No").with_suggestion("Fix it")),
        "always-busy" => failure(
            CommandError::new("BUSY", "Busy")
                .with_suggestion("Wait")
                .with_retryable(true),
        ),
        // Relays another service's refusal: its command declares nothing.
        "relay-write" => failure(
            CommandError::new("IDEMPOTENCY_IN_PROGRESS", "Running")
                .with_suggestion("Wait")
                .with_retryable(true),
        ),
        _ => success(json!({})),
    }
}

/// A registry whose commands record that they ran, on a clock the test moves.
struct Host {
    registry: Arc<CommandRegistry>,
    shared: Arc<Shared>,
}

impl Host {
    fn new() -> Self {
        Self::with(Arc::new(InMemoryIdempotencyStore::new()), true)
    }

    fn with(store: Arc<dyn IdempotencyStore>, keyed: bool) -> Self {
        let clock = ManualClock::default();
        clock.set(1_000_000);
        let shared = Arc::new(Shared {
            clock,
            ran: Mutex::default(),
            errors: Mutex::default(),
            during: Mutex::default(),
            registry: OnceLock::new(),
        });
        let registry = Arc::new(CommandRegistry::new());
        shared.registry.set(Arc::downgrade(&registry)).unwrap();
        registry
            .set_idempotency(
                IdempotencyOptions::new()
                    .with_store(store)
                    .with_ttl_ms(TTL_MS.unsigned_abs())
                    .with_lease_ms(LEASE_MS.unsigned_abs())
                    .with_clock(Arc::new(shared.clock.clone()))
                    .with_on_error({
                        let shared = Arc::downgrade(&shared);
                        move |message| {
                            let shared = shared.upgrade().unwrap();
                            shared.errors.lock().unwrap().push(message.to_owned());
                        }
                    }),
            )
            .unwrap();
        for name in [
            "credit-add",
            "credit-remove",
            "note-write",
            "always-fail",
            "always-busy",
            "level-set",
            "relay-write",
        ] {
            let handler = Recorded {
                name,
                shared: Arc::clone(&shared),
            };
            let mut command = CommandDefinition::new(name, "Records its run", vec![], handler)
                .with_mutation(true);
            if name == "level-set" {
                command = command.with_idempotency(IdempotencySupport::Natural);
            } else if keyed && name != "relay-write" {
                command = command.with_idempotency(IdempotencySupport::Keyed);
            }
            registry.register(command).unwrap();
        }
        Self { registry, shared }
    }

    fn during(&self, name: &'static str, run: Hook) {
        self.shared.during.lock().unwrap().insert(name, run);
    }

    fn ran(&self) -> Vec<String> {
        std::mem::take(&mut *self.shared.ran.lock().unwrap())
    }

    async fn send(&self, names: &[&str]) -> BatchResult<Value> {
        send(&self.registry, names, None, CommandContext::new()).await
    }

    async fn send_as(&self, names: &[&str], actor: &str) -> BatchResult<Value> {
        send(&self.registry, names, None, as_actor(actor)).await
    }
}

fn as_actor(id: &str) -> CommandContext {
    CommandContext::new().with_actor(Actor::new(ActorKind::Human).with_id(id))
}

/// A caller only middleware names, from a value the engine does not read.
fn as_user(user: &str) -> CommandContext {
    let mut context = CommandContext::new();
    context.extra.insert("user".to_owned(), json!(user));
    context
}

async fn send(
    registry: &CommandRegistry,
    names: &[&str],
    timeout: Option<f64>,
    context: CommandContext,
) -> BatchResult<Value> {
    let mut options = BatchOptions::new().with_atomic(true);
    options.timeout = timeout;
    let commands = names
        .iter()
        .map(|name| BatchCommand::new(*name, json!({})))
        .collect();
    registry
        .execute_batch_with_context(
            BatchRequest::new(commands).with_options(options),
            context.with_idempotency_key("order-1"),
        )
        .await
}

fn code(result: &BatchResult<Value>) -> &str {
    result
        .error
        .as_ref()
        .map_or("", |error| error.code.as_str())
}

fn reason(result: &BatchResult<Value>) -> Value {
    result
        .error
        .as_ref()
        .and_then(|error| error.details.as_ref()?.get("reason").cloned())
        .unwrap_or_default()
}

#[cfg(feature = "native")]
#[tokio::test(start_paused = true)]
async fn refused_after_an_undo_that_timed_out() {
    let host = Host::new();
    host.during("credit-remove", hook(|_| std::future::pending()));
    let timed = || {
        send(
            &host.registry,
            &ROLLS_BACK,
            Some(60_000.0),
            CommandContext::new(),
        )
    };
    let first = timed().await;
    assert_eq!(first.summary.rolled_back, Some(0));
    assert_eq!(
        first.summary.not_rolled_back,
        Some(vec!["cmd-0".to_owned()])
    );
    assert_eq!(host.ran(), ["credit-add", "always-fail", "credit-remove"]);
    let second = timed().await;
    assert_eq!(reason(&second), "rolled-back");
    assert!(second.results.is_empty());
    assert!(host.ran().is_empty());
}

#[tokio::test]
async fn a_handler_that_keeps_its_own_keys_is_not_called_again() {
    let host = Host::with(Arc::new(InMemoryIdempotencyStore::new()), false);
    host.send(&ROLLS_BACK).await;
    host.ran();
    assert_eq!(
        code(&host.send(&ROLLS_BACK).await),
        "IDEMPOTENCY_KEY_REUSED"
    );
    assert!(host.ran().is_empty());
}

#[tokio::test]
async fn refused_after_ttl_while_the_last_entrys_record_still_answers() {
    let host = Host::new();
    let clock = host.shared.clock.clone();
    host.during(
        "credit-add",
        hook(move |_| {
            clock.advance(TTL_MS / 2);
            std::future::ready(())
        }),
    );
    host.send(&ROLLS_BACK).await;
    host.ran();
    host.shared.clock.advance(TTL_MS * 3 / 4);
    assert_eq!(reason(&host.send(&ROLLS_BACK).await), "rolled-back");
    assert!(host.ran().is_empty());
}

#[tokio::test]
async fn a_repeat_during_the_last_entry_undoes_nothing() {
    let host = Host::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    host.during("note-write", {
        let (shared, seen) = (Arc::downgrade(&host.shared), Arc::clone(&seen));
        hook(move |_| {
            let (shared, seen) = (shared.upgrade().unwrap(), Arc::clone(&seen));
            async move {
                // At once, on the lease's last millisecond, then past it.
                for wait in [0, LEASE_MS, 1] {
                    shared.clock.advance(wait);
                    let repeat = send(
                        &shared.registry(),
                        &["credit-add", "note-write"],
                        None,
                        CommandContext::new(),
                    )
                    .await;
                    assert!(repeat.results.is_empty());
                    seen.lock().unwrap().push(code(&repeat).to_owned());
                }
            }
        })
    });
    assert!(host.send(&["credit-add", "note-write"]).await.success);
    assert_eq!(
        *seen.lock().unwrap(),
        [
            "IDEMPOTENCY_IN_PROGRESS",
            "IDEMPOTENCY_IN_PROGRESS",
            "OUTCOME_UNKNOWN"
        ]
    );
    assert_eq!(host.ran(), ["credit-add", "note-write"]);
    // The batch succeeded, so its key answers from the entries' records again.
    assert!(host.send(&["credit-add", "note-write"]).await.success);
    assert!(host.ran().is_empty());
}

#[tokio::test]
async fn a_dropped_batch_stays_in_progress_until_its_lease_ends() {
    let host = Host::new();
    host.during("note-write", hook(|_| std::future::pending()));
    {
        let running = host.send(&["note-write"]);
        tokio::pin!(running);
        assert!(futures_util::poll!(&mut running).is_pending());
    }
    assert_eq!(host.ran(), ["note-write"]);
    host.shared.clock.advance(LEASE_MS);
    let repeat = host.send(&["note-write"]).await;
    assert_eq!(code(&repeat), "IDEMPOTENCY_IN_PROGRESS");
    host.shared.clock.advance(1);
    assert_eq!(code(&host.send(&["note-write"]).await), "OUTCOME_UNKNOWN");
    assert!(host.ran().is_empty());
}

/// A store that fails, or never answers, the named operation on a guard's own record. `slow`
/// answers each of them after 20 ms.
struct FaultyStore {
    inner: InMemoryIdempotencyStore,
    faults: &'static str,
}

impl FaultyStore {
    fn new(faults: &'static str) -> Arc<Self> {
        Arc::new(Self {
            inner: InMemoryIdempotencyStore::new(),
            faults,
        })
    }

    async fn wait(&self, scope: &str) {
        #[cfg(feature = "native")]
        if self.faults == "slow" && scope.contains(":atomic\"") {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let _ = scope;
    }

    fn check(&self, operation: &str, scope: &str) -> Result<(), IdempotencyStoreError> {
        if self.faults == operation && scope.contains(":atomic\"") {
            return Err(IdempotencyStoreError::other(format!("{operation} failed")));
        }
        Ok(())
    }
}

#[async_trait]
impl IdempotencyStore for FaultyStore {
    async fn reserve(
        &self,
        scope: &str,
        request: IdempotencyReservation,
        now: i64,
    ) -> Result<IdempotencyReserveOutcome, IdempotencyStoreError> {
        if self.faults == "hang" {
            std::future::pending::<()>().await;
        }
        self.wait(scope).await;
        self.check("reserve", scope)?;
        self.inner.reserve(scope, request, now).await
    }

    async fn complete(
        &self,
        scope: &str,
        reservation: &str,
        settlement: IdempotencySettlement,
    ) -> Result<(), IdempotencyStoreError> {
        if self.faults == "hang-complete" && scope.contains(":atomic\"") {
            std::future::pending::<()>().await;
        }
        self.wait(scope).await;
        self.check("complete", scope)?;
        self.inner.complete(scope, reservation, settlement).await
    }

    async fn release(&self, scope: &str, reservation: &str) -> Result<(), IdempotencyStoreError> {
        if self.faults == "hang-release" && scope.contains(":atomic\"") {
            std::future::pending::<()>().await;
        }
        self.wait(scope).await;
        self.check("release", scope)?;
        self.inner.release(scope, reservation).await
    }

    async fn get(
        &self,
        scope: &str,
        now: i64,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        self.inner.get(scope, now).await
    }
}

#[tokio::test]
async fn a_store_that_cannot_reserve_the_key_runs_nothing() {
    let host = Host::with(FaultyStore::new("reserve"), true);
    let result = host.send(&ROLLS_BACK).await;
    assert_eq!(code(&result), "INTERNAL_ERROR");
    assert_eq!(result.error.as_ref().unwrap().retryable, Some(true));
    assert!(!json!(result).to_string().contains("reserve failed"));
    assert_eq!(*host.shared.errors.lock().unwrap(), ["reserve failed"]);
    assert!(host.ran().is_empty());
}

#[tokio::test]
async fn a_store_that_cannot_settle_the_key_still_refuses_the_repeat() {
    for (operation, names) in [
        ("complete", ROLLS_BACK.as_slice()),
        ("release", &["note-write"]),
    ] {
        let host = Host::with(FaultyStore::new(operation), true);
        host.send(names).await;
        assert_eq!(
            *host.shared.errors.lock().unwrap(),
            [format!("{operation} failed")]
        );
        host.ran();
        let repeat = host.send(names).await;
        assert_eq!(code(&repeat), "IDEMPOTENCY_IN_PROGRESS", "{operation}");
        host.shared.clock.advance(LEASE_MS + 1);
        assert_eq!(code(&host.send(names).await), "OUTCOME_UNKNOWN");
        assert!(host.ran().is_empty());
    }
}

#[cfg(feature = "native")]
#[tokio::test(start_paused = true)]
async fn a_store_slower_than_the_batchs_deadline_runs_nothing() {
    let host = Host::with(FaultyStore::new("hang"), true);
    let context = CommandContext::new();
    let result = send(&host.registry, &["note-write"], Some(60_000.0), context).await;
    assert_eq!(code(&result), "BATCH_TIMEOUT");
    assert!(host.ran().is_empty());
}

#[cfg(feature = "native")]
#[tokio::test(start_paused = true)]
async fn a_store_that_never_settles_does_not_hold_the_batch() {
    for (faults, names, applied) in [
        ("hang-complete", ROLLS_BACK.as_slice(), false),
        ("hang-release", &["note-write"], true),
    ] {
        let host = Host::with(FaultyStore::new(faults), true);
        let timed = || send(&host.registry, names, Some(60_000.0), CommandContext::new());
        let result = tokio::time::timeout(std::time::Duration::from_secs(120), timed())
            .await
            .expect("the batch answers by its deadline");
        // The result the batch reached before its deadline stands.
        assert_eq!(result.success, applied, "{faults}");
        assert_eq!(code(&timed().await), "IDEMPOTENCY_IN_PROGRESS", "{faults}");
    }
}

#[cfg(feature = "native")]
#[tokio::test(start_paused = true)]
async fn a_slow_store_still_settles_after_the_batchs_deadline() {
    let pause = || tokio::time::sleep(std::time::Duration::from_millis(100));
    let timed = |host: &Host, names: &'static [&'static str], timeout: f64| {
        let registry = Arc::clone(&host.registry);
        async move { send(&registry, names, Some(timeout), CommandContext::new()).await }
    };

    // An undo that timed out: the refusal is kept.
    let host = Host::with(FaultyStore::new("slow"), true);
    host.during("credit-remove", hook(|_| std::future::pending()));
    timed(&host, &ROLLS_BACK, 60_000.0).await;
    pause().await;
    let repeat = timed(&host, &ROLLS_BACK, 60_000.0).await;
    assert_eq!(reason(&repeat), "rolled-back");

    // No undo started, and a key reserved after the deadline: both are given back.
    for (hangs, timeout) in [(true, 60_000.0), (false, 10.0)] {
        let host = Host::with(FaultyStore::new("slow"), false);
        if hangs {
            host.during("note-write", hook(|_| std::future::pending()));
        }
        let first = timed(&host, &["note-write"], timeout).await;
        assert!(!first.success, "{timeout}");
        host.during("note-write", hook(|_| std::future::ready(())));
        pause().await;
        let repeat = timed(&host, &["note-write"], 60_000.0).await;
        assert!(repeat.success, "{timeout}: {}", code(&repeat));
    }
}

#[tokio::test]
async fn callers_the_context_names_are_kept_apart() {
    let host = Host::new();
    host.send_as(&ROLLS_BACK, "alice").await;
    assert_eq!(code(&host.send_as(&ROLLS_BACK, "bob").await), "CONFLICT");
    let repeat = host.send_as(&ROLLS_BACK, "alice").await;
    assert_eq!(reason(&repeat), "rolled-back");
}

/// Names the caller only from middleware.
fn auth() -> CommandMiddleware {
    Arc::new(|_name, _input, mut context, next| {
        Box::pin(async move {
            let user = context.extra["user"].as_str().unwrap_or("bob").to_owned();
            context.actor = Some(Actor::new(ActorKind::Human).with_id(user));
            next(context).await
        })
    })
}

#[tokio::test]
async fn no_caller_whom_only_middleware_names_is_refused_for_another() {
    let host = Host::new();
    host.registry.add_middleware(auth());
    let meanwhile = Arc::new(Mutex::new(None));
    host.during("always-fail", {
        let (shared, meanwhile) = (Arc::downgrade(&host.shared), Arc::clone(&meanwhile));
        hook(move |_| {
            let (shared, meanwhile) = (shared.upgrade().unwrap(), Arc::clone(&meanwhile));
            async move {
                if meanwhile.lock().unwrap().is_none() {
                    let registry = shared.registry();
                    let bobs = send(&registry, &["note-write"], None, as_user("bob")).await;
                    *meanwhile.lock().unwrap() = Some(bobs.success);
                }
            }
        })
    });
    send(&host.registry, &ROLLS_BACK, None, as_user("alice")).await;
    assert_eq!(*meanwhile.lock().unwrap(), Some(true));
    let bobs = send(&host.registry, &ROLLS_BACK, None, as_user("bob")).await;
    assert_eq!(code(&bobs), "CONFLICT");
}

#[tokio::test]
async fn no_refusal_is_kept_when_no_call_got_past_middleware() {
    let host = Host::new();
    host.registry
        .add_middleware(Arc::new(|name, _input, context, next| {
            Box::pin(async move {
                match name.as_ref() {
                    "note-write" => next(context).await,
                    "credit-add" => answer("credit-add"),
                    _ => failure(CommandError::new("RATE_LIMITED", "Slow down")),
                }
            })
        }));
    assert_eq!(code(&host.send(&ROLLS_BACK).await), "RATE_LIMITED");
    assert!(host.send(&["note-write"]).await.success);
}

#[tokio::test]
async fn a_handler_that_runs_a_command_as_someone_else_keeps_the_refusal() {
    let host = Host::new();
    host.during("credit-add", {
        let shared = Arc::downgrade(&host.shared);
        hook(move |mut context| {
            let shared = shared.upgrade().unwrap();
            async move {
                context.actor = Some(Actor::new(ActorKind::Human).with_id("bob"));
                let nested = shared
                    .registry()
                    .execute("note-write", json!({}), Some(context))
                    .await;
                assert!(nested.success);
            }
        })
    });
    host.send_as(&ROLLS_BACK, "alice").await;
    let repeat = host.send_as(&ROLLS_BACK, "alice").await;
    assert_eq!(reason(&repeat), "rolled-back");
}

/// Runs `name` as `actor` when `applies`, and every other call as its caller.
fn runs_as(
    applies: impl Fn(&str, &CommandContext) -> bool + Send + Sync + 'static,
    actor: Actor,
) -> CommandMiddleware {
    Arc::new(move |name, _input, mut context, next| {
        if applies(name.as_ref(), &context) {
            context.actor = Some(actor.clone());
        }
        next(context)
    })
}

#[tokio::test]
async fn no_caller_middleware_names_is_refused_because_of_one_it_left_unnamed() {
    let host = Host::new();
    let bob = Actor::new(ActorKind::Human).with_id("bob");
    host.registry.add_middleware(runs_as(
        |_, context| context.extra.contains_key("user"),
        bob,
    ));
    host.send(&ROLLS_BACK).await;
    let bobs = send(&host.registry, &ROLLS_BACK, None, as_user("bob")).await;
    assert_eq!(code(&bobs), "CONFLICT");
    assert_eq!(reason(&host.send(&ROLLS_BACK).await), "rolled-back");
}

#[tokio::test]
async fn the_refusal_is_kept_when_middleware_runs_one_call_as_a_service() {
    for service_command in ["credit-remove", "always-fail"] {
        let host = Host::new();
        let ledger = Actor::new(ActorKind::Service).with_id("ledger");
        host.registry
            .add_middleware(runs_as(move |name, _| name == service_command, ledger));
        host.send_as(&ROLLS_BACK, "alice").await;
        host.ran();
        let repeat = host.send_as(&ROLLS_BACK, "alice").await;
        assert_eq!(reason(&repeat), "rolled-back", "{service_command}");
        assert!(host.ran().is_empty());
    }
}

#[tokio::test]
async fn the_refusal_is_kept_when_middleware_runs_a_command_as_someone_else() {
    let host = Host::new();
    let shared = Arc::downgrade(&host.shared);
    host.registry
        .add_middleware(Arc::new(move |name, _input, context, next| {
            let shared = shared.upgrade().unwrap();
            Box::pin(async move {
                if *name != *"note-write" {
                    let mut audit = context.clone();
                    audit.actor = Some(Actor::new(ActorKind::Human).with_id("bob"));
                    let registry = shared.registry();
                    registry.execute("note-write", json!({}), Some(audit)).await;
                }
                next(context).await
            })
        }));
    host.send_as(&ROLLS_BACK, "alice").await;
    let repeat = host.send_as(&ROLLS_BACK, "alice").await;
    assert_eq!(reason(&repeat), "rolled-back");
}

/// Sends `names` as an ordinary batch and, once its last entry runs, an atomic batch of them.
/// Answers that batch's result.
async fn while_last_runs(
    host: &Host,
    names: &'static [&'static str],
    wait: i64,
) -> BatchResult<Value> {
    let seen = Arc::new(Mutex::new(None));
    host.during(names[names.len() - 1], {
        let (shared, seen) = (Arc::downgrade(&host.shared), Arc::clone(&seen));
        hook(move |_| {
            let (shared, seen) = (shared.upgrade().unwrap(), Arc::clone(&seen));
            async move {
                if seen.lock().unwrap().is_none() {
                    shared.clock.advance(wait);
                    let result = send(&shared.registry(), names, None, CommandContext::new()).await;
                    *seen.lock().unwrap() = Some(result);
                }
            }
        })
    });
    let commands = names
        .iter()
        .map(|name| BatchCommand::new(*name, json!({})))
        .collect();
    host.registry
        .execute_batch_with_context(
            BatchRequest::new(commands),
            CommandContext::new().with_idempotency_key("order-1"),
        )
        .await;
    let result = seen.lock().unwrap().take();
    host.shared.during.lock().unwrap().clear();
    result.expect("the last entry ran")
}

fn retryable(result: &BatchResult<Value>) -> Option<bool> {
    result.error.as_ref().and_then(|error| error.retryable)
}

#[tokio::test]
async fn an_entry_running_elsewhere_is_resumed_by_a_repeat_once_it_ends() {
    for (names, ends, runs) in [
        (&["credit-add", "note-write"], "", 1),
        (&["credit-add", "always-fail"], "CONFLICT", 1),
        (&["credit-add", "always-busy"], "BUSY", 2),
    ] {
        let host = Host::new();
        let stopped = while_last_runs(&host, names, 0).await;
        assert_eq!(code(&stopped), "IDEMPOTENCY_IN_PROGRESS", "{names:?}");
        assert_eq!(retryable(&stopped), Some(true), "{names:?}");
        let repeat = host.send(names).await;
        assert_eq!(code(&repeat), ends, "{names:?}");
        // The other call's credit is never undone.
        let mut expected = vec![names[0]];
        expected.extend(std::iter::repeat_n(names[1], runs));
        assert_eq!(host.ran(), expected);
    }
}

#[tokio::test]
async fn the_other_calls_entries_stay_in_place_once_its_lease_is_over() {
    let host = Host::new();
    let late = while_last_runs(&host, &["credit-add", "note-write"], LEASE_MS + 1).await;
    assert_eq!(code(&late), "OUTCOME_UNKNOWN");
    assert_eq!(retryable(&late), Some(false));
    assert_eq!(late.summary.not_rolled_back, Some(vec!["cmd-0".to_owned()]));
    assert_eq!(host.ran(), ["credit-add", "note-write"]);
}

#[tokio::test]
async fn an_entry_running_elsewhere_is_not_retryable_without_a_safe_repeat() {
    // The key is not held for a caller whom only middleware names.
    let named = Host::new();
    named
        .registry
        .add_middleware(Arc::new(|_name, _input, mut context, next| {
            Box::pin(async move {
                context.actor = Some(Actor::new(ActorKind::Human).with_id("alice"));
                next(context).await
            })
        }));
    // A natural entry would run again.
    let natural = Host::new();
    for (host, names, ran) in [
        (
            &named,
            &["credit-add", "note-write"],
            vec!["credit-add", "note-write"],
        ),
        (
            &natural,
            &["level-set", "note-write"],
            vec!["level-set", "note-write", "level-set"],
        ),
    ] {
        let stopped = while_last_runs(host, names, 0).await;
        assert_eq!(code(&stopped), "IDEMPOTENCY_IN_PROGRESS", "{names:?}");
        assert_eq!(retryable(&stopped), Some(false), "{names:?}");
        assert_eq!(
            stopped.summary.not_rolled_back,
            Some(vec!["cmd-0".to_owned()])
        );
        assert_eq!(host.ran(), ran);
    }
}

#[tokio::test]
async fn an_undeclared_entry_that_relays_the_code_is_rolled_back() {
    let host = Host::new();
    let result = host.send(&["credit-add", "relay-write"]).await;
    assert_eq!(code(&result), "IDEMPOTENCY_IN_PROGRESS");
    assert_eq!(retryable(&result), Some(false));
    assert_eq!(result.summary.rolled_back, Some(1));
    assert_eq!(host.ran(), ["credit-add", "relay-write", "credit-remove"]);
}

#[tokio::test]
async fn a_replayed_entry_stays_when_only_middleware_names_the_caller() {
    let host = Host::new();
    host.registry.add_middleware(auth());
    let commands = ROLLS_BACK
        .iter()
        .map(|name| BatchCommand::new(*name, json!({})))
        .collect();
    host.registry
        .execute_batch_with_context(
            BatchRequest::new(commands),
            as_user("alice").with_idempotency_key("order-1"),
        )
        .await;
    let result = send(&host.registry, &ROLLS_BACK, None, as_user("alice")).await;
    assert_eq!(result.summary.rolled_back, Some(0));
    assert_eq!(
        result.summary.not_rolled_back,
        Some(vec!["cmd-0".to_owned()])
    );
    assert_eq!(host.ran(), ROLLS_BACK);
}

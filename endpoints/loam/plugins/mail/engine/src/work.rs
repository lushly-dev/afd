//! The work a running server carries on (the specification's 3.2 and 5.7):
//! a pass of sync every few minutes and whenever one is asked for, and a
//! rebuild when one is asked for or a stopped one is found.
//!
//! - One piece of work runs at a time, in the background, so that a call
//!   returns within a mounted call's limits: `mail-sync` and `mail-rebuild`
//!   on a server ask for the work and return at once, and so does a person's
//!   change too large for a call (the specification's 9.1).
//! - An operation runs a slice of its batches at a time, and waits behind a
//!   pass that is due or asked for, so that a long change does not hold new
//!   mail back.
//! - While nothing else runs or waits, mail an older derivation read is read
//!   again from the store, a batch at a time.
//! - A rebuild goes before a pass that waits beside it. One that a stop left
//!   unfinished is carried on as the server starts: until it ends, new mail
//!   waits for it to be derived.
//! - A pass of every account is due five minutes after the last pass of
//!   every account; asking for one account's pass does not put it off.
//! - `mail-status` reports what runs, what waits and how the last of each
//!   ended, in ids, counts and the engine's own words.
//! - Without a server nothing here runs, and the two commands work inline.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::Poll;
use std::time::{Duration, Instant};

use afd::{Clock, SystemClock};
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};

use crate::engine::Engine;
use crate::sync::SyncCounts;

/// Which accounts a pass of sync covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Accounts {
    /// Every account.
    All,
    /// The account with this id.
    One(i64),
}

impl Accounts {
    /// One pass that covers both what was asked before and `other`.
    fn with(self, other: Self) -> Self {
        match (self, other) {
            (Self::One(a), Self::One(b)) if a == b => self,
            _ => Self::All,
        }
    }

    fn id(self) -> Option<i64> {
        match self {
            Self::All => None,
            Self::One(id) => Some(id),
        }
    }

    /// Human-readable id prefix for task status messages (never names or addresses).
    #[must_use]
    pub fn label(self) -> String {
        match self {
            Self::All => "all accounts".to_string(),
            Self::One(id) => format!("account {id}"),
        }
    }
}

/// Live state of a sync pass, observed by MCP tasks waiting on it.
#[derive(Debug, Clone, Default)]
pub struct PassSnapshot {
    /// Latest progress message in ids and counts only, if any.
    pub message: Option<String>,
    /// Latest structured counts for the pass.
    pub counts: SyncCounts,
    /// The pass's ending outcome once it has finished.
    pub ended: Option<Value>,
}

/// What a task waiting on a sync pass holds.
#[derive(Debug)]
pub struct SyncTaskHandle {
    /// The pass this waiter is attached to.
    pub pass_id: u64,
    /// This task's unique waiter id on that pass.
    pub waiter_id: u64,
    /// Live progress and completion receiver.
    pub rx: watch::Receiver<PassSnapshot>,
}

/// What happened when a cancelled task withdrew its request from a pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WithdrawOutcome {
    /// Nothing else waited on the pass, so it was stopped (or unqueued).
    Stopped,
    /// Another task, a direct request, or the schedule still waits on it.
    Continues,
    /// The pass had already ended.
    AlreadyEnded,
}

#[derive(Debug)]
struct PassWatch {
    tx: watch::Sender<PassSnapshot>,
}

impl PassWatch {
    fn new(initial_message: String) -> Self {
        let (tx, _) = watch::channel(PassSnapshot {
            message: Some(initial_message),
            counts: SyncCounts::default(),
            ended: None,
        });
        Self { tx }
    }

    fn update_progress(&self, counts: SyncCounts, message: String) {
        self.tx.send_modify(|snapshot| {
            snapshot.counts = counts;
            snapshot.message = Some(message);
        });
    }

    fn finish(&self, outcome: Value) {
        self.tx.send_modify(|snapshot| {
            snapshot.ended = Some(outcome);
        });
    }
}

#[derive(Debug)]
struct QueuedSync {
    pass_id: u64,
    accounts: Accounts,
    direct: bool,
    scheduled: bool,
    tasks: HashSet<u64>,
    watch: Arc<PassWatch>,
}

impl QueuedSync {
    fn new(pass_id: u64, accounts: Accounts, direct: bool, scheduled: bool) -> Self {
        Self {
            pass_id,
            accounts,
            direct,
            scheduled,
            tasks: HashSet::new(),
            watch: Arc::new(PassWatch::new(format!("{}: queued", accounts.label()))),
        }
    }
}

/// What runs now.
#[derive(Debug)]
enum Running {
    Sync {
        pass_id: u64,
        accounts: Accounts,
        started_at: i64,
        direct: bool,
        scheduled: bool,
        tasks: HashSet<u64>,
        stop: Arc<AtomicBool>,
        watch: Arc<PassWatch>,
    },
    Rebuild {
        started_at: i64,
        done: u64,
        total: u64,
    },
    Operation {
        id: i64,
        started_at: i64,
    },
}

/// How a piece of work ended.
#[derive(Debug, Clone)]
struct Ended {
    started_at: i64,
    ended_at: i64,
    outcome: Value,
}

#[derive(Debug)]
struct State {
    serving: bool,
    /// Nothing new starts: a command that must not run beside the work,
    /// such as removing an account, holds it back.
    paused: bool,
    sync_asked: Option<QueuedSync>,
    /// A rebuild waits; `true` when it carries on one begun before.
    rebuild_asked: Option<bool>,
    running: Option<Running>,
    /// Operations that wait for their next slice, in order.
    operations: VecDeque<i64>,
    last_sync: Option<Ended>,
    last_rebuild: Option<Ended>,
    last_operation: Option<Ended>,
    /// When the next pass of every account is due, by the wall clock, as
    /// `mail-status` reports it.
    next_sync_at: i64,
    /// The same, by a clock that never goes back, as the worker waits for it.
    next_due: Instant,
    /// When a rebuild that failed and left the store rebuilding is tried
    /// again.
    rebuild_retry: Option<Instant>,
    /// Monotonic id for each sync pass.
    next_pass_id: u64,
    /// Monotonic id for each task waiter on a sync pass.
    next_waiter_id: u64,
    /// Final status messages recorded by cancelled sync tasks, keyed by trace id.
    cancel_messages: HashMap<String, String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            serving: false,
            paused: false,
            sync_asked: None,
            rebuild_asked: None,
            running: None,
            operations: VecDeque::new(),
            last_sync: None,
            last_rebuild: None,
            last_operation: None,
            next_sync_at: 0,
            next_due: Instant::now(),
            rebuild_retry: None,
            next_pass_id: 1,
            next_waiter_id: 1,
            cancel_messages: HashMap::new(),
        }
    }
}

impl State {
    fn next_pass_id(&mut self) -> u64 {
        let id = self.next_pass_id;
        self.next_pass_id = self.next_pass_id.wrapping_add(1).max(1);
        id
    }

    fn next_waiter_id(&mut self) -> u64 {
        let id = self.next_waiter_id;
        self.next_waiter_id = self.next_waiter_id.wrapping_add(1).max(1);
        id
    }
}

/// What the server will do, and has done.
#[derive(Debug, Default)]
pub struct Work {
    state: Mutex<State>,
    wake: Notify,
}

/// What asking for work found: whether this request added it, and whether
/// work of its kind runs now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asked {
    /// The work was not waiting before; it waits now.
    pub queued: bool,
    /// Work of this kind runs now.
    pub running: bool,
}

impl Asked {
    /// As a result.
    #[must_use]
    pub fn json(self, work: &str) -> Value {
        json!({ "work": work, "queued": self.queued, "running": self.running })
    }
}

/// The server's work held back: nothing new starts until it is dropped.
#[derive(Debug)]
pub struct Paused<'a> {
    work: &'a Work,
}

impl Drop for Paused<'_> {
    fn drop(&mut self) {
        self.work.state().paused = false;
        self.work.wake.notify_one();
    }
}

/// The piece of work the worker takes next.
#[derive(Debug)]
enum Job {
    Sync {
        pass_id: u64,
        accounts: Accounts,
        stop: Arc<AtomicBool>,
    },
    /// `true` when it carries on a rebuild begun before.
    Rebuild(bool),
    /// A slice of an operation's batches.
    Operation(i64),
}

impl Work {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether a server runs this engine's work: then `mail-sync` and
    /// `mail-rebuild` ask for it, and a call's limits apply.
    #[must_use]
    pub fn serving(&self) -> bool {
        self.state().serving
    }

    /// Asks for a pass of sync over `accounts`, after any that runs now.
    pub fn ask_sync(&self, accounts: Accounts) -> Asked {
        let asked = {
            let mut state = self.state();
            let running = matches!(state.running, Some(Running::Sync { .. }));
            let queued = state.sync_asked.is_none();
            match &mut state.sync_asked {
                Some(before) => {
                    before.accounts = before.accounts.with(accounts);
                    before.direct = true;
                }
                None => {
                    let pass_id = state.next_pass_id();
                    state.sync_asked = Some(QueuedSync::new(pass_id, accounts, true, false));
                }
            }
            Asked { queued, running }
        };
        self.wake.notify_one();
        asked
    }

    /// Asks for a pass of sync on behalf of an MCP task and returns a handle
    /// to watch its progress and completion. Always merges into the queued
    /// pass (after any pass that runs now), matching [`Self::ask_sync`].
    #[must_use]
    pub fn ask_sync_task(&self, accounts: Accounts) -> SyncTaskHandle {
        let handle = {
            let mut state = self.state();
            let waiter_id = state.next_waiter_id();
            let (pass_id, rx) = match &mut state.sync_asked {
                Some(before) => {
                    before.accounts = before.accounts.with(accounts);
                    before.tasks.insert(waiter_id);
                    (before.pass_id, before.watch.tx.subscribe())
                }
                None => {
                    let pass_id = state.next_pass_id();
                    let mut queued = QueuedSync::new(pass_id, accounts, false, false);
                    queued.tasks.insert(waiter_id);
                    let rx = queued.watch.tx.subscribe();
                    state.sync_asked = Some(queued);
                    (pass_id, rx)
                }
            };
            SyncTaskHandle {
                pass_id,
                waiter_id,
                rx,
            }
        };
        self.wake.notify_one();
        handle
    }

    /// Withdraws a cancelled task's request from pass `pass_id`. Stops the
    /// pass at its next step (or drops it from the queue) only when nothing
    /// else waits on it and it is not the scheduled pass.
    pub fn withdraw_sync_task(&self, pass_id: u64, waiter_id: u64) -> WithdrawOutcome {
        let mut state = self.state();
        if let Some(Running::Sync {
            pass_id: running_id,
            direct,
            scheduled,
            tasks,
            stop,
            ..
        }) = &mut state.running
            && *running_id == pass_id
        {
            tasks.remove(&waiter_id);
            if tasks.is_empty() && !*direct && !*scheduled {
                stop.store(true, Ordering::Release);
                return WithdrawOutcome::Stopped;
            }
            return WithdrawOutcome::Continues;
        }
        if let Some(queued) = &mut state.sync_asked
            && queued.pass_id == pass_id
        {
            queued.tasks.remove(&waiter_id);
            if queued.tasks.is_empty() && !queued.direct && !queued.scheduled {
                state.sync_asked = None;
                return WithdrawOutcome::Stopped;
            }
            return WithdrawOutcome::Continues;
        }
        WithdrawOutcome::AlreadyEnded
    }

    /// Detaches a task whose wait ended before its run budget (`finished: false`):
    /// removes the task waiter without stopping the pass.
    pub fn detach_sync_task(&self, pass_id: u64, waiter_id: u64) {
        let mut state = self.state();
        if let Some(Running::Sync {
            pass_id: running_id,
            tasks,
            ..
        }) = &mut state.running
            && *running_id == pass_id
        {
            tasks.remove(&waiter_id);
            return;
        }
        if let Some(queued) = &mut state.sync_asked
            && queued.pass_id == pass_id
        {
            queued.tasks.remove(&waiter_id);
        }
    }

    /// Publishes structured progress for the running sync pass `pass_id`.
    pub fn sync_progress(&self, pass_id: u64, counts: SyncCounts, message: String) {
        let state = self.state();
        if let Some(Running::Sync {
            pass_id: running_id,
            watch,
            ..
        }) = &state.running
            && *running_id == pass_id
        {
            watch.update_progress(counts, message);
        }
    }

    /// Records the final `statusMessage` of a cancelled sync task for its
    /// `trace_id`, consumed when the task store applies `Cancelled`.
    pub fn record_cancel_message(&self, trace_id: &str, message: String) {
        self.state()
            .cancel_messages
            .insert(trace_id.to_string(), message);
    }

    /// Takes the final `statusMessage` recorded for a cancelled sync task.
    #[must_use]
    pub fn take_cancel_message(&self, trace_id: &str) -> Option<String> {
        self.state().cancel_messages.remove(trace_id)
    }

    /// Asks for a rebuild, after the work that runs now. The caller has
    /// already marked the store as rebuilding, so that a stop before this one
    /// runs loses nothing: the next server carries it on. `resumed` says
    /// whether it was marked before this request.
    pub fn ask_rebuild(&self, resumed: bool) -> Asked {
        let asked = {
            let mut state = self.state();
            let running = matches!(state.running, Some(Running::Rebuild { .. }));
            // The rebuild that runs covers the request, unless the request
            // marked the store anew after it finished.
            let queued = state.rebuild_asked.is_none() && !(running && resumed);
            if queued {
                state.rebuild_asked = Some(resumed);
            }
            Asked { queued, running }
        };
        self.wake.notify_one();
        asked
    }

    /// Asks for operation `id` to run, after the work that runs now.
    /// Returns whether it was not waiting already.
    pub fn ask_operation(&self, id: i64) -> bool {
        let queued = {
            let mut state = self.state();
            let running =
                matches!(state.running, Some(Running::Operation { id: now, .. }) if now == id);
            let queued = !running && !state.operations.contains(&id);
            if queued {
                state.operations.push_back(id);
            }
            queued
        };
        self.wake.notify_one();
        queued
    }

    /// Whether operation `id` waits for its next slice, or runs one now.
    #[must_use]
    pub fn operation_waits(&self, id: i64) -> bool {
        let state = self.state();
        state.operations.contains(&id)
            || matches!(state.running, Some(Running::Operation { id: now, .. }) if now == id)
    }

    pub(crate) fn forget_operations(&self, removed: &HashSet<i64>) {
        self.state().operations.retain(|id| !removed.contains(id));
    }

    /// Drops a pass asked for `account` alone, once the account is gone.
    pub fn forget_account(&self, account: i64) {
        let mut state = self.state();
        if state
            .sync_asked
            .as_ref()
            .is_some_and(|queued| queued.accounts == Accounts::One(account))
            && let Some(queued) = state.sync_asked.take()
        {
            queued.watch.finish(failed(&afd::CommandError::new(
                "ACCOUNT_NOT_FOUND",
                format!("account {account} was removed before sync started"),
            )));
        }
    }

    /// Holds the server's work back until what this returns is dropped, so
    /// that a command can change what the work reads. `None` while work
    /// runs, or another holds it back.
    #[must_use]
    pub fn pause(&self) -> Option<Paused<'_>> {
        let mut state = self.state();
        if state.running.is_some() || state.paused {
            return None;
        }
        state.paused = true;
        Some(Paused { work: self })
    }

    /// The work as `mail-status` reports it; `null` when no server runs it.
    #[must_use]
    pub fn status(&self) -> Value {
        let state = self.state();
        if !state.serving {
            return Value::Null;
        }
        let ended = |ended: &Option<Ended>| match ended {
            Some(ended) => json!({
                "startedAt": ended.started_at,
                "endedAt": ended.ended_at,
                "outcome": ended.outcome,
            }),
            None => Value::Null,
        };
        let (mut sync_running, mut rebuild_running, mut operation_running) =
            (Value::Null, Value::Null, Value::Null);
        match &state.running {
            Some(Running::Sync {
                accounts,
                started_at,
                ..
            }) => sync_running = json!({ "account": accounts.id(), "startedAt": started_at }),
            Some(Running::Rebuild {
                started_at,
                done,
                total,
            }) => {
                // The highest message id derived, and the highest there is.
                rebuild_running = json!({ "startedAt": started_at, "throughMessage": done, "lastMessage": total });
            }
            Some(Running::Operation { id, started_at }) => {
                operation_running = json!({ "operation": id, "startedAt": started_at });
            }
            None => {}
        }
        json!({
            "paused": state.paused,
            "sync": {
                "running": sync_running,
                "queued": state.sync_asked.as_ref().map(|queued| json!({ "account": queued.accounts.id() })),
                "everyAccountDueAt": state.next_sync_at,
                "last": ended(&state.last_sync),
            },
            "rebuild": {
                "running": rebuild_running,
                "queued": state.rebuild_asked.is_some(),
                "retryQueued": state.rebuild_retry.is_some(),
                "last": ended(&state.last_rebuild),
            },
            "operations": {
                "running": operation_running,
                "queued": state.operations.iter().collect::<Vec<_>>(),
                "last": ended(&state.last_operation),
            },
        })
    }

    /// Takes the next piece of work, if one waits or a pass is due: a
    /// rebuild first, then a pass, which covers every account when that is
    /// due, then a slice of an operation.
    fn take(&self, now: i64, at: Instant) -> Option<Job> {
        let mut state = self.state();
        if state.paused {
            return None;
        }
        let retry = state.rebuild_retry.is_some_and(|retry| at >= retry);
        let rebuild = match state.rebuild_asked.take() {
            Some(resumed) => Some(resumed),
            None if retry => Some(true),
            None => None,
        };
        if let Some(resumed) = rebuild {
            state.rebuild_retry = None;
            state.running = Some(Running::Rebuild {
                started_at: now,
                done: 0,
                total: 0,
            });
            return Some(Job::Rebuild(resumed));
        }
        if at >= state.next_due {
            match &mut state.sync_asked {
                Some(queued) => {
                    queued.accounts = Accounts::All;
                    queued.scheduled = true;
                }
                None => {
                    let pass_id = state.next_pass_id();
                    state.sync_asked = Some(QueuedSync::new(pass_id, Accounts::All, false, true));
                }
            }
        }
        if let Some(queued) = state.sync_asked.take() {
            let stop = Arc::new(AtomicBool::new(false));
            let pass_id = queued.pass_id;
            let accounts = queued.accounts;
            state.running = Some(Running::Sync {
                pass_id,
                accounts,
                started_at: now,
                direct: queued.direct,
                scheduled: queued.scheduled,
                tasks: queued.tasks,
                stop: Arc::clone(&stop),
                watch: queued.watch,
            });
            return Some(Job::Sync {
                pass_id,
                accounts,
                stop,
            });
        }
        let id = state.operations.pop_front()?;
        state.running = Some(Running::Operation {
            id,
            started_at: now,
        });
        Some(Job::Operation(id))
    }

    /// How long until a pass, or a rebuild tried again, is due without
    /// being asked for.
    fn until_due(&self, at: Instant) -> Duration {
        let state = self.state();
        if !state.paused && !state.operations.is_empty() {
            return Duration::ZERO;
        }
        if state.paused {
            // Woken when the work is let go.
            return Duration::from_secs(3600);
        }
        let due = match state.rebuild_retry {
            Some(retry) => retry.min(state.next_due),
            None => state.next_due,
        };
        due.saturating_duration_since(at)
    }

    /// Tries a rebuild that failed again at `at`, unless one is asked for
    /// before.
    fn retry_rebuild(&self, at: Instant) {
        self.state().rebuild_retry = Some(at);
    }

    fn rebuilt(&self, done: u64, total: u64) {
        if let Some(Running::Rebuild {
            done: at,
            total: of,
            ..
        }) = &mut self.state().running
        {
            *at = done;
            *of = total;
        }
    }

    /// Records the end of the running work. After a pass of every account,
    /// the next is due `every` from now.
    fn ended(&self, now: i64, at: Instant, outcome: Value, every: Duration) {
        let mut state = self.state();
        match state.running.take() {
            Some(Running::Sync {
                accounts,
                started_at,
                watch,
                ..
            }) => {
                watch.finish(outcome.clone());
                state.last_sync = Some(Ended {
                    started_at,
                    ended_at: now,
                    outcome,
                });
                if accounts == Accounts::All {
                    let every_ms = i64::try_from(every.as_millis()).unwrap_or(i64::MAX);
                    state.next_sync_at = now.saturating_add(every_ms);
                    state.next_due = at.checked_add(every).unwrap_or(at);
                }
            }
            Some(Running::Rebuild { started_at, .. }) => {
                state.last_rebuild = Some(Ended {
                    started_at,
                    ended_at: now,
                    outcome,
                });
            }
            Some(Running::Operation { id, started_at }) => {
                // A slice that left work to do waits for its next turn.
                if outcome.get("state").and_then(Value::as_str) == Some("running")
                    && !state.operations.contains(&id)
                {
                    state.operations.push_back(id);
                }
                state.last_operation = Some(Ended {
                    started_at,
                    ended_at: now,
                    outcome,
                });
            }
            None => {}
        }
    }

    /// Marks the engine as served from `now`, with a pass of every account
    /// due at once, after a rebuild a stop left unfinished.
    fn begin(&self, now: i64, at: Instant, rebuild_unfinished: bool) {
        let mut state = self.state();
        state.serving = true;
        state.next_sync_at = now;
        state.next_due = at;
        if rebuild_unfinished && state.rebuild_asked.is_none() {
            state.rebuild_asked = Some(true);
        }
    }

    /// Marks the engine as no longer served.
    fn end(&self) {
        let mut state = self.state();
        state.serving = false;
        let stopped = failed(&afd::CommandError::new(
            "SERVER_STOPPED",
            "the server stopped before the sync pass finished",
        ));
        if let Some(Running::Sync { stop, watch, .. }) = state.running.take() {
            stop.store(true, Ordering::Release);
            watch.finish(stopped.clone());
        }
        if let Some(queued) = state.sync_asked.take() {
            queued.watch.finish(stopped);
        }
        state.operations.clear();
        state.cancel_messages.clear();
    }
}

/// The server's work, running in the background until it is stopped.
#[derive(Debug)]
pub struct Worker {
    engine: Arc<Engine>,
    task: tokio::task::JoinHandle<()>,
}

impl Worker {
    /// Marks `engine` as served, so that from now on `mail-sync` and
    /// `mail-rebuild` ask for work and a call's limits apply, and starts its
    /// work. Call it inside a Tokio runtime, with the store open.
    #[must_use]
    pub fn start(engine: &Arc<Engine>) -> Self {
        // A store that cannot be read now is reported by the first pass.
        let unfinished = engine
            .with_store(|store| store.rebuilding())
            .unwrap_or(false);
        engine
            .work()
            .begin(SystemClock.now(), Instant::now(), unfinished);
        Self {
            engine: Arc::clone(engine),
            task: tokio::spawn(run(Arc::clone(engine))),
        }
    }

    /// Stops the work between two of its steps, and waits for it. A pass
    /// asked for and not begun is dropped: the next server syncs as it
    /// starts. A rebuild asked for is kept in the store, and carried on then.
    pub async fn stop(self) {
        self.task.abort();
        let _ = self.task.await;
        self.engine.work().end();
    }
}

/// A failure as a piece of work's outcome.
fn failed(error: &afd::CommandError) -> Value {
    // The suggestion goes with it: a stopped operation's says what to do
    // before it is resumed, such as signing in again.
    match &error.suggestion {
        Some(suggestion) => json!({ "error": {
            "code": error.code, "message": error.message, "suggestion": suggestion,
        } }),
        None => json!({ "error": { "code": error.code, "message": error.message } }),
    }
}

/// Runs `work` to its end, and a panic in it as a failure, so that one
/// broken step does not end the server's work for good.
async fn guarded(work: impl Future<Output = Value>) -> Value {
    let mut work = Box::pin(work);
    std::future::poll_fn(move |context| {
        match std::panic::catch_unwind(AssertUnwindSafe(|| work.as_mut().poll(context))) {
            Ok(polled) => polled,
            Err(_) => Poll::Ready(failed(&afd::CommandError::new(
                "COMMAND_EXECUTION_ERROR",
                "the work failed unexpectedly",
            ))),
        }
    })
    .await
}

/// Runs the server's work until the task is stopped: a pass of sync at
/// once and every `every` after the last pass of every account ended, and
/// whatever is asked for between. Stopping it between two steps leaves the
/// store as sync and rebuild leave it after any stop: they carry on next
/// time.
async fn run(engine: Arc<Engine>) {
    let clock = SystemClock;
    let work = engine.work();
    loop {
        // Made before looking, so a request that comes in between wakes it.
        let woken = work.wake.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        let job = work.take(clock.now(), Instant::now());
        let outcome = match job {
            Some(Job::Sync {
                pass_id,
                accounts,
                ref stop,
            }) => {
                guarded(async {
                    match crate::commands::sync_now_for_work(
                        &engine,
                        accounts.id(),
                        &clock,
                        pass_id,
                        stop,
                    )
                    .await
                    {
                        Ok(report) => report,
                        Err(error) => failed(&error),
                    }
                })
                .await
            }
            Some(Job::Rebuild(resumed)) => {
                guarded(async {
                    let rebuilt =
                        crate::commands::rebuild_in_steps(&engine, clock.now(), resumed, |step| {
                            work.rebuilt(step.done, step.total);
                        })
                        .await;
                    match rebuilt {
                        Ok(rebuilt) => rebuilt,
                        Err(error) => failed(&error),
                    }
                })
                .await
            }
            Some(Job::Operation(id)) => {
                guarded(async {
                    match crate::operate::run_slice(&engine, id, &clock).await {
                        Ok(outcome) => outcome,
                        Err(error) => failed(&error),
                    }
                })
                .await
            }
            None => {
                // With nothing else to do, mail an older derivation read is
                // read again, a batch between two looks for work.
                if !work.state().paused {
                    let batch = guarded(async {
                        // Looked at again with the store held: a command that
                        // paused the work has the store to itself after this.
                        let batch = engine.with_store(|store| {
                            if work.state().paused {
                                return Ok(0);
                            }
                            store.rederive_stale(200, clock.now())
                        });
                        match batch {
                            Ok(batch) => json!(batch),
                            // Tried again when the work next wakes.
                            Err(error) => {
                                engine.report(&format!("stored mail not derived again: {error}"));
                                Value::Null
                            }
                        }
                    })
                    .await;
                    if batch.as_u64().is_some_and(|batch| batch > 0) {
                        // Calls that wait for the store take it first.
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        continue;
                    }
                }
                let wait = work.until_due(Instant::now());
                tokio::select! {
                    () = woken => {}
                    () = tokio::time::sleep(wait) => {}
                }
                continue;
            }
        };
        let failed_rebuild = matches!(job, Some(Job::Rebuild(_))) && outcome.get("error").is_some();
        let every = engine.sync_options().every;
        work.ended(clock.now(), Instant::now(), outcome, every);
        // A rebuild that failed and left the store rebuilding holds new mail
        // back until it ends: it is tried again after a pass's interval.
        if failed_rebuild
            && engine
                .with_store(|store| store.rebuilding())
                .unwrap_or(true)
        {
            work.retry_rebuild(
                Instant::now()
                    .checked_add(every)
                    .unwrap_or_else(Instant::now),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EVERY: Duration = Duration::from_secs(300);

    /// A stopped operation's suggestion, such as signing in again before
    /// resuming it, is kept in the work's outcome (#4235).
    #[test]
    fn a_failure_keeps_its_suggestion() {
        let error = crate::commands::provider_failure(&crate::provider::ProviderError::ReadOnly);
        let outcome = failed(&error);
        assert_eq!(outcome["error"]["code"], "SIGN_IN_REQUIRED");
        let suggestion = outcome["error"]["suggestion"].as_str().unwrap_or_default();
        assert!(suggestion.contains("mail-account-add"), "{outcome}");
        let bare = failed(&afd::CommandError::new("STORE_FAILED", "no"));
        assert!(bare["error"].get("suggestion").is_none(), "{bare}");
    }

    fn sync_accounts(job: Option<Job>) -> Option<Accounts> {
        match job {
            Some(Job::Sync { accounts, .. }) => Some(accounts),
            _ => None,
        }
    }

    fn is_rebuild(job: Option<Job>, expected: bool) -> bool {
        matches!(job, Some(Job::Rebuild(resumed)) if resumed == expected)
    }

    #[test]
    fn requests_merge_and_a_rebuild_goes_first() {
        let work = Work::default();
        assert_eq!(work.status(), Value::Null, "nothing is reported unserved");
        let start = Instant::now();
        work.begin(0, start, false);
        let asked = work.ask_sync(Accounts::One(1));
        assert!(asked.queued && !asked.running);
        assert!(!work.ask_sync(Accounts::One(2)).queued, "it already waits");
        assert!(work.ask_rebuild(false).queued);
        assert!(!work.ask_rebuild(true).queued);
        assert!(is_rebuild(work.take(0, start), false));
        // Asked again while it runs: it covers the request.
        let asked = work.ask_rebuild(true);
        assert!(asked.running && !asked.queued);
        // Asked again after it finished, marking the store anew: it waits.
        let asked = work.ask_rebuild(false);
        assert!(asked.running && asked.queued);
        work.ended(5, start, json!({ "messages": 0 }), EVERY);
        assert!(is_rebuild(work.take(6, start), false));
        work.ended(7, start, json!({}), EVERY);
        // Two accounts asked for become one pass of every account; it is due
        // at once in any case.
        assert_eq!(sync_accounts(work.take(8, start)), Some(Accounts::All));
        assert!(work.ask_sync(Accounts::One(1)).running);
        work.ended(10, start, json!({}), EVERY);
        assert_eq!(sync_accounts(work.take(11, start)), Some(Accounts::One(1)));
        work.ended(20, start, json!({}), EVERY);
        // Nothing waits, and the next pass of every account is due five
        // minutes after the last one, not after the pass of one.
        assert!(work.take(21, start).is_none());
        assert_eq!(work.until_due(start), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(300_010));
        assert_eq!(
            sync_accounts(work.take(300_010, start + EVERY)),
            Some(Accounts::All)
        );
        assert_eq!(work.status()["rebuild"]["last"]["outcome"], json!({}));
    }

    #[test]
    fn asking_for_one_account_does_not_put_off_the_others() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(1, start, json!({}), EVERY);
        // Account 1 asked for just before every account is due, again and
        // again: every account's pass still comes when it is due.
        let just_before = start + EVERY - Duration::from_secs(1);
        work.ask_sync(Accounts::One(1));
        assert_eq!(
            sync_accounts(work.take(2, just_before)),
            Some(Accounts::One(1))
        );
        work.ended(3, just_before, json!({}), EVERY);
        work.ask_sync(Accounts::One(1));
        assert_eq!(
            sync_accounts(work.take(4, start + EVERY)),
            Some(Accounts::All)
        );
    }

    #[test]
    fn a_rebuild_a_stop_left_is_carried_on_first() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, true);
        assert!(is_rebuild(work.take(0, start), true));
        work.ended(1, start, json!({}), EVERY);
        assert_eq!(sync_accounts(work.take(2, start)), Some(Accounts::All));
        work.end();
        assert_eq!(work.status(), Value::Null);
    }

    #[test]
    fn a_panic_in_the_work_is_its_failure() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let outcome = runtime.block_on(guarded(async {
            if Instant::now().elapsed() < Duration::from_secs(3600) {
                panic!("broken");
            }
            json!({})
        }));
        assert_eq!(outcome["error"]["code"], json!("COMMAND_EXECUTION_ERROR"));
    }

    #[test]
    fn a_rebuild_that_failed_is_tried_again_after_an_interval() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, true);
        assert!(is_rebuild(work.take(0, start), true));
        work.ended(
            1,
            start,
            json!({ "error": { "code": "STORE_FAILED" } }),
            EVERY,
        );
        work.retry_rebuild(start + EVERY);
        assert_eq!(work.status()["rebuild"]["retryQueued"], json!(true));
        assert_eq!(sync_accounts(work.take(2, start)), Some(Accounts::All));
        work.ended(3, start, json!({}), EVERY);
        assert!(work.take(4, start).is_none());
        assert_eq!(work.until_due(start), EVERY);
        assert!(is_rebuild(work.take(5, start + EVERY), true));
        assert_eq!(work.status()["rebuild"]["retryQueued"], json!(false));
    }

    #[test]
    fn work_held_back_starts_nothing_until_let_go() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        let paused = work.pause().unwrap();
        assert!(work.pause().is_none(), "one hold at a time");
        work.ask_rebuild(false);
        assert!(work.take(0, start).is_none());
        assert_eq!(work.until_due(start), Duration::from_secs(3600));
        drop(paused);
        assert!(is_rebuild(work.take(1, start), false));
        assert!(work.pause().is_none(), "work runs");
    }

    #[tokio::test]
    async fn removal_wakes_the_worker_with_rebuild_ahead_of_due_sync() {
        use crate::cli::{Local, Runner};
        use std::task::{Context, Wake, Waker};

        // Run the worker's first scheduling decision synchronously on wake.
        struct Ready(Arc<Engine>);
        impl Wake for Ready {
            fn wake(self: Arc<Self>) {
                let _ = self.0.work().take(1, Instant::now());
            }
        }

        let directory = tempfile::tempdir().unwrap();
        let engine = Arc::new(Engine::new(Some(crate::home::Home::at(
            directory.path().join("data"),
        ))));
        engine
            .with_store(|store| store.add_account("icloud", "a@example.com", 0))
            .unwrap();
        let registry = crate::registry(&engine).unwrap();
        let local = Local(&registry);
        let work = engine.work();
        work.begin(0, Instant::now(), false);
        let name = "mail-account-remove";
        let input = json!({"account": 1});
        let held = local.run(name, input.clone(), true, None).await;
        let token = held.error.unwrap().details.unwrap()["approvalToken"]
            .as_str()
            .unwrap()
            .to_owned();
        let waker = Waker::from(Arc::new(Ready(Arc::clone(&engine))));
        let mut notified = std::pin::pin!(work.wake.notified());
        assert!(
            notified
                .as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
        );
        let removed = local.run(name, input, true, Some(token)).await;
        assert!(removed.success, "{removed:?}");
        assert!(
            work.status()["sync"]["running"].is_null(),
            "{}",
            work.status()
        );
        assert!(is_rebuild(work.take(2, Instant::now()), false));
    }

    #[tokio::test]
    async fn a_late_handoff_cannot_queue_a_missing_operation() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Arc::new(Engine::new(Some(crate::home::Home::at(
            directory.path().join("data"),
        ))));
        engine.work().begin(0, Instant::now(), false);
        // Removal won the store lock between creating the operation and
        // handing it to the worker. Its record no longer exists.
        let result = crate::changes::carry_out(
            &engine,
            1,
            engine.change_options().inline_most + 1,
            &afd::CommandContext::new(),
        )
        .await;
        assert!(!result.success);
        assert!(!engine.work().operation_waits(1));
    }

    #[test]
    fn a_pass_asked_for_a_removed_account_alone_is_dropped() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(1, start, json!({}), EVERY);
        work.ask_sync(Accounts::One(3));
        work.forget_account(4);
        work.forget_account(3);
        assert!(work.take(2, start).is_none());
        // A pass of every account stays.
        work.ask_sync(Accounts::All);
        work.forget_account(3);
        assert_eq!(sync_accounts(work.take(3, start)), Some(Accounts::All));
    }

    #[test]
    fn task_cancel_stops_only_when_nothing_else_waits() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        // Complete the initial scheduled pass so the next is 5 min away.
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(10, start, json!({}), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(300_010));

        // Alone: cancelling stops the pass and leaves everyAccountDueAt unchanged.
        let solo = work.ask_sync_task(Accounts::One(1));
        let Some(Job::Sync { stop, .. }) = work.take(20, start) else {
            panic!("expected sync job");
        };
        assert!(!stop.load(Ordering::Acquire));
        assert_eq!(
            work.withdraw_sync_task(solo.pass_id, solo.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(stop.load(Ordering::Acquire));
        work.ended(30, start, json!({}), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(300_010));

        // Two tasks merged into the same queued pass: cancelling the first leaves it running.
        let first = work.ask_sync_task(Accounts::One(1));
        let second = work.ask_sync_task(Accounts::One(1));
        assert_eq!(first.pass_id, second.pass_id);
        let Some(Job::Sync { stop, .. }) = work.take(40, start) else {
            panic!("expected sync job");
        };
        assert_eq!(
            work.withdraw_sync_task(first.pass_id, first.waiter_id),
            WithdrawOutcome::Continues
        );
        assert!(!stop.load(Ordering::Acquire));
        assert_eq!(
            work.withdraw_sync_task(second.pass_id, second.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(stop.load(Ordering::Acquire));
        work.ended(50, start, json!({}), EVERY);

        // A direct request merged into the same queued pass: cancelling the task leaves it running.
        let task = work.ask_sync_task(Accounts::One(2));
        work.ask_sync(Accounts::One(2));
        let Some(Job::Sync { stop, .. }) = work.take(60, start) else {
            panic!("expected sync job");
        };
        assert_eq!(
            work.withdraw_sync_task(task.pass_id, task.waiter_id),
            WithdrawOutcome::Continues
        );
        assert!(!stop.load(Ordering::Acquire));
        work.ended(70, start, json!({}), EVERY);

        // Scheduled pass: a task queued when the schedule is due merges into it,
        // and cancelling the task leaves the scheduled pass running.
        let joined = work.ask_sync_task(Accounts::One(1));
        let Some(Job::Sync {
            pass_id,
            accounts,
            stop,
        }) = work.take(300_010, start + EVERY)
        else {
            panic!("expected scheduled sync job");
        };
        assert_eq!(pass_id, joined.pass_id);
        assert_eq!(accounts, Accounts::All);
        assert_eq!(
            work.withdraw_sync_task(joined.pass_id, joined.waiter_id),
            WithdrawOutcome::Continues
        );
        assert!(!stop.load(Ordering::Acquire));
        work.ended(300_020, start + EVERY, json!({}), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(600_020));
    }

    #[test]
    fn task_asked_while_running_waits_for_fresh_queued_pass() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(10, start, json!({}), EVERY);

        let first = work.ask_sync_task(Accounts::One(1));
        let Some(Job::Sync {
            pass_id: first_id, ..
        }) = work.take(20, start)
        else {
            panic!("expected first sync job");
        };
        assert_eq!(first_id, first.pass_id);

        // Asking while a pass is already running must queue a fresh pass, never
        // attach to the pass that started before this request.
        let second = work.ask_sync_task(Accounts::One(1));
        assert_ne!(second.pass_id, first.pass_id);

        work.ended(30, start, json!({ "pass": 1 }), EVERY);
        assert_eq!(first.rx.borrow().ended, Some(json!({ "pass": 1 })));
        assert!(second.rx.borrow().ended.is_none());

        let Some(Job::Sync {
            pass_id: second_id, ..
        }) = work.take(40, start)
        else {
            panic!("expected queued second sync job");
        };
        assert_eq!(second_id, second.pass_id);
        work.ended(50, start, json!({ "pass": 2 }), EVERY);
        assert_eq!(second.rx.borrow().ended, Some(json!({ "pass": 2 })));
    }

    #[test]
    fn direct_ask_while_running_does_not_keep_solo_task_pass_alive() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(10, start, json!({}), EVERY);

        let task = work.ask_sync_task(Accounts::One(2));
        let Some(Job::Sync { stop, .. }) = work.take(20, start) else {
            panic!("expected sync job");
        };
        // A direct ask while running queues a follow-up pass; it does not merge
        // into the running task-only pass.
        let asked = work.ask_sync(Accounts::One(2));
        assert!(asked.running && asked.queued);
        assert_eq!(
            work.withdraw_sync_task(task.pass_id, task.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(stop.load(Ordering::Acquire));
        work.ended(30, start, json!({ "stopped": true }), EVERY);
        // The queued direct pass still runs next.
        assert_eq!(sync_accounts(work.take(40, start)), Some(Accounts::One(2)));
        work.ended(50, start, json!({}), EVERY);
    }

    #[test]
    fn solo_all_accounts_stop_advances_due_and_queued_task_cancel_withdraws() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(10, start, json!({}), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(300_010));

        // Stopping a solo non-scheduled Accounts::All pass sets everyAccountDueAt
        // five minutes on from when it ended (Q5).
        let all_solo = work.ask_sync_task(Accounts::All);
        let Some(Job::Sync { accounts, stop, .. }) = work.take(20, start) else {
            panic!("expected all-accounts sync job");
        };
        assert_eq!(accounts, Accounts::All);
        assert_eq!(
            work.withdraw_sync_task(all_solo.pass_id, all_solo.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(stop.load(Ordering::Acquire));
        work.ended(40, start, json!({ "stopped": true }), EVERY);
        assert_eq!(work.status()["sync"]["everyAccountDueAt"], json!(300_040));

        // Cancelling a task while still queued withdraws it cleanly.
        let queued = work.ask_sync_task(Accounts::One(1));
        assert!(!work.status()["sync"]["queued"].is_null());
        assert_eq!(
            work.withdraw_sync_task(queued.pass_id, queued.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(work.status()["sync"]["queued"].is_null());
        assert!(work.take(50, start).is_none());
    }

    #[test]
    fn detach_sync_task_does_not_mark_pass_direct() {
        let work = Work::default();
        let start = Instant::now();
        work.begin(0, start, false);
        assert_eq!(sync_accounts(work.take(0, start)), Some(Accounts::All));
        work.ended(10, start, json!({}), EVERY);

        let first = work.ask_sync_task(Accounts::One(1));
        let second = work.ask_sync_task(Accounts::One(1));
        assert_eq!(first.pass_id, second.pass_id);
        let Some(Job::Sync { stop, .. }) = work.take(20, start) else {
            panic!("expected sync job");
        };
        // Detaching the first task (lead-time completion) leaves the pass running
        // without marking it `direct = true`, so cancelling the remaining task
        // still stops the pass.
        work.detach_sync_task(first.pass_id, first.waiter_id);
        assert!(!stop.load(Ordering::Acquire));
        assert_eq!(
            work.withdraw_sync_task(second.pass_id, second.waiter_id),
            WithdrawOutcome::Stopped
        );
        assert!(stop.load(Ordering::Acquire));
        work.ended(30, start, json!({ "stopped": true }), EVERY);
    }
}

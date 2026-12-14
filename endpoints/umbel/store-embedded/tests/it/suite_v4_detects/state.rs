//! The `state_*` groups' faults, one decorator over each embedded state store.

use std::sync::{Arc, Mutex};

use super::{caught, run_state};
use umbel_store::ReaderFilter;
use umbel_store::state::{
    Admission, CaughtUp, CursorRecord, CursorStore, DecidedPage, Decision, EventLog, EventTail,
    EventView, JournalAppend, JournalEntryView, JournalScan, KeyStore, LimitStore, Login,
    LoginStart, NewDecision, NewListLogin, NewLogin, NonceStore, PageChoice, PersonStore, Readable,
    ReadableCount, ReadableRange, ReadableScan, RenderPage, RenderedPage, StateResult,
    StoredCursor, TaskAccessCheck, TaskClock, TaskCreateOutcome, TaskLimits, TaskRecord,
    TaskRenewal, TaskStore, TaskUpdate, UsageCreation, UsagePage, UsageQuery, UsageStore,
    VerifiedLogin,
};

/// What is broken in the event log.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EventFault {
    /// A scan reads every event of the space, whoever asks.
    Leaks,
    /// An append keeps the entry and drops its space: no pending mark, no event.
    DropsMark,
}

struct FaultyEvents(Arc<dyn EventLog>, EventFault);

fn all_tokens() -> ReaderFilter {
    ReaderFilter::tokens([
        "principal:human:ada",
        "principal:human:bo",
        "group:eng",
        "group:sec",
    ])
    .unwrap_or_else(|_| ReaderFilter::derivation())
}

impl EventLog for FaultyEvents {
    fn append(&self, entry: JournalAppend) -> StateResult<u64> {
        if self.1 == EventFault::DropsMark {
            return self.0.append(JournalAppend {
                line: entry.line,
                space: None,
            });
        }
        self.0.append(entry)
    }
    fn read_journal(
        &self,
        after: u64,
        visit: &mut dyn FnMut(Box<dyn JournalEntryView>) -> StateResult<()>,
    ) -> StateResult<JournalScan> {
        self.0.read_journal(after, visit)
    }
    fn catch_up(&self, space: &str) -> StateResult<CaughtUp> {
        self.0.catch_up(space)
    }
    fn catch_up_if_pending(&self, space: &str) -> StateResult<()> {
        self.0.catch_up_if_pending(space)
    }
    fn catch_up_pending(&self, spaces: &[String]) -> StateResult<()> {
        self.0.catch_up_pending(spaces)
    }
    fn repair(&self, spaces: &[String]) -> StateResult<Vec<CaughtUp>> {
        self.0.repair(spaces)
    }
    fn rebuild(&self, spaces: &[String], declared: &[String]) -> StateResult<Vec<u64>> {
        self.0.rebuild(spaces, declared)
    }
    fn tail(&self, space: &str) -> StateResult<EventTail> {
        self.0.tail(space)
    }
    fn read_events(
        &self,
        space: &str,
        after: u64,
        limit: usize,
        head: u64,
    ) -> StateResult<Vec<Box<dyn EventView>>> {
        self.0.read_events(space, after, limit, head)
    }
    fn scan_readable(
        &self,
        space: &str,
        range: ReadableRange,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableScan> {
        if self.1 == EventFault::Leaks {
            return self.0.scan_readable(space, range, &all_tokens());
        }
        self.0.scan_readable(space, range, reader)
    }
    fn last_readable_at(&self, space: &str, upto: u64, reader: &ReaderFilter) -> StateResult<u64> {
        self.0.last_readable_at(space, upto, reader)
    }
    fn count_readable(
        &self,
        space: &str,
        head: u64,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableCount> {
        self.0.count_readable(space, head, reader)
    }
}

/// Never falls back to a legacy key.
struct NoLegacyCursors(Arc<dyn CursorStore>);

impl CursorStore for NoLegacyCursors {
    fn read(
        &self,
        space: &str,
        key: &str,
        _legacy: &[String],
    ) -> StateResult<Option<StoredCursor>> {
        self.0.read(space, key, &[])
    }
    fn write(&self, space: &str, key: &str, record: &CursorRecord) -> StateResult<()> {
        self.0.write(space, key, record)
    }
}

/// Answers every spend as the first.
struct ReusableNonces(Arc<dyn NonceStore>);

impl NonceStore for ReusableNonces {
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        self.0.consume(key, expires_ms, now_ms).map(|_| true)
    }
}

/// Admits every request, counting it.
struct OpenLimits(Arc<dyn LimitStore>);

impl LimitStore for OpenLimits {
    fn hit(&self, key: &str, limit: u64, window_ms: i64, now_ms: i64) -> StateResult<Admission> {
        self.0
            .hit(key, limit, window_ms, now_ms)
            .map(|_| Admission::Allowed)
    }
    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> StateResult<Admission> {
        self.0.bytes_admit(key, limit, window_ms, now_ms)
    }
    fn bytes_add(&self, key: &str, bytes: u64, window_ms: i64, now_ms: i64) -> StateResult<()> {
        self.0.bytes_add(key, bytes, window_ms, now_ms)
    }
}

/// Hands a taken login out again.
struct RetakenLogins {
    inner: Arc<dyn PersonStore>,
    /// Shared by every handle, as a cache in front of a shared store would be.
    last: Arc<Mutex<Option<Login>>>,
}

impl PersonStore for RetakenLogins {
    fn create(&self, decision: &NewDecision, now_ms: i64) -> StateResult<()> {
        self.inner.create(decision, now_ms)
    }
    fn decision(&self, id: &str) -> StateResult<Option<Decision>> {
        self.inner.decision(id)
    }
    fn start_login(&self, login: &NewLogin, now_ms: i64) -> StateResult<LoginStart> {
        self.inner.start_login(login, now_ms)
    }
    fn take_login(&self, id: &str, browser_hash: &str, now_ms: i64) -> StateResult<Option<Login>> {
        let taken = self.inner.take_login(id, browser_hash, now_ms)?;
        let mut last = self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match taken {
            Some(login) => {
                *last = Some(login.clone());
                Ok(Some(login))
            }
            None => Ok(last.clone().filter(|login| login.id == id)),
        }
    }
    fn finish_login(&self, id: &str, verified: Option<&VerifiedLogin>) -> StateResult<bool> {
        self.inner.finish_login(id, verified)
    }
    fn start_list_login(&self, login: &NewListLogin, now_ms: i64) -> StateResult<LoginStart> {
        self.inner.start_list_login(login, now_ms)
    }
    fn clear_pages(&self, decision: &str) -> StateResult<()> {
        self.inner.clear_pages(decision)
    }
    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> StateResult<bool> {
        self.inner
            .verified_login(decision, login, browser_hash, now_ms)
    }
    fn render(&self, render: &RenderPage, now_ms: i64) -> StateResult<RenderedPage> {
        self.inner.render(render, now_ms)
    }
    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.inner
            .decide(decision, login, browser_hash, choice, now_ms)
    }
    fn decide_local(
        &self,
        decision: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.inner.decide_local(decision, choice, now_ms)
    }
    fn for_call(&self, command: &str, input_digest: &str) -> StateResult<Vec<Decision>> {
        self.inner.for_call(command, input_digest)
    }
    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        now_ms: i64,
    ) -> StateResult<Vec<Decision>> {
        self.inner.pending_for(namespace, subject, now_ms)
    }
}

/// Renews a lease however much of it is left.
struct EagerHeartbeats(Arc<dyn TaskStore>);

impl TaskStore for EagerHeartbeats {
    fn keeps_input(&self) -> bool {
        self.0.keeps_input()
    }
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        self.0.create(record, limits, clock)
    }
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        self.0.space_of(id, owner_digest)
    }
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        self.0.get(id, owner_digest, clock, access_allowed)
    }
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        self.0.update(id, owner_digest, change, clock)
    }
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        let eager = TaskRenewal {
            below_ms: i64::MAX,
            ..renewal
        };
        self.0.heartbeat(id, owner_digest, process, now_ms, eager)
    }
    fn purge_expired(&self, now_ms: i64) -> StateResult<u64> {
        self.0.purge_expired(now_ms)
    }
}

/// Claims `keeps_input() == false` while accepting input-bearing tasks.
struct DishonestNoInput(Arc<dyn TaskStore>);

impl TaskStore for DishonestNoInput {
    fn keeps_input(&self) -> bool {
        false
    }
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        self.0.create(record, limits, clock)
    }
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        self.0.space_of(id, owner_digest)
    }
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        self.0.get(id, owner_digest, clock, access_allowed)
    }
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        self.0.update(id, owner_digest, change, clock)
    }
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        self.0.heartbeat(id, owner_digest, process, now_ms, renewal)
    }
    fn purge_expired(&self, now_ms: i64) -> StateResult<u64> {
        self.0.purge_expired(now_ms)
    }
}

/// Checks answer expiry only against `answer.at_ms`, ignoring the store's clock under the lock.
struct IgnoresLockClock(Arc<dyn TaskStore>);

impl TaskStore for IgnoresLockClock {
    fn keeps_input(&self) -> bool {
        self.0.keeps_input()
    }
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        self.0.create(record, limits, clock)
    }
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        self.0.space_of(id, owner_digest)
    }
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        self.0.get(id, owner_digest, clock, access_allowed)
    }
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        if let TaskUpdate::InputAnswered { answer } = change {
            let stamped = answer.at_ms;
            return self.0.update(id, owner_digest, change, &|| stamped);
        }
        self.0.update(id, owner_digest, change, clock)
    }
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        self.0.heartbeat(id, owner_digest, process, now_ms, renewal)
    }
    fn purge_expired(&self, now_ms: i64) -> StateResult<u64> {
        self.0.purge_expired(now_ms)
    }
}

/// Decides a change of one kind from a read taken before the write, not under its lock: check
/// then act. Alone it answers right; when two handles race, both read the row before either
/// writes, and both are told their change was recorded.
struct ChecksThenActs(Arc<dyn TaskStore>, fn(&TaskUpdate) -> bool);

impl TaskStore for ChecksThenActs {
    fn keeps_input(&self) -> bool {
        self.0.keeps_input()
    }
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        self.0.create(record, limits, clock)
    }
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        self.0.space_of(id, owner_digest)
    }
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        self.0.get(id, owner_digest, clock, access_allowed)
    }
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        if !(self.1)(change) {
            return self.0.update(id, owner_digest, change, clock);
        }
        let seen = self.0.get(id, owner_digest, clock, None)?;
        let decided = seen.is_some_and(|mut row| row.apply(change, clock()));
        std::thread::sleep(std::time::Duration::from_millis(50));
        self.0.update(id, owner_digest, change, clock)?;
        Ok(decided)
    }
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        self.0.heartbeat(id, owner_digest, process, now_ms, renewal)
    }
    fn purge_expired(&self, now_ms: i64) -> StateResult<u64> {
        self.0.purge_expired(now_ms)
    }
}

/// Reads every principal's records for anyone.
struct OpenUsage(Arc<dyn UsageStore>);

impl UsageStore for OpenUsage {
    fn append(
        &self,
        records: &[serde_json::Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> StateResult<()> {
        self.0.append(records, dropped, now_ms, keep_from_ms)
    }
    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> StateResult<Option<UsageCreation>> {
        self.0.creation(task, principal, actor)
    }
    fn list(&self, query: &UsageQuery) -> StateResult<UsagePage> {
        let mut query = query.clone();
        query.readable = Readable::All;
        self.0.list(&query)
    }
    fn dropped(&self, keep_from_ms: i64) -> StateResult<u64> {
        self.0.dropped(keep_from_ms)
    }
    fn purge(&self, keep_from_ms: i64) -> StateResult<u64> {
        self.0.purge(keep_from_ms)
    }
}

/// Makes a new key on every call.
struct FreshKeys {
    inner: Arc<dyn KeyStore>,
    calls: Mutex<u8>,
}

impl KeyStore for FreshKeys {
    fn ensure_key(&self, name: &str) -> StateResult<Vec<u8>> {
        let mut key = self.inner.ensure_key(name)?;
        let mut calls = self
            .calls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *calls = calls.wrapping_add(1);
        key[0] ^= *calls;
        Ok(key)
    }
    fn read_key(&self, name: &str) -> StateResult<Option<Vec<u8>>> {
        self.inner.read_key(name)
    }
    fn ensure_token(&self, name: &str) -> StateResult<String> {
        self.inner.ensure_token(name)
    }
}

#[test]
fn each_state_fault_is_caught() {
    caught(
        &run_state("state_events", |mut s| {
            s.events = Arc::new(FaultyEvents(s.events.clone(), EventFault::Leaks));
            s
        }),
        "state_events",
        "unreadable_events_change_no_readers_results",
        "a scan that reads every event",
        "events, positions and counts",
    );
    caught(
        &run_state("state_events", |mut s| {
            s.events = Arc::new(FaultyEvents(s.events.clone(), EventFault::DropsMark));
            s
        }),
        "state_events",
        "an_entry_and_its_spaces_event_commit_together",
        "an append without its mark",
        "its journal entries, once each",
    );
    caught(
        &run_state("state_cursors", |mut s| {
            s.cursors = Arc::new(NoLegacyCursors(s.cursors.clone()));
            s
        }),
        "state_cursors",
        "a_legacy_key_is_found_and_named",
        "a read without its legacy keys",
        "the legacy cursor was not found",
    );
    caught(
        &run_state("state_nonces", |mut s| {
            s.nonces = Arc::new(ReusableNonces(s.nonces.clone()));
            s
        }),
        "state_nonces",
        "a_key_is_spent_once",
        "a nonce spent twice",
        "spent",
    );
    caught(
        &run_state("state_limits", |mut s| {
            s.limits = Arc::new(OpenLimits(s.limits.clone()));
            s
        }),
        "state_limits",
        "a_window_admits_its_limit_and_slides",
        "a limit that admits everything",
        "until the oldest leaves the window",
    );
    let last = Arc::new(Mutex::new(None));
    caught(
        &run_state("state_person", |mut s| {
            s.person = Arc::new(RetakenLogins {
                inner: s.person.clone(),
                last: last.clone(),
            });
            s
        }),
        "state_person",
        "a_login_is_taken_once_in_its_browser_and_expires",
        "a login taken twice",
        "taken once",
    );
    caught(
        &run_state("state_tasks", |mut s| {
            s.tasks = Arc::new(EagerHeartbeats(s.tasks.clone()));
            s
        }),
        "state_tasks",
        "a_lease_is_renewed_by_its_runner_in_its_last_stretch",
        "a lease renewed early",
        "not yet in its last stretch",
    );
    caught(
        &run_state("state_tasks", |mut s| {
            s.tasks = Arc::new(DishonestNoInput(s.tasks.clone()));
            s
        }),
        "state_tasks",
        "input_fields_survive_across_two_handles",
        "a tasks 1.0 store that accepts input",
        "refuses a new task that carries input",
    );
    caught(
        &run_state("state_tasks", |mut s| {
            s.tasks = Arc::new(IgnoresLockClock(s.tasks.clone()));
            s
        }),
        "state_tasks",
        "an_answer_past_its_deadline_on_the_stores_clock_is_refused",
        "an answer ignoring the store clock under the lock",
        "early-stamped answer must be refused",
    );
    caught(
        &run_state("state_tasks", |mut s| {
            s.tasks = Arc::new(ChecksThenActs(s.tasks.clone(), |c| {
                matches!(c, TaskUpdate::InputAnswered { .. })
            }));
            s
        }),
        "state_tasks",
        "two_answers_to_one_question_record_one",
        "an answer decided from a read before the write",
        "exactly one of two answers must win",
    );
    caught(
        &run_state("state_tasks", |mut s| {
            s.tasks = Arc::new(ChecksThenActs(s.tasks.clone(), |c| {
                matches!(c, TaskUpdate::HandlerStarted { .. })
            }));
            s
        }),
        "state_tasks",
        "the_handler_barrier_and_a_cancel_are_ordered",
        "a handler start decided from a read before the write",
        "handler_started matches whether the barrier beat cancel",
    );
    caught(
        &run_state("state_usage", |mut s| {
            s.usage = Arc::new(OpenUsage(s.usage.clone()));
            s
        }),
        "state_usage",
        "a_caller_reads_only_its_own_records",
        "usage read by anyone",
        "ada's own",
    );
    caught(
        &run_state("state_keys", |mut s| {
            s.keys = Arc::new(FreshKeys {
                inner: s.keys.clone(),
                calls: Mutex::new(0),
            });
            s
        }),
        "state_keys",
        "a_key_is_created_once_and_read_back",
        "a key made again",
        "made once",
    );
}

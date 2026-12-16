//! The shared task store (phase 5 specification, sections 10.2 and 12.2; D126, D127):
//! `state/shared/tasks.sqlite3`, AFD's [`TaskStore`] for every process behind one URL, so a task
//! one process starts is polled and cancelled through any of them, by its owner only.
//!
//! **What a row holds** (`task-record.v2`, checked against the schema before it is written): the
//! id, the owner as section 12.2 names it (`effectivePrincipal`, `actor`, the issuer alias and the
//! client id) beside a keyed digest of AFD's principal binding that every lookup compares, the
//! command, the call's space, the status, a phase name (or AFD's message naming the gate and the
//! command while it asks), the times, the lease, and the result or error. Never a token,
//! credentials or content: a task command is never a read (manifest version 5), a result labelled
//! `dev.umbel/trust: "content"` is replaced by a failure before it is written, a result whose code
//! is a notice's is replaced by the host's own notice, and AFD caps every result at
//! [`MAX_RESULT_BYTES`]. The results are not encrypted at rest: they are counts and ids the owner
//! may read, sealed already where they name positions, in a 0600 file of a 0700 directory that
//! only the operator reads, and section 12.2 asks for none.
//!
//! **Asking a person in a task** (AFD's `tasks` profile 1.1; D231). A backend that says it keeps
//! what AFD's [`TaskStore::keeps_input`] contract asks for (`umbel_store`'s trait method of the
//! same name, which the embedded store answers `true` and this adapter forwards) lets every
//! process behind the URL serve a gated task command (`confirmPrompt`, an approval,
//! `confirmationMode: "host-verified"`) as a task that asks through `input_required` and
//! `tasks/update`: whether the handler started, the question (its input request and its
//! server-private state, never sent on the wire), the first answer, whether the result is an
//! approval refusal and, for a gated task only, a copy of its validated input, which AFD's checks
//! on who may poll, answer or read a stored refusal read. Every other task keeps no input, as
//! before. The input is never changed and goes with the row (its TTL, a purge or an eviction,
//! with `secure_delete`), as AFD's own record keeps it. Each change is applied by the embedded
//! store in one transaction that holds the write lock before it reads the row
//! ([`TaskStore::apply_update`]), so two answers record one, an answer is late by the store's
//! clock under the lock, and the handler never starts after a recorded cancel, on whichever
//! process. A failure before the handler started says the command did not run.
//!
//! **Owner checked.** `get`, `update` and `heartbeat` find a row only by its id **and** the
//! HMAC-SHA256 of the caller's principal binding under `state/keys/limits.key`
//! (domain-separated), so another actor, issuer, subject or client finds nothing, exactly as for
//! an unknown id. That lookup is the guarantee: the record a `get` returns carries the caller's
//! own owner, so AFD's second owner check, which compares the two, cannot fail here.
//!
//! **Space and readers checked.** On `tasks/get`, `tasks/update` and `tasks/cancel`, `get_for`
//! re-checks the task's recorded space and creator reader filter against the caller as that
//! request reaches the host, in the read that finds the row (#3011, epic #2497). At creation,
//! `create_for` records the creator's reader filter for the space once, as per-row keyed digests
//! bound to the task id (`keyed_name`), and never changes them. To a caller who may no longer
//! read the space or who lost any recorded reader token (for example, a claim group dropped on
//! token refresh), the task is unknown, working or finished, exactly as an unknown id, so it can
//! neither read nor cancel it. A call to a space its caller cannot read gets no task at all:
//! `create_for` refuses it with the access check's own answer, which AFD gives inline, and a call
//! that names several `spaces` is refused too, since a task records one.
//!
//! **Durable first.** `create` commits (`synchronous = FULL`) before it returns, so the record is
//! on disk, and visible to every process, before AFD answers with `CreateTaskResult`.
//!
//! **Bounded.** At most [`MAX_TASKS_PER_OWNER`] tasks per owner and [`MAX_TASKS`] in all,
//! finished tasks counted until they are purged; over a limit, a finished task makes room as in
//! AFD's own store (the owner's oldest for the owner's limit; the oldest of the largest holder for
//! the total), and only working tasks in the way refuse the new one. A working task whose lease
//! ran out is finished as `TASK_LOST` first, as `get` would, so a dead process holds no slot.
//! The total is shared by every owner: a full store, and a finished task dropped early to make
//! room, reflect everyone's activity together, never whose.
//!
//! **Expiry and the token.** A row is gone at its `ttlMs` and not before: AFD's TTL, an hour
//! after the task finished. The token that started a task bounds its run (AFD stops it with
//! `TASK_TOKEN_EXPIRED` at the token's `exp`), not its result: its owner reads the finished task,
//! that notice included, with any later token that binds to the same principal, as the owner
//! check below finds it, until its TTL ends (`spec/tasks.md`, #2506, which superseded step 8's
//! grace). Every write purges what has gone, with `secure_delete` on, and then truncates the
//! write-ahead log, so a purged result or input is left in neither file. The old
//! `content_until_ms` column (unused since D228) is omitted.
//!
//! **Leases.** An unfinished task (`working` or `input_required`) is leased to the process that
//! runs it for [`LEASE_MS`]. Only AFD's
//! runner renews it, through [`TaskStore::heartbeat`] at every check; a `tasks/*` read never
//! does. When any process, the running one included, reads a working task whose lease has run
//! out, its runner died or hung: the task completes, once and atomically, with `TASK_LOST`, and
//! a runner that wakes up later finds it ended and stops (AFD's `Stop::Lost`). The host refuses a
//! `store.lock_timeout_ms` above [`MAX_LOCK_WAIT_MS`] in a hosted mode, so a renewal that waits
//! for another process's write still lands in time.
//!
//! The store's times are the host's clock (AFD's task clock), so the tests drive TTLs, token
//! expiry and leases on one injected clock. The file is WAL, mode 0600 in a 0700
//! `state/shared/`, schema `user_version` 4 (`tasks4`); it is opened on first use. A lock wait
//! past `store.lock_timeout_ms`, like any other failure, is AFD's [`TaskStoreError::Unavailable`]
//! (which has no timeout of its own): a create fails closed with AFD's `INTERNAL_ERROR` ("nothing
//! ran", retryable), and a read with JSON-RPC's internal error.

use std::path::Path;
use std::sync::Arc;

use afd::server::{
    TaskAnsweredInput, TaskCall, TaskChange, TaskOwner, TaskPendingInput, TaskRecord, TaskState,
    TaskStore, TaskStoreError,
};
use afd::{Clock, CommandContext};
use serde_json::{Map, Value, json};
use umbel_store::state::{
    StateError, TaskAnswer, TaskCreateOutcome, TaskInput, TaskLease, TaskLimits, TaskQuestion,
    TaskRecord as StoredTask, TaskRenewal, TaskStatus, TaskStore as Backend, TaskUpdate,
};
use umbel_store_embedded::state::SqliteTasks as EmbeddedTasks;

use crate::principal::Principal;
use crate::provenance::effective_principal;
use crate::workspace::WorkspaceError;

/// The store's name in errors and logs.
pub(crate) const STORE: &str = "tasks";
/// How long a working task's lease lasts without renewal (section 12.2: "a dead process (lease
/// not renewed for 10 seconds) means `TASK_LOST`").
pub(crate) const LEASE_MS: i64 = 10_000;
/// A runner's heartbeat renews its lease when less than this is left of it: about once a second
/// (AFD's check interval), so a renewal held up by a lock wait of up to [`MAX_LOCK_WAIT_MS`]
/// still lands with three seconds of the lease to spare.
const RENEW_BELOW_MS: i64 = LEASE_MS - 1_000;
/// The longest `store.lock_timeout_ms` a hosted workspace may set: half the lease, so a renewal
/// that waits that long for another process's write still lands before the lease runs out (the
/// host refuses a longer one at seal).
pub(crate) const MAX_LOCK_WAIT_MS: u64 = 5_000;
/// The most tasks one owner holds at once, working or finished (AFD's default).
pub(crate) const MAX_TASKS_PER_OWNER: i64 = afd::server::tasks::DEFAULT_MAX_TASKS_PER_OWNER as i64;
/// The most tasks the store holds at once, every owner together (AFD's default).
pub(crate) const MAX_TASKS: i64 = afd::server::tasks::DEFAULT_MAX_TASKS as i64;
/// The largest result a task keeps, in bytes of its JSON (AFD's default, 1 MiB): AFD replaces a
/// larger one, and the store refuses one that is larger still.
pub(crate) const MAX_RESULT_BYTES: usize = afd::server::tasks::DEFAULT_MAX_TASK_RESULT_BYTES;
/// A task whose process died (section 10.5).
pub(crate) const TASK_LOST: &str = "TASK_LOST";

/// What a call's owner is, as `task-record.v2` names it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct OwnerFields {
    effective_principal: String,
    actor: Value,
    issuer: Option<String>,
    client_id: Option<String>,
}

impl OwnerFields {
    /// The owner of `call`, from the principal the context hook set and the verified credentials:
    /// `None` when the call carries no principal, no effective principal, or credentials whose
    /// issuer alias the principal does not name (the record could not say who owns it).
    fn of(call: &TaskCall<'_>) -> Option<Self> {
        let principal = Principal::from_context(call.context)?;
        let effective = effective_principal(&principal.actor)?;
        let client_id = call
            .context
            .credentials
            .as_deref()
            .map(|credentials| credentials.client_id.clone());
        if client_id.is_some() != principal.issuer.is_some() {
            return None;
        }
        let mut actor = serde_json::to_value(&principal.actor).ok()?;
        // The record names who owns the task, not how the client labels itself.
        if let Some(actor) = actor.as_object_mut() {
            actor.remove("label");
        }
        Some(Self {
            effective_principal: effective,
            actor,
            issuer: principal.issuer,
            client_id,
        })
    }

    fn to_json(&self) -> Value {
        json!({
            "effectivePrincipal": self.effective_principal,
            "actor": self.actor,
            "issuer": self.issuer,
            "clientId": self.client_id,
        })
    }
}

fn unavailable(error: &dyn std::fmt::Display) -> TaskStoreError {
    TaskStoreError::Unavailable(format!("{STORE}: {error}"))
}

/// A task store's failure as AFD's: every one is `Unavailable`, which fails the call closed.
fn state_error(error: StateError) -> TaskStoreError {
    match error {
        StateError::Timeout { .. } => TaskStoreError::Unavailable(format!(
            "{STORE}: the store was held past store.lock_timeout_ms"
        )),
        StateError::Unavailable { message, .. }
        | StateError::Corrupt { message, .. }
        | StateError::Failed { message, .. }
        | StateError::Invalid(message)
        | StateError::Conflict(message) => unavailable(&message),
        other => unavailable(&other),
    }
}

/// A new process id: `p-` and 26 base32 characters (128 random bits).
fn process_id() -> Option<String> {
    crate::person::service::random_id().map(|id| format!("p-{id}"))
}

/// The task store (section 10.2), one per process: its process id is the lease holder's. The
/// rows are a backend's: in a single deployment the embedded [`EmbeddedTasks`], the one
/// implementation of `tasks.sqlite3` (phase 6 specification, section 3.1; #3284), and in a
/// shared one PostgreSQL's `@state` ([`SqliteTasks::from_store`]). What a row may hold, who
/// owns it and which space it is in are decided here; whether the server asks a person in a
/// task is the backend's [`Backend::keeps_input`], which this adapter forwards.
#[derive(Clone)]
pub(crate) struct SqliteTasks(Arc<Inner>);

struct Inner {
    /// The backend: the embedded store, PostgreSQL's `@state` in a shared deployment
    /// ([`SqliteTasks::from_store`]), or in tests one that keeps no input. Its
    /// [`Backend::keeps_input`] decides the `tasks` profile the server advertises.
    store: Arc<dyn Backend>,
    /// The embedded store itself, when it is the backend, for tests that read rows directly.
    #[cfg(test)]
    embedded: Option<Arc<EmbeddedTasks>>,
    /// `tasks.sqlite3`, which tests open on a connection of their own.
    #[cfg(test)]
    path: std::path::PathBuf,
    /// `state/keys/limits.key`: the owner digest's key, shared by every process.
    key: Vec<u8>,
    /// This process's lease name.
    process: String,
    clock: Arc<dyn Clock>,
    default_space: String,
    /// The configuration whose spaces' readers each `tasks/*` caller is re-checked against
    /// (`get_for`); `None` checks no space.
    readers: Option<Arc<crate::Config>>,
    /// Each command's placement (5.4): whether it takes its space from its input. `None` takes
    /// every command's from its input.
    placement: Option<Arc<crate::auth::scopes::ScopePolicy>>,
}

impl std::fmt::Debug for SqliteTasks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteTasks").finish_non_exhaustive()
    }
}

fn state_of(status: TaskStatus) -> TaskState {
    match status {
        TaskStatus::Working => TaskState::Working,
        TaskStatus::InputRequired => TaskState::InputRequired,
        TaskStatus::Completed => TaskState::Completed,
        TaskStatus::Failed => TaskState::Failed,
        TaskStatus::Cancelled => TaskState::Cancelled,
    }
}

fn object_of(value: Option<Value>) -> Option<Map<String, Value>> {
    match value {
        Some(Value::Object(object)) => Some(object),
        _ => None,
    }
}

/// AFD's record of the row, owned by `owner` (whose digest the row matched).
fn afd_record(row: StoredTask, owner: &TaskOwner) -> Result<TaskRecord, TaskStoreError> {
    let mut record = TaskRecord::new(
        row.id,
        owner.clone(),
        row.command,
        row.created_ms,
        row.ttl_ms.max(1),
        row.poll_interval_ms.max(1),
    );
    record.status = state_of(row.status);
    record.status_message = row.status_message;
    record.last_updated_at = row.updated_ms;
    record.cancel_requested = row.cancel_requested;
    record.result = object_of(row.result);
    record.error = object_of(row.error);
    let input = row.input;
    record.handler_started = input.handler_started;
    record.input_snapshot = input.snapshot;
    record.approval_refusal = input.approval_refusal;
    record.pending_input = input.question.map(pending_of).transpose()?;
    record.answered_input = input.answer.map(answered_of).transpose()?;
    Ok(record)
}

/// AFD's question from the store's: its body holds the input request and the private state.
fn pending_of(question: TaskQuestion) -> Result<TaskPendingInput, TaskStoreError> {
    let body = question.body;
    serde_json::from_value(json!({
        "key": question.key,
        "request": body.get("request").cloned().unwrap_or(Value::Null),
        "privateState": body.get("privateState").cloned().unwrap_or(Value::Null),
        "expiresAt": question.expires_ms,
        "answered": question.answered,
    }))
    .map_err(|_| unavailable(&"a task's question is not one this host reads"))
}

/// AFD's answer from the store's.
fn answered_of(answer: TaskAnswer) -> Result<TaskAnsweredInput, TaskStoreError> {
    serde_json::from_value(json!({
        "key": answer.key,
        "response": answer.response,
        "at": answer.at_ms,
    }))
    .map_err(|_| unavailable(&"a task's answer is not one this host reads"))
}

impl SqliteTasks {
    /// The store at `path`, owners digested under `key`, on `clock`, with `default_space` for a
    /// call that names none, re-checking each `tasks/*` caller against the spaces of `readers`.
    /// Nothing is opened until the first use.
    ///
    /// # Errors
    /// `INTERNAL_ERROR`-worthy only when the OS random source that names this process fails.
    pub(crate) fn new(
        path: &Path,
        lock_timeout_ms: u64,
        key: Vec<u8>,
        clock: Arc<dyn Clock>,
        default_space: String,
        readers: Option<Arc<crate::Config>>,
        placement: Option<Arc<crate::auth::scopes::ScopePolicy>>,
    ) -> Result<Self, WorkspaceError> {
        let process = process_id().ok_or_else(|| {
            WorkspaceError::unwritable(path, "the OS random source is unavailable")
        })?;
        let embedded = Arc::new(EmbeddedTasks::new(path, lock_timeout_ms));
        Ok(Self(Arc::new(Inner {
            store: Arc::clone(&embedded) as Arc<dyn Backend>,
            #[cfg(test)]
            embedded: Some(embedded),
            #[cfg(test)]
            path: path.to_path_buf(),
            key,
            process,
            clock,
            default_space,
            readers,
            placement,
        })))
    }

    /// Wrap an arbitrary [`umbel_store::state::TaskStore`] (e.g. PostgreSQL `@state` in `shared`
    /// deployments) behind the same host owner/space/reader enforcement. The server built on it
    /// asks a person in a task only when `store` says it keeps input ([`Backend::keeps_input`]):
    /// a custom `tasks` 1.0 backend returning `false` leaves it at 1.0 and gated task commands
    /// refused.
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    pub(crate) fn from_store(
        store: Arc<dyn umbel_store::state::TaskStore>,
        key: Vec<u8>,
        clock: Arc<dyn Clock>,
        default_space: String,
        readers: Option<Arc<crate::Config>>,
        placement: Option<Arc<crate::auth::scopes::ScopePolicy>>,
    ) -> Result<Self, WorkspaceError> {
        let process = process_id().ok_or_else(|| {
            WorkspaceError::unwritable(
                Path::new("state/tasks"),
                "the OS random source is unavailable",
            )
        })?;
        Ok(Self(Arc::new(Inner {
            store,
            #[cfg(test)]
            embedded: None,
            #[cfg(test)]
            path: std::path::PathBuf::new(),
            key,
            process,
            clock,
            default_space,
            readers,
            placement,
        })))
    }

    /// This process's lease name.
    #[cfg(test)]
    pub(crate) fn process(&self) -> &str {
        &self.0.process
    }

    /// Run `work` on the store, off the async runtime.
    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Inner) -> Result<T, TaskStoreError> + Send + 'static,
    ) -> Result<T, TaskStoreError> {
        let inner = Arc::clone(&self.0);
        crate::store::store_blocking(move || work(&inner))
            .await
            .map_err(|error| unavailable(&error))?
    }
}

impl Inner {
    /// The owner digest of `owner`: who may read, update and cancel a task.
    fn owner_key(&self, owner: &TaskOwner) -> String {
        super::keyed_name("task", &self.key, &["task-owner", owner.as_str()])
    }

    /// A per-row keyed digest of one reader-filter token, bound to `task_id` so two rows'
    /// digests cannot be matched to find a shared group and the column names no principal or
    /// group.
    fn reader_digest(&self, task_id: &str, token: &str) -> String {
        super::keyed_name("reader", &self.key, &["task-reader", task_id, token])
    }

    /// The store's clock: the host's.
    fn now(&self) -> i64 {
        self.clock.now()
    }
}

#[async_trait::async_trait]
impl TaskStore for SqliteTasks {
    /// A record without its call cannot say who owns it in `task-record.v2`'s terms: refused.
    async fn create(&self, _record: TaskRecord) -> Result<(), TaskStoreError> {
        Err(unavailable(&"a task is recorded only with its call"))
    }

    async fn create_for(
        &self,
        record: TaskRecord,
        call: TaskCall<'_>,
    ) -> Result<(), TaskStoreError> {
        let owner = OwnerFields::of(&call)
            .ok_or_else(|| unavailable(&"the call carries no owner a task record can name"))?;
        // AFD validated the input before it asked (`spec/tasks.md`), so the space is the one the
        // command runs in, its schema's default filled in: its input's when the command takes its
        // space from its input (5.4's placement), else the default, whatever the input carries.
        let from_input = self
            .0
            .placement
            .as_ref()
            .is_none_or(|policy| policy.takes_space(&call.command.name));
        let space = if from_input {
            space_of(call.input, &self.0.default_space)
        } else {
            self.0.default_space.clone()
        };
        let readers = if let Some(config) = self.0.readers.as_ref() {
            // A task records one space, and its readers are checked against that one alone.
            if call
                .input
                .get("spaces")
                .is_some_and(|spaces| !spaces.is_null())
            {
                return Err(TaskStoreError::Refused(Box::new(spaces_not_a_task())));
            }
            // Refused before the task exists, with the access check's own answer, as the inline
            // call is (section 5.4): nothing is recorded and nothing runs. The space checked is
            // the one the input names, as the resolver reads it, so a malformed id is refused as
            // an undeclared space rather than taken for the default.
            let named = match call.input.get("space") {
                _ if !from_input => self.0.default_space.as_str(),
                None | Some(Value::Null) => self.0.default_space.as_str(),
                Some(Value::String(named)) => named.as_str(),
                Some(_) => "",
            };
            let reader = crate::access::Caller::of(config, call.context);
            match filter_for(config, named, &reader) {
                Ok(Some(filter)) => {
                    let Some(tokens) = filter.token_list() else {
                        return Err(unavailable(
                            &"a task's reader filter must carry explicit tokens",
                        ));
                    };
                    if tokens.is_empty() {
                        return Err(unavailable(
                            &"a task's reader filter must carry at least one token",
                        ));
                    }
                    tokens
                        .iter()
                        .map(|token| self.0.reader_digest(&record.id, token))
                        .collect()
                }
                Ok(None) => Vec::new(),
                Err(error) => return Err(TaskStoreError::Refused(Box::new(error))),
            }
        } else {
            Vec::new()
        };
        let recorded_space = space.clone();
        let mutation = call.command.is_mutation();
        let expires_ms = record.expires_at();
        let owner_key = self.0.owner_key(&record.owner);
        // The record as `task-record.v2` gives it, checked before anything is written: a call
        // whose owner, command or space the schema refuses gets no task. AFD sets the input
        // snapshot for a gated task command alone (D231), and only when it asks.
        let v2 = json!({
            "version": crate::versions::TASK_VERSION,
            "id": record.id,
            "owner": owner.to_json(),
            "command": record.command,
            "space": space,
            "status": "working",
            "statusMessage": null,
            "createdAt": crate::person::iso(record.created_at),
            "lastUpdatedAt": crate::person::iso(record.created_at),
            "ttlMs": record.ttl_ms,
            "pollIntervalMs": record.poll_interval_ms,
            "cancelRequested": false,
            "lease": {
                "process": self.0.process,
                "until": crate::person::iso(record.created_at.saturating_add(LEASE_MS)),
            },
            "result": null,
            "error": null,
            "handlerStarted": record.handler_started,
            "inputSnapshot": record.input_snapshot,
            "question": null,
            "answer": null,
            "approvalRefusal": false,
        });
        if !record_schema().is_some_and(|schema| schema.is_valid(&v2)) {
            return Err(unavailable(
                &"the task's record is not a valid task-record.v2",
            ));
        }
        let stored = StoredTask {
            id: record.id.clone(),
            owner_digest: owner_key,
            owner: owner.to_json(),
            command: record.command.clone(),
            space,
            readers,
            mutation,
            status: TaskStatus::Working,
            status_message: None,
            created_ms: record.created_at,
            updated_ms: record.created_at,
            ttl_ms: record.ttl_ms,
            expires_ms,
            poll_interval_ms: record.poll_interval_ms,
            cancel_requested: false,
            lease: Some(TaskLease {
                process: self.0.process.clone(),
                until_ms: record.created_at.saturating_add(LEASE_MS),
            }),
            result: None,
            error: None,
            input: TaskInput {
                handler_started: record.handler_started,
                snapshot: record.input_snapshot.clone(),
                ..TaskInput::default()
            },
        };
        let limits = TaskLimits {
            max_per_owner: MAX_TASKS_PER_OWNER as u64,
            max_total: MAX_TASKS as u64,
        };
        let outcome = self
            .blocking(move |inner| {
                let clock = || inner.now();
                inner
                    .store
                    .create(&stored, limits, &clock)
                    .map_err(state_error)
            })
            .await?;
        match outcome {
            TaskCreateOutcome::Created => {}
            TaskCreateOutcome::OwnerLimitReached => {
                return Err(TaskStoreError::OwnerLimit {
                    limit: MAX_TASKS_PER_OWNER as usize,
                });
            }
            TaskCreateOutcome::TotalLimitReached => {
                return Err(TaskStoreError::TotalLimit {
                    limit: MAX_TASKS as usize,
                });
            }
        }
        // The creation's usage record names the space the store admitted, not one guessed from
        // the request as sent (section 12.1).
        crate::usage::note_task_space(call.context, &call.command.name, &recorded_space);
        Ok(())
    }

    async fn get(&self, id: &str, owner: &TaskOwner) -> Result<Option<TaskRecord>, TaskStoreError> {
        let owner_key = self.0.owner_key(owner);
        let id = id.to_owned();
        let owner = owner.clone();
        self.blocking(move |inner| {
            let clock = || inner.now();
            inner
                .store
                .get(&id, &owner_key, &clock, None)
                .map_err(state_error)?
                .map(|row| afd_record(row, &owner))
                .transpose()
        })
        .await
    }

    /// `get`, for the caller of a `tasks/*` request, checked against the task's recorded space
    /// and creator reader filter (section 5.4's `reader_filter`, for the caller as this request
    /// reaches the host) in the same read: a task is nothing, exactly as an unknown id, to a
    /// caller who may no longer read its space or lost any recorded reader token, whatever state
    /// it is in.
    async fn get_for(
        &self,
        id: &str,
        owner: &TaskOwner,
        caller: &CommandContext,
    ) -> Result<Option<TaskRecord>, TaskStoreError> {
        let Some(config) = self.0.readers.as_ref().map(Arc::clone) else {
            return self.get(id, owner).await;
        };
        let reader = crate::access::Caller::of(&config, caller);
        let owner_key = self.0.owner_key(owner);
        let id = id.to_owned();
        let owner = owner.clone();
        self.blocking(move |inner| {
            let clock = || inner.now();
            // Decided on the row's space and recorded reader digests alone, before its result is
            // decoded and before any write a read may make (the store checks it first), so a task
            // hidden from this caller answers exactly as an unknown id does.
            let allowed = |space: &str, recorded: &[String]| {
                let Ok(filter) = filter_for(&config, space, &reader) else {
                    return false;
                };
                let Some(filter) = filter else {
                    return true;
                };
                if recorded.is_empty() {
                    return false;
                }
                let Some(tokens) = filter.token_list() else {
                    return false;
                };
                let current: std::collections::HashSet<String> = tokens
                    .iter()
                    .map(|token| inner.reader_digest(&id, token))
                    .collect();
                recorded.iter().all(|digest| current.contains(digest))
            };
            inner
                .store
                .get(&id, &owner_key, &clock, Some(&allowed))
                .map_err(state_error)?
                .map(|row| afd_record(row, &owner))
                .transpose()
        })
        .await
    }

    async fn update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<(), TaskStoreError> {
        self.apply_update(id, owner, change).await.map(drop)
    }

    /// `change`, applied by the store in one transaction that holds the write lock before it
    /// reads the row, as AFD's `TaskRecord::apply` would: whether it applied. What the record
    /// keeps of it is decided here (a phase name or AFD's waiting message, never content; a
    /// result in the host's words).
    async fn apply_update(
        &self,
        id: &str,
        owner: &TaskOwner,
        change: TaskChange,
    ) -> Result<Option<bool>, TaskStoreError> {
        let owner_key = self.0.owner_key(owner);
        let id = id.to_owned();
        // Built on the blocking pool: a completed result (up to 1 MiB) is checked twice there.
        self.blocking(move |inner| {
            let change = stored_change(change)?;
            inner
                .store
                .update(&id, &owner_key, &change, &|| inner.now())
                .map(Some)
                .map_err(state_error)
        })
        .await
    }

    async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
        self.blocking(move |inner| inner.store.purge_expired(now).map_err(state_error))
            .await
    }

    /// The backend's answer: one that keeps what asking a person in a task needs, where every
    /// process behind the URL reads it, and applies each change atomically
    /// ([`Self::apply_update`]), is a `tasks` 1.1 store (D231); any other is 1.0, so AFD
    /// advertises 1.0 and refuses a gated command for tasks.
    fn keeps_input(&self) -> bool {
        self.0.store.keeps_input()
    }

    /// The runner of `id` is alive: renew the lease this process holds on it, about once a second.
    /// Only AFD's runner calls it, never a `tasks/*` request, so a runner that died or hung (its
    /// process alive or not) stops renewing, and its task is lost once the lease runs out.
    async fn heartbeat(&self, id: &str, owner: &TaskOwner, now: i64) -> Result<(), TaskStoreError> {
        let owner_key = self.0.owner_key(owner);
        let id = id.to_owned();
        self.blocking(move |inner| {
            inner
                .store
                .heartbeat(
                    &id,
                    &owner_key,
                    &inner.process,
                    now,
                    TaskRenewal {
                        lease_ms: LEASE_MS,
                        below_ms: RENEW_BELOW_MS,
                    },
                )
                .map(drop)
                .map_err(state_error)
        })
        .await
    }
}

/// AFD's `change` as the store applies it.
fn stored_change(change: TaskChange) -> Result<TaskUpdate, TaskStoreError> {
    Ok(match change {
        // A phase name only, never content (`task-record.v2`): anything else is dropped, and the
        // write still purges. AFD's own message for a relay's wait is kept too.
        TaskChange::Progress { message, at } => {
            let (message, names) = kept_message(&message, DECIDING);
            TaskUpdate::Progress {
                message,
                names,
                updated_ms: at,
            }
        }
        TaskChange::InputRequested {
            key,
            request,
            private_state,
            expires_at,
            status_message,
            at,
        } => {
            // Only AFD's wording for asking, never a phase name or a relay's wait.
            let (status_message, names) = waiting_for(&status_message, ASKING)
                .map_or((None, None), |command| {
                    (Some(status_message.clone()), Some(command.to_owned()))
                });
            TaskUpdate::InputRequested {
                question: TaskQuestion {
                    key,
                    expires_ms: expires_at,
                    answered: false,
                    body: json!({ "request": request, "privateState": private_state }),
                },
                status_message,
                names,
                updated_ms: at,
            }
        }
        TaskChange::InputAnswered { key, response, at } => TaskUpdate::InputAnswered {
            answer: TaskAnswer {
                key,
                at_ms: at,
                response: serde_json::to_value(response)
                    .map_err(|_| unavailable(&"an answer the store cannot keep"))?,
            },
        },
        TaskChange::Working { at } => TaskUpdate::Working { updated_ms: at },
        TaskChange::HandlerStarted { at } => TaskUpdate::HandlerStarted { updated_ms: at },
        TaskChange::CancelRequested => TaskUpdate::CancelRequested,
        // What the result becomes depends on the row's `mutation` and on whether its handler
        // started: the store keeps the one that matches, in the write that finishes the task. A
        // gate's refusal (the handler never started) says the command did not run and keeps its
        // fixed reason ([`unstarted_result`]). An approval refusal is kept in the host's words
        // like any failure, its token and summary dropped, and marked so AFD shows it only to a
        // reader who passes the checks on the input.
        TaskChange::Completed { result, at, ttl_ms } => TaskUpdate::Completed {
            result: Value::Object(kept_result(result.clone(), false)),
            mutation_result: Value::Object(kept_result(result.clone(), true)),
            unstarted_result: Value::Object(unstarted_result(result)),
            approval_refusal: false,
            updated_ms: at,
            ttl_ms,
        },
        TaskChange::CompletedApprovalRefusal { result, at, ttl_ms } => TaskUpdate::Completed {
            result: Value::Object(kept_result(result.clone(), false)),
            mutation_result: Value::Object(kept_result(result.clone(), true)),
            unstarted_result: Value::Object(unstarted_result(result)),
            approval_refusal: true,
            updated_ms: at,
            ttl_ms,
        },
        // A failure keeps no detail: JSON-RPC's internal error.
        TaskChange::Failed { at, ttl_ms, .. } => TaskUpdate::Failed {
            error: Value::Object(internal_error_object()),
            updated_ms: at,
            ttl_ms,
        },
        TaskChange::Cancelled { at, ttl_ms } => TaskUpdate::Cancelled {
            updated_ms: at,
            ttl_ms,
        },
        _ => return Err(unavailable(&"a task change this host does not read")),
    })
}

/// `task-record.v2`, compiled once.
fn record_schema() -> Option<&'static jsonschema::Validator> {
    static SCHEMA: std::sync::OnceLock<Option<jsonschema::Validator>> = std::sync::OnceLock::new();
    SCHEMA
        .get_or_init(|| {
            let schema: Value =
                serde_json::from_str(include_str!("../../schemas/task-record.v2.json")).ok()?;
            jsonschema::validator_for(&schema).ok()
        })
        .as_ref()
}

/// The options of every hosted surface's tasks (section 12.2): AFD's run budget, TTL, poll and
/// check intervals, and the result cap. No token-expiry cap: a finished task's result lasts its
/// TTL past the starting token's `exp`, for its owner (#2506).
pub(crate) fn options() -> afd::server::TaskOptions {
    afd::server::TaskOptions::new().with_max_result_bytes(MAX_RESULT_BYTES)
}

/// Cached sample state for [`SharedDbClock`].
#[cfg(feature = "store-postgres")]
struct SharedDbClockState {
    sampled_at: std::time::Instant,
    db_ms: i64,
    last_returned: i64,
    next_retry_at: Option<std::time::Instant>,
    refreshing: bool,
}

#[cfg(feature = "store-postgres")]
struct ClearRefreshing<'a>(&'a std::sync::Mutex<SharedDbClockState>);

#[cfg(feature = "store-postgres")]
impl Drop for ClearRefreshing<'_> {
    fn drop(&mut self) {
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.refreshing = false;
    }
}

/// `afd::Clock` backed by PostgreSQL's `clock_timestamp()` (`overrides.shared_clock`) so AFD's
/// MCP task polling (`tasks/get`) and background runner expiry checks use the shared database
/// clock rather than a potentially skewed host wall clock (section 5.4).
///
/// Requires an initial database sample before serving, caches fresh readings for 25 ms, coalesces
/// concurrent refreshes so at most one caller queries PostgreSQL at a time, backs off retries for
/// 1 s on transient database errors (extrapolating monotonically from the post-I/O instant), and
/// never returns a value earlier than a previously observed timestamp.
#[cfg(feature = "store-postgres")]
pub(crate) struct SharedDbClock {
    shared_clock: crate::backends::state::SharedClockFn,
    cache_ttl: std::time::Duration,
    state: std::sync::Mutex<SharedDbClockState>,
}

#[cfg(feature = "store-postgres")]
impl SharedDbClock {
    const CACHE_TTL: std::time::Duration = std::time::Duration::from_millis(25);
    const FAILURE_BACKOFF: std::time::Duration = std::time::Duration::from_secs(1);

    pub(crate) fn new(
        shared_clock: crate::backends::state::SharedClockFn,
    ) -> Result<Self, crate::HostError> {
        Self::with_cache_ttl(shared_clock, Self::CACHE_TTL)
    }

    /// Construct a shared DB clock with zero cache TTL for security-critical expiry checks
    /// (approval tokens & nonces) so clock skew across nodes can never outlive PostgreSQL nonce
    /// retention (Astra B3).
    pub(crate) fn new_exact(
        shared_clock: crate::backends::state::SharedClockFn,
    ) -> Result<Self, crate::HostError> {
        Self::with_cache_ttl(shared_clock, std::time::Duration::ZERO)
    }

    fn with_cache_ttl(
        shared_clock: crate::backends::state::SharedClockFn,
        cache_ttl: std::time::Duration,
    ) -> Result<Self, crate::HostError> {
        let initial_ms = (shared_clock)().map_err(|err| {
            crate::HostError::new(
                crate::store::codes::STORE_UNAVAILABLE,
                format!("failed to read PostgreSQL clock_timestamp() for shared clock: {err}"),
                "Ensure the PostgreSQL @state backend is reachable and retry.".to_owned(),
            )
        })?;
        let now_inst = std::time::Instant::now();
        Ok(Self {
            shared_clock,
            cache_ttl,
            state: std::sync::Mutex::new(SharedDbClockState {
                sampled_at: now_inst,
                db_ms: initial_ms,
                last_returned: initial_ms,
                next_retry_at: None,
                refreshing: false,
            }),
        })
    }

    fn extrapolate(state: &SharedDbClockState, at: std::time::Instant) -> i64 {
        let delta =
            i64::try_from(at.saturating_duration_since(state.sampled_at).as_millis()).unwrap_or(0);
        state.db_ms.saturating_add(delta).max(state.last_returned)
    }
}

#[cfg(feature = "store-postgres")]
impl Clock for SharedDbClock {
    fn may_block(&self) -> bool {
        true
    }

    fn now(&self) -> i64 {
        let now_inst = std::time::Instant::now();
        // Exact mode (`cache_ttl == 0`, used by approval expiry checks): NEVER short-circuit onto
        // an extrapolated cached reading while another caller is refreshing or during backoff —
        // always query an authoritative PostgreSQL `clock_timestamp()`, extrapolating monotonically
        // only when this call's own database query fails (Astra B3).
        if self.cache_ttl.is_zero() {
            return match umbel_store::blocking::in_blocking(|| (self.shared_clock)()) {
                Ok(db_ms) => {
                    let after_ok = std::time::Instant::now();
                    let mut guard = self
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let out = db_ms.max(guard.last_returned);
                    if db_ms >= guard.db_ms {
                        guard.sampled_at = after_ok;
                        guard.db_ms = db_ms;
                    }
                    guard.last_returned = out;
                    guard.next_retry_at = None;
                    out
                }
                Err(_) => {
                    let after_fail = std::time::Instant::now();
                    let mut guard = self
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let out = Self::extrapolate(&guard, after_fail);
                    guard.last_returned = out;
                    out
                }
            };
        }
        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let fresh = now_inst.saturating_duration_since(guard.sampled_at) < self.cache_ttl;
            let backed_off = guard
                .next_retry_at
                .is_some_and(|retry_at| now_inst < retry_at);
            if fresh || backed_off || guard.refreshing {
                let out = Self::extrapolate(&guard, now_inst);
                guard.last_returned = out;
                return out;
            }
            guard.refreshing = true;
        }
        let _clear = ClearRefreshing(&self.state);
        match umbel_store::blocking::in_blocking(|| (self.shared_clock)()) {
            Ok(db_ms) => {
                let after_ok = std::time::Instant::now();
                let mut guard = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let out = db_ms.max(guard.last_returned);
                guard.sampled_at = after_ok;
                guard.db_ms = db_ms;
                guard.last_returned = out;
                guard.next_retry_at = None;
                out
            }
            Err(_) => {
                let after_fail = std::time::Instant::now();
                let mut guard = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let out = Self::extrapolate(&guard, after_fail);
                guard.last_returned = out;
                if guard.sampled_at <= now_inst {
                    guard.next_retry_at = Some(after_fail + Self::FAILURE_BACKOFF);
                }
                out
            }
        }
    }
}

/// `server` with the workspace's shared task store and [`options`], keeping the command context on
/// `clock` (the host's, or the system's) while timing MCP task lifecycles on `shared_clock`
/// (PostgreSQL `clock_timestamp()` in shared deployments) when provided: what the hosted HTTP
/// surfaces serve, so every process behind one URL holds the same tasks while ordinary command
/// contexts and journal timestamps remain on the host clock (section 5.4).
///
/// # Errors
/// The errors of reading `state/keys/limits.key` (the owner digest's key), of sampling the
/// shared database clock in shared mode, and of the OS random source that names this process.
pub(crate) fn serve(
    server: afd::server::McpServer,
    workspace: &crate::Workspace,
    policy: &Arc<crate::auth::scopes::ScopePolicy>,
    clock: Option<&Arc<dyn Clock>>,
    backend_store: Option<Arc<dyn umbel_store::state::TaskStore>>,
    shared_clock: Option<crate::backends::state::SharedClockFn>,
) -> Result<afd::server::McpServer, crate::HostError> {
    let base_clock: Arc<dyn Clock> =
        clock.map_or_else(|| Arc::new(afd::SYSTEM_CLOCK) as _, Arc::clone);
    #[cfg(feature = "store-postgres")]
    let task_clock: Arc<dyn Clock> = match shared_clock {
        Some(clock_fn) => Arc::new(SharedDbClock::new(clock_fn)?),
        None => Arc::clone(&base_clock),
    };
    #[cfg(not(feature = "store-postgres"))]
    let task_clock: Arc<dyn Clock> = {
        let _ = shared_clock;
        Arc::clone(&base_clock)
    };
    let store = match backend_store {
        Some(inner) => SqliteTasks::from_store(
            inner,
            workspace.limits_key()?,
            Arc::clone(&task_clock),
            workspace.default_space().as_str().to_owned(),
            Some(Arc::new(workspace.config().clone())),
            Some(Arc::clone(policy)),
        )?,
        None => SqliteTasks::new(
            &workspace.layout().tasks_store(),
            workspace.config().store.lock_timeout_ms,
            workspace.limits_key()?,
            Arc::clone(&task_clock),
            workspace.default_space().as_str().to_owned(),
            Some(Arc::new(workspace.config().clone())),
            Some(Arc::clone(policy)),
        )?,
    };
    Ok(server
        .with_clock(base_clock)
        .with_task_clock(task_clock)
        .with_task_store(store)
        .with_task_options(options()))
}

#[cfg(all(test, feature = "store-postgres"))]
mod shared_clock_tests;

#[cfg(test)]
impl SqliteTasks {
    /// The row `id` as `task-record.v2` gives it, whoever owns it.
    pub(crate) fn record_v2(&self, id: &str) -> Option<Value> {
        use crate::person::iso;
        let embedded = self.0.embedded.as_ref()?;
        let row = umbel_store::blocking::in_blocking(|| embedded.read_any_owner(id))
            .ok()
            .flatten()?;
        let lease = row.lease.as_ref().map_or(
            Value::Null,
            |lease| json!({ "process": lease.process, "until": iso(lease.until_ms) }),
        );
        Some(json!({
            "version": crate::versions::TASK_VERSION,
            "id": row.id,
            "owner": row.owner,
            "command": row.command,
            "space": row.space,
            "status": row.status.as_str(),
            "statusMessage": row.status_message,
            "createdAt": iso(row.created_ms),
            "lastUpdatedAt": iso(row.updated_ms),
            "ttlMs": row.ttl_ms,
            "pollIntervalMs": row.poll_interval_ms,
            "cancelRequested": row.cancel_requested,
            "lease": lease,
            "result": row.result,
            "error": row.error,
            "handlerStarted": row.input.handler_started,
            "inputSnapshot": row.input.snapshot,
            "question": row.input.question.map(|question| json!({
                "key": question.key,
                "request": question.body.get("request"),
                "privateState": question.body.get("privateState"),
                "expiresAt": iso(question.expires_ms),
                "answered": question.answered,
            })),
            "answer": row.input.answer.map(|answer| json!({
                "key": answer.key,
                "response": answer.response,
                "at": iso(answer.at_ms),
            })),
            "approvalRefusal": row.input.approval_refusal,
        }))
    }
}

mod kept;
#[cfg(test)]
use kept::task_lost;
use kept::{
    ASKING, DECIDING, internal_error_object, kept_message, kept_result, unstarted_result,
    waiting_for,
};
mod space;
#[cfg(any(test, feature = "testkit"))]
pub(crate) use space::TASK_SPACES_UNSUPPORTED;
use space::{filter_for, space_of, spaces_not_a_task};

#[cfg(test)]
mod tests;

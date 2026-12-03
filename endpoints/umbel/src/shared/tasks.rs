//! The shared task store (phase 5 specification, sections 10.2 and 12.2; D126, D127):
//! `state/shared/tasks.sqlite3`, AFD's [`TaskStore`] for every process behind one URL, so a task
//! one process starts is polled and cancelled through any of them, by its owner only.
//!
//! **What a row holds** (`task-record.v1`, checked against the schema before it is written): the
//! id, the owner as section 12.2 names it (`effectivePrincipal`, `actor`, the issuer alias and the
//! client id) beside a keyed digest of AFD's principal binding that every lookup compares, the
//! command, the call's space, the status, a phase name, the times, the lease, and the result or
//! error. Never a token, credentials, the input or content: a task command is never a read
//! (manifest version 5), a result labelled `dev.umbel/trust: "content"` is replaced by a failure
//! before it is written, a result whose code is a notice's is replaced by the host's own notice,
//! and AFD caps every result at [`MAX_RESULT_BYTES`]. The results are not encrypted at rest:
//! they are counts and ids the owner may read, sealed already where they name positions, in a
//! 0600 file of a 0700 directory that only the operator reads, and section 12.2 asks for none.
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
//! write-ahead log, so a purged result is left in neither file. The old `content_until_ms` column
//! (unused since D228) is omitted from `tasks3`.
//!
//! **Leases.** A working task is leased to the process that runs it for [`LEASE_MS`]. Only AFD's
//! runner renews it, through [`TaskStore::heartbeat`] at every check; a `tasks/*` read never
//! does. When any process, the running one included, reads a working task whose lease has run
//! out, its runner died or hung: the task completes, once and atomically, with `TASK_LOST`, and
//! a runner that wakes up later finds it ended and stops (AFD's `Stop::Lost`). The host refuses a
//! `store.lock_timeout_ms` above [`MAX_LOCK_WAIT_MS`] in a hosted mode, so a renewal that waits
//! for another process's write still lands in time.
//!
//! The store's times are the host's clock (AFD's task clock), so the tests drive TTLs, token
//! expiry and leases on one injected clock. The file is WAL, mode 0600 in a 0700
//! `state/shared/`, schema `user_version` 3 (`tasks3`); it is opened on first use. A lock wait
//! past `store.lock_timeout_ms`, like any other failure, is AFD's [`TaskStoreError::Unavailable`]
//! (which has no timeout of its own): a create fails closed with AFD's `INTERNAL_ERROR` ("nothing
//! ran", retryable), and a read with JSON-RPC's internal error.

use std::path::Path;
use std::sync::Arc;

use afd::server::{
    TaskCall, TaskChange, TaskOwner, TaskRecord, TaskState, TaskStore, TaskStoreError,
};
use afd::{Clock, CommandContext, CommandError};
use serde_json::{Map, Value, json};
use umbel_store::state::{
    StateError, TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord as StoredTask, TaskRenewal,
    TaskStatus, TaskStore as _, TaskUpdate,
};
use umbel_store_embedded::state::SqliteTasks as EmbeddedTasks;

use crate::middleware::TRUST_KEY;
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
/// The longest phase name a task's `statusMessage` holds (`task-record.v1`).
const MAX_PHASE_CHARS: usize = 64;

/// What a call's owner is, as `task-record.v1` names it.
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

/// Whether `message` is a phase name (`task-record.v1`'s `statusMessage`): anything else, a count
/// or a document's title, is never kept.
pub(crate) fn is_phase(message: &str) -> bool {
    let mut bytes = message.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && message.len() <= MAX_PHASE_CHARS
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// Whether a `CallToolResult` carries content (`dev.umbel/trust: "content"`, in the command
/// result's metadata or the result's `_meta`).
fn carries_content(result: &Map<String, Value>) -> bool {
    // Any trust label: `content` from a compiled plugin or a pipeline over one, and `external`,
    // which the host writes over a mounted plugin's results (and a mounted plugin's pipeline's).
    let labelled = |value: Option<&Value>| value.and_then(|meta| meta.get(TRUST_KEY)).is_some();
    labelled(
        result
            .get("structuredContent")
            .and_then(|structured| structured.get("metadata")),
    ) || labelled(result.get("_meta"))
}

/// The error code of a completed task's `CommandResult`, when it failed.
fn error_code(result: &Map<String, Value>) -> Option<&str> {
    result
        .get("structuredContent")?
        .get("error")?
        .get("code")?
        .as_str()
}

/// `TASK_LOST`: the process running the task ended (or stalled past its lease) before it
/// finished. Retryable unless the command changes state, which it may have done, in part.
pub(crate) fn task_lost(mutation: bool) -> CommandError {
    let suggestion = if mutation {
        "The command may have made part of its change before its process stopped: check its effect, then start it again if it is still needed."
    } else {
        "Start the task again."
    };
    CommandError::new(
        TASK_LOST,
        "The task stopped: the process running it ended before it finished",
    )
    .with_suggestion(suggestion)
    .with_retryable(!mutation)
}

/// `TASK_TOKEN_EXPIRED` as the store keeps it: the host's own words, whatever the result named
/// it carried. Retryable unless the command changes state.
fn token_expired(mutation: bool) -> CommandError {
    let suggestion = if mutation {
        "The command may have made part of its change before it stopped: check its effect, then start it again with a new access token if it is still needed."
    } else {
        "Obtain a new access token and start the task again."
    };
    CommandError::new(
        afd::error_codes::TASK_TOKEN_EXPIRED,
        "The task stopped because the access token that started it expired",
    )
    .with_suggestion(suggestion)
    .with_retryable(!mutation)
}

/// A completed result whose code is a notice's (`TASK_TOKEN_EXPIRED` or `TASK_LOST`), replaced by
/// the host's own canonical notice, so nothing else the result held (a message, details, data)
/// is kept; any other result as it is.
fn canonical(result: Map<String, Value>, mutation: bool) -> Map<String, Value> {
    let notice = match error_code(&result) {
        Some(afd::error_codes::TASK_TOKEN_EXPIRED) => token_expired(mutation),
        Some(TASK_LOST) => task_lost(mutation),
        _ => return result,
    };
    afd::server::failure_result(notice).unwrap_or_default()
}

/// The failure that replaces a result a task may not keep: it carried content, or it was larger
/// than [`MAX_RESULT_BYTES`]. The command ran either way.
fn not_kept(why: &str) -> CommandError {
    CommandError::new(
        afd::error_codes::INTERNAL_ERROR,
        format!("The command ran, but its result {why}, which a task does not keep"),
    )
    .with_suggestion(
        "The command ran: check its effect before running it again, and call it without a task to receive its result.",
    )
    .with_retryable(false)
}

/// The fixed codes of Umbel's host and its task commands that a task keeps as they came, beside
/// AFD's catalog ([`afd::ERROR_CODE_CATALOG`]). Any other code, which a command could have built
/// from its input, is kept as `COMMAND_EXECUTION_ERROR` (#3010).
const UMBEL_CODES: &[&str] = &[
    TASK_LOST,
    crate::plugins::TASK_SPACE_UNREADABLE,
    "TASK_STOPPED",
    "SPACE_NOT_FOUND",
    "SPACE_NOT_READABLE",
    "ACCESS_INVALID",
    "PLUGIN_GRANT_DENIED",
    "STORE_BUSY",
    "STORE_CONFLICT",
    "STORE_CORRUPT",
    "STORE_IO",
    "STORE_PROVENANCE_REQUIRED",
    "STORE_WRITE_NOT_ALLOWED",
    "COLLECTION_FAILED",
    "COLLECTION_NOT_FOUND",
    "CONTENT_FLAGGED",
    "FRONTMATTER_INVALID",
    "FRONTMATTER_SCHEMA",
    "KNOWLEDGE_FAILED",
    "KNOWLEDGE_INDEX_INVALID",
    "KNOWLEDGE_PACK_INVALID",
    "KNOWLEDGE_TOO_LARGE",
    "OKF_VERSION_UNKNOWN",
    "SOURCES_PACK_INVALID",
    "SOURCE_CONFLICT",
    "SOURCE_FAILED",
    "SOURCE_INVALID",
    "SOURCE_LIMIT",
    "SOURCE_PATH_INVALID",
    "SOURCE_TOO_LARGE",
    "SOURCE_UNREADABLE",
];

/// `code` as a task keeps it: itself when AFD's catalog or [`UMBEL_CODES`] has it.
fn kept_code(code: &str) -> &'static str {
    afd::ERROR_CODE_CATALOG
        .iter()
        .map(|entry| entry.code)
        .chain(UMBEL_CODES.iter().copied())
        .find(|kept| *kept == code)
        .unwrap_or(afd::error_codes::COMMAND_EXECUTION_ERROR)
}

/// The `error` of a failed result: `isError`, `success: false`, or any `error` at all, whatever
/// the flags say (an embedder may return a failure without an `error`, or an `error` beside
/// `success: true`). `None` for a success.
fn failed_error(result: &Map<String, Value>) -> Option<&Map<String, Value>> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    let structured = result.get("structuredContent");
    let error = structured.and_then(|s| s.get("error"));
    let failed = result.get("isError") == Some(&Value::Bool(true))
        || structured.and_then(|s| s.get("success")) == Some(&Value::Bool(false))
        || error.is_some_and(|error| !error.is_null());
    if !failed {
        return None;
    }
    Some(
        structured
            .and_then(|s| s.get("error"))
            .and_then(Value::as_object)
            .unwrap_or_else(|| EMPTY.get_or_init(Map::new)),
    )
}

/// A failure as a task keeps it (#3010): never the command's own words, which may repeat the
/// call's input (`sources-sync`'s `COLLECTION_NOT_FOUND` names the collection asked for), and no
/// fact a command could have supplied. The host's notices are rebuilt in the host's words with
/// their own recovery advice, from what the store knows itself (the command's `mutation` and
/// [`MAX_RESULT_BYTES`]): AFD's oversized result (it says the command ran), AFD's `TIMEOUT` (as
/// though the work had started: only the runner knows it had not) and Umbel's
/// `TASK_SPACE_UNREADABLE`. Any other failure keeps its code ([`kept_code`]) and whether it is
/// retryable, with no details, and a suggestion that never invites a mutation to run again
/// unchecked. (`TASK_TOKEN_EXPIRED` and `TASK_LOST` are rebuilt by [`canonical`] before this.)
fn failure_as_kept(error: &Map<String, Value>, mutation: bool) -> CommandError {
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default();
    // AFD's oversized result, by its shape: both sizes, as whole numbers. Only the host's own
    // limit is kept, never a size the result supplied.
    let sized = error
        .get("details")
        .and_then(Value::as_object)
        .is_some_and(|details| {
            ["limitBytes", "actualBytes"]
                .iter()
                .all(|key| details.get(*key).and_then(Value::as_u64).is_some())
        });
    if code == afd::error_codes::INTERNAL_ERROR && sized {
        return not_kept("is larger than a task keeps").with_details(
            std::collections::HashMap::from([("limitBytes".to_owned(), json!(MAX_RESULT_BYTES))]),
        );
    }
    if code == afd::error_codes::TIMEOUT {
        let suggestion = if mutation {
            "The command may have made part of its change before it stopped: check its effect, then start it again if it is still needed."
        } else {
            "Start the task again, or ask the operator for a longer run budget."
        };
        return CommandError::new(
            afd::error_codes::TIMEOUT,
            "The task stopped because its execution run budget elapsed",
        )
        .with_suggestion(suggestion)
        .with_retryable(!mutation);
    }
    if code == crate::plugins::TASK_SPACE_UNREADABLE {
        return crate::plugins::space_unreadable();
    }
    let code = kept_code(code);
    let retryable = error
        .get("retryable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let suggestion = if mutation {
        "The command may have made part of its change: check its effect, then call it without a task to see the failure in full before running it again."
    } else {
        "Call the command without a task to see the failure in full, then correct the call."
    };
    CommandError::new(
        code,
        format!(
            "The command failed with {code}. A task keeps only the code and whether it is retryable, since the command's own words may repeat the call's input"
        ),
    )
    .with_suggestion(suggestion)
    .with_retryable(retryable)
}

/// The JSON-RPC error a `failed` task holds: only the internal error (`task-record.v1`).
fn internal_error_object() -> Map<String, Value> {
    let mut error = Map::new();
    error.insert("code".into(), json!(-32603));
    error.insert("message".into(), json!("Internal error"));
    error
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
/// rows are the embedded backend's [`EmbeddedTasks`], the one implementation of
/// `tasks.sqlite3` (phase 6 specification, section 3.1; #3284); what a row may hold, who owns
/// it and which space it is in are decided here.
#[derive(Clone)]
pub(crate) struct SqliteTasks(Arc<Inner>);

struct Inner {
    store: EmbeddedTasks,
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

fn state_of(status: TaskStatus) -> Result<TaskState, TaskStoreError> {
    Ok(match status {
        TaskStatus::Working => TaskState::Working,
        TaskStatus::Completed => TaskState::Completed,
        TaskStatus::Failed => TaskState::Failed,
        TaskStatus::Cancelled => TaskState::Cancelled,
        _ => return Err(unavailable(&"a task's status is not one this host reads")),
    })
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
    record.status = state_of(row.status)?;
    record.status_message = row.status_message;
    record.last_updated_at = row.updated_ms;
    record.cancel_requested = row.cancel_requested;
    record.result = object_of(row.result);
    record.error = object_of(row.error);
    Ok(record)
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
        Ok(Self(Arc::new(Inner {
            store: EmbeddedTasks::new(path, lock_timeout_ms),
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

/// What a `Completed` change stores: a success as it came, a failure in the host's words
/// ([`failure_as_kept`]), and in place of a result labelled content (or `external`), or one larger
/// than [`MAX_RESULT_BYTES`] as it would be stored, a failure that says the command ran.
fn kept_result(result: Map<String, Value>, mutation: bool) -> Map<String, Value> {
    let notice = matches!(
        error_code(&result),
        Some(afd::error_codes::TASK_TOKEN_EXPIRED | TASK_LOST)
    );
    let result = canonical(result, mutation);
    let kept = if notice {
        result
    } else if let Some(error) = failed_error(&result) {
        afd::server::failure_result(failure_as_kept(error, mutation)).unwrap_or_default()
    } else if carries_content(&result) {
        afd::server::failure_result(not_kept("is labelled as content")).unwrap_or_default()
    } else {
        result
    };
    let size = serde_json::to_vec(&kept).map_or(usize::MAX, |bytes| bytes.len());
    if size > MAX_RESULT_BYTES {
        return afd::server::failure_result(not_kept("is larger than a task keeps"))
            .unwrap_or_default();
    }
    kept
}

#[async_trait::async_trait]
impl TaskStore for SqliteTasks {
    /// A record without its call cannot say who owns it in `task-record.v1`'s terms: refused.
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
        // The record as `task-record.v1` gives it, checked before anything is written: a call
        // whose owner, command or space the schema refuses gets no task.
        let v1 = json!({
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
        });
        if !record_schema().is_some_and(|schema| schema.is_valid(&v1)) {
            return Err(unavailable(
                &"the task's record is not a valid task-record.v1",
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
        let owner_key = self.0.owner_key(owner);
        let id = id.to_owned();
        // Built on the blocking pool: a completed result (up to 1 MiB) is checked twice there.
        self.blocking(move |inner| {
            let change = match change {
                // A phase name only, never content (`task-record.v1`): anything else is dropped, and
                // the write still purges.
                TaskChange::Progress { message, at } => TaskUpdate::Progress {
                    message: is_phase(&message).then_some(message),
                    updated_ms: at,
                },
                TaskChange::CancelRequested => TaskUpdate::CancelRequested,
                // What the result becomes depends on the row's `mutation`: the store keeps the one
                // that matches it, in the write that finishes the task.
                TaskChange::Completed { result, at, ttl_ms } => TaskUpdate::Completed {
                    result: Value::Object(kept_result(result.clone(), false)),
                    mutation_result: Value::Object(kept_result(result, true)),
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
                _ => return Ok(()),
            };
            inner
                .store
                .update(&id, &owner_key, &change, &|| inner.now())
                .map(drop)
                .map_err(state_error)
        })
        .await
    }

    async fn expire(&self, now: i64) -> Result<u64, TaskStoreError> {
        self.blocking(move |inner| inner.store.purge_expired(now).map_err(state_error))
            .await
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

/// `task-record.v1`, compiled once.
fn record_schema() -> Option<&'static jsonschema::Validator> {
    static SCHEMA: std::sync::OnceLock<Option<jsonschema::Validator>> = std::sync::OnceLock::new();
    SCHEMA
        .get_or_init(|| {
            let schema: Value =
                serde_json::from_str(include_str!("../../schemas/task-record.v1.json")).ok()?;
            jsonschema::validator_for(&schema).ok()
        })
        .as_ref()
}

/// The options of every hosted surface's tasks (section 12.2): AFD's run budget, TTL, poll and
/// check intervals, and the result cap. No token-expiry cap: a finished task's result lasts its
/// TTL past the starting token's `exp`, for its owner (#2506).
pub(crate) fn options() -> afd::server::TaskOptions {
    afd::server::TaskOptions::new()
        .with_max_result_bytes(MAX_RESULT_BYTES)
        // `SqliteTasks` cannot keep a gated task's input until D231 is built (#2507): `tasks` 1.0.
        .with_allow_input(false)
}

/// `server` with the workspace's shared task store and [`options`], on `clock` (the host's, or
/// the system's): what the hosted HTTP surfaces serve, so every process behind one URL holds the
/// same tasks. A task's owner there always has verified credentials, so AFD tells callers apart.
///
/// # Errors
/// The errors of reading `state/keys/limits.key` (the owner digest's key), and of the OS random
/// source that names this process.
pub(crate) fn serve(
    server: afd::server::McpServer,
    workspace: &crate::Workspace,
    policy: &Arc<crate::auth::scopes::ScopePolicy>,
    clock: Option<&Arc<dyn Clock>>,
) -> Result<afd::server::McpServer, crate::HostError> {
    let clock: Arc<dyn Clock> = clock.map_or_else(|| Arc::new(afd::SYSTEM_CLOCK) as _, Arc::clone);
    let store = SqliteTasks::new(
        &workspace.layout().tasks_store(),
        workspace.config().store.lock_timeout_ms,
        workspace.limits_key()?,
        Arc::clone(&clock),
        workspace.default_space().as_str().to_owned(),
        Some(Arc::new(workspace.config().clone())),
        Some(Arc::clone(policy)),
    )?;
    Ok(server
        .with_clock(clock)
        .with_task_store(store)
        .with_task_options(options()))
}

#[cfg(test)]
impl SqliteTasks {
    /// The row `id` as `task-record.v1` gives it, whoever owns it.
    pub(crate) fn record_v1(&self, id: &str) -> Option<Value> {
        use crate::person::iso;
        let row = umbel_store::blocking::in_blocking(|| self.0.store.read_any_owner(id))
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
        }))
    }
}

mod space;
#[cfg(test)]
use space::TASK_SPACES_UNSUPPORTED;
use space::{filter_for, space_of, spaces_not_a_task};

#[cfg(test)]
mod tests;

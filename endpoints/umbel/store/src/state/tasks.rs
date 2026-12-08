//! Shared host task store trait (phase 5 section 12.2; phase 6 sections 3.1 and 5.3).
//!
//! Decoupled from `afd`'s runtime types so `umbel-store` stays free of `afd` and builds for
//! `wasm32-wasip2`. The host's `afd::server::TaskStore` adapter delegates durable storage, leases,
//! owner matching, space visibility and expiry to this trait.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::StateResult;

/// Default post-completion retention (`DEFAULT_TASK_TTL_MS`): one hour.
pub const DEFAULT_TASK_RETENTION_MS: i64 = 3_600_000;

/// Canonical error code stored when a working task's lease expires without renewal.
pub const TASK_LOST_CODE: &str = "TASK_LOST";

/// Task lifecycle state (`task-record.v2.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    /// Currently executing under a process lease.
    Working,
    /// Waiting for external input.
    InputRequired,
    /// Finished with a command result (including `TASK_LOST` and failed command results).
    Completed,
    /// Finished with a protocol/internal error (`error` object populated).
    Failed,
    /// Cancelled before completion.
    Cancelled,
}

impl TaskStatus {
    /// Whether the task has reached a terminal state.
    #[must_use]
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    /// Wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::InputRequired => "input_required",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parse from wire spelling.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "working" => Self::Working,
            "input_required" => Self::InputRequired,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }
}

/// Active runner lease on a working task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLease {
    /// Owning process or instance identifier.
    pub process: String,
    /// Lease expiry timestamp (epoch ms).
    pub until_ms: i64,
}

/// The question a task asks a person while it is `input_required` (AFD's `tasks` profile 1.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskQuestion {
    /// The question's key: the gate's name, a hyphen and at least 128 random bits.
    pub key: String,
    /// When the question expires on the host's clock (epoch ms): an answer at or after it is
    /// refused.
    pub expires_ms: i64,
    /// Whether an answer consumed it ([`TaskUpdate::InputAnswered`]), so a second cannot.
    pub answered: bool,
    /// The question as the host keeps it (its input request and its server-private state),
    /// opaque to the store.
    pub body: Value,
}

/// The first answer recorded for a task's question, waiting for its runner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAnswer {
    /// The key of the question it answers.
    pub key: String,
    /// When it was recorded (epoch ms).
    pub at_ms: i64,
    /// The validated response, opaque to the store.
    pub response: Value,
}

/// What asking a person in a task keeps on a record (AFD's `tasks` profile 1.1; D231,
/// `task-record.v2`). A task created without asking keeps [`TaskInput::default`]: nothing.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInput {
    /// `None` for a task whose host does not ask; `Some(false)` until its runner passes the
    /// handler barrier ([`TaskUpdate::HandlerStarted`]), then `Some(true)`.
    pub handler_started: Option<bool>,
    /// A gated task's validated input (D231), which the checks on who may poll, answer or read a
    /// stored approval refusal read; `None` for every other task. Unchanged once created, it
    /// goes with the row (its retention's end, a purge, or an eviction to make room), as AFD's
    /// own record keeps it.
    pub snapshot: Option<Value>,
    /// The question outstanding (or just answered) while the task is `input_required`.
    pub question: Option<TaskQuestion>,
    /// The first answer to [`Self::question`], waiting for the runner.
    pub answer: Option<TaskAnswer>,
    /// Whether the stored result is an approval step's refusal, shown only to a reader who
    /// passes the checks on the snapshot.
    pub approval_refusal: bool,
}

/// One durable task record (`schemas/task-record.v2.json`, `tasks4`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    /// 128-bit base32 task id.
    pub id: String,
    /// Keyed owner digest (HMAC-SHA256 of principal binding) used for constant-isolation lookup.
    pub owner_digest: String,
    /// Serialized owner object (`effectivePrincipal`, `actor`, `issuer`, `clientId`).
    pub owner: Value,
    /// Command name.
    pub command: String,
    /// Validated space the task runs in (#3011).
    pub space: String,
    /// Keyed digests of the creator's reader filter tokens (bound to `id`), recorded once at
    /// creation and checked on every read before decoding or settling the row. Empty when no
    /// reader filter was recorded (fails closed for any caller checked against a reader filter).
    #[serde(default)]
    pub readers: Vec<String>,
    /// Whether the command changes state; determines `TASK_LOST` retryability and suggestion.
    pub mutation: bool,
    /// Lifecycle status.
    pub status: TaskStatus,
    /// A phase name, or AFD's message naming the gate and the command while it asks; never
    /// content.
    pub status_message: Option<String>,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Last update timestamp (epoch ms).
    pub updated_ms: i64,
    /// Retention TTL from `created_ms` (ms).
    pub ttl_ms: u64,
    /// Retention expiry timestamp (`created_ms + ttl_ms`, epoch ms).
    pub expires_ms: i64,
    /// Suggested poll interval (ms).
    pub poll_interval_ms: u64,
    /// Durable cancellation request flag set while unfinished before the runner stops.
    pub cancel_requested: bool,
    /// Runner lease while unfinished (`None` once terminal).
    pub lease: Option<TaskLease>,
    /// Sanitized terminal `CallToolResult` JSON when `status == Completed` (including `TASK_LOST`).
    pub result: Option<Value>,
    /// JSON-RPC error object when `status == Failed`.
    pub error: Option<Value>,
    /// What asking a person in the task keeps ([`TaskInput`]); nothing for a task whose host
    /// does not ask.
    #[serde(default)]
    pub input: TaskInput,
}

impl TaskRecord {
    /// Apply `change` as every backend must, mirroring AFD's `TaskRecord::apply` (`tasks` profile
    /// 1.1): a finished task is unchanged; a question is asked, answered once (by its key, before
    /// it expires, while no cancel was requested) and withdrawn; the handler barrier is passed
    /// once and never after a cancel was requested; a cancel withdraws a question; and a task
    /// that ends clears its question, its answer and its lease, and keeps its input snapshot
    /// until the row goes. A terminal change's `ttl_ms` only narrows the retention.
    /// [`TaskUpdate::Completed`] keeps `unstarted_result` when the task asked and its handler
    /// never started, else `mutation_result` when the command changes state, and ends the task
    /// as cancelled instead when a cancel came before its handler started. A message that names
    /// a command is kept only when it names this task's.
    ///
    /// `now_ms` is the store's clock, read once the backend holds the write lock: an answer is
    /// refused at or after its question's deadline by that clock too, however early AFD stamped
    /// it, so a lock wait never carries a late answer in.
    ///
    /// Returns whether the change applied: `false` for a finished task and for a refused change
    /// (an answer to another or an expired key, a second answer, the barrier after a cancel, a
    /// question or a return to working after a cancel). A [`TaskUpdate::Progress`] whose
    /// message the host does not keep applies and changes nothing.
    pub fn apply(&mut self, change: &TaskUpdate, now_ms: i64) -> bool {
        if self.status.is_terminal() {
            return false;
        }
        let asked = self.input.question.is_some() || self.status == TaskStatus::InputRequired;
        match change {
            TaskUpdate::Progress {
                message,
                names,
                updated_ms,
            } => {
                if let Some(message) = self.own_message(message.as_ref(), names.as_deref()) {
                    self.status_message = Some(message);
                    self.updated_ms = *updated_ms;
                }
            }
            TaskUpdate::InputRequested {
                question,
                status_message,
                names,
                updated_ms,
            } => {
                if self.cancel_requested {
                    return false;
                }
                self.status = TaskStatus::InputRequired;
                self.status_message = self.own_message(status_message.as_ref(), names.as_deref());
                self.updated_ms = *updated_ms;
                self.input.question = Some(TaskQuestion {
                    answered: false,
                    ..question.clone()
                });
                self.input.answer = None;
            }
            TaskUpdate::InputAnswered { answer } => {
                let Some(question) = self.input.question.as_mut() else {
                    return false;
                };
                if self.cancel_requested
                    || question.answered
                    || self.input.answer.is_some()
                    || question.key != answer.key
                    || answer.at_ms >= question.expires_ms
                    || now_ms >= question.expires_ms
                {
                    return false;
                }
                question.answered = true;
                self.input.answer = Some(answer.clone());
            }
            TaskUpdate::Working { updated_ms } => {
                if self.cancel_requested {
                    return false;
                }
                self.resume(*updated_ms);
            }
            TaskUpdate::HandlerStarted { updated_ms } => {
                if self.cancel_requested || self.input.handler_started == Some(true) {
                    return false;
                }
                self.input.handler_started = Some(true);
                self.resume(*updated_ms);
            }
            TaskUpdate::CancelRequested => {
                self.cancel_requested = true;
                if self.status == TaskStatus::InputRequired {
                    self.status = TaskStatus::Working;
                    self.status_message = None;
                    self.input.question = None;
                    self.input.answer = None;
                }
            }
            TaskUpdate::Completed {
                result,
                mutation_result,
                unstarted_result,
                approval_refusal,
                updated_ms,
                ttl_ms,
            } => {
                if self.cancel_requested && self.input.handler_started == Some(false) {
                    self.finish(
                        TaskStatus::Cancelled,
                        None,
                        None,
                        *updated_ms,
                        *ttl_ms,
                        asked,
                    );
                    return true;
                }
                self.input.approval_refusal = *approval_refusal;
                let kept = if self.input.handler_started == Some(false) {
                    unstarted_result
                } else if self.mutation {
                    mutation_result
                } else {
                    result
                };
                let kept = Some(kept.clone());
                self.finish(
                    TaskStatus::Completed,
                    kept,
                    None,
                    *updated_ms,
                    *ttl_ms,
                    asked,
                );
            }
            TaskUpdate::Failed {
                error,
                updated_ms,
                ttl_ms,
            } => {
                let error = Some(error.clone());
                self.finish(TaskStatus::Failed, None, error, *updated_ms, *ttl_ms, asked);
            }
            TaskUpdate::Cancelled { updated_ms, ttl_ms } => {
                self.finish(
                    TaskStatus::Cancelled,
                    None,
                    None,
                    *updated_ms,
                    *ttl_ms,
                    asked,
                );
            }
        }
        true
    }

    /// `message` as this task keeps it: a message that `names` a command only when it names this
    /// task's.
    fn own_message(&self, message: Option<&String>, names: Option<&str>) -> Option<String> {
        let message = message?;
        names
            .is_none_or(|named| named == self.command)
            .then(|| message.clone())
    }

    /// Back to `working`, with no message, question or answer.
    fn resume(&mut self, updated_ms: i64) {
        self.status = TaskStatus::Working;
        self.status_message = None;
        self.input.question = None;
        self.input.answer = None;
        self.updated_ms = updated_ms;
    }

    /// End the task as `status`, its retention narrowed to `ttl_ms` when given.
    fn finish(
        &mut self,
        status: TaskStatus,
        result: Option<Value>,
        error: Option<Value>,
        updated_ms: i64,
        ttl_ms: Option<u64>,
        asked: bool,
    ) {
        self.status = status;
        self.result = result;
        self.error = error;
        if asked {
            self.status_message = None;
        }
        self.input.question = None;
        self.input.answer = None;
        self.updated_ms = updated_ms;
        self.lease = None;
        if let Some(ttl_ms) = ttl_ms {
            let narrowed = ttl_ms.clamp(1, i64::MAX as u64).min(self.ttl_ms);
            self.ttl_ms = narrowed;
            self.expires_ms = self
                .created_ms
                .saturating_add(i64::try_from(narrowed).unwrap_or(i64::MAX));
        }
    }
}

/// Canonical `TASK_LOST` `CallToolResult` JSON stored when a working task's lease runs out: AFD's
/// `failure_result` of the host's `task_lost` error, which the host's tests compare it with
/// (`src/shared/tasks/tests.rs`), since `umbel-store` cannot call `afd`.
///
/// The task finishes with `status = TaskStatus::Completed`, `result = Some(task_lost_result(mutation))`,
/// `error = None`, and `retryable = !mutation`.
#[must_use]
pub fn task_lost_result(mutation: bool) -> Value {
    let suggestion = if mutation {
        "The command may have made part of its change before its process stopped: check its effect, then start it again if it is still needed."
    } else {
        "Start the task again."
    };
    let structured = json!({
        "success": false,
        "error": {
            "code": TASK_LOST_CODE,
            "message": "The task stopped: the process running it ended before it finished",
            "suggestion": suggestion,
            "retryable": !mutation,
        }
    });
    let text = serde_json::to_string(&structured).unwrap_or_default();
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true,
        "resultType": "complete",
        "structuredContent": structured,
    })
}

/// Update applied to an existing unfinished task by [`TaskStore::update`], mirroring AFD's
/// `TaskChange` without coupling `umbel-store` to `afd`; [`TaskRecord::apply`] says what each
/// does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskUpdate {
    /// Update the task's phase name (`statusMessage`) and `updated_ms`.
    Progress {
        /// Validated phase name or waiting message, or `None` for a message the host does not
        /// keep: the row is left as it is, and the write still purges.
        message: Option<String>,
        /// The command `message` names, if it names one: the message is kept only when that is
        /// the task's own command.
        names: Option<String>,
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// Ask a person: `input_required`, with `question` outstanding and `status_message`.
    /// Refused once a cancel was requested.
    InputRequested {
        /// The question (its `answered` is ignored: a new question is unanswered).
        question: TaskQuestion,
        /// AFD's message naming the gate and the command, when the host keeps it.
        status_message: Option<String>,
        /// The command `status_message` names: the message is kept only when that is the task's
        /// own command.
        names: Option<String>,
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// The first answer to the outstanding question, recorded atomically: refused when no
    /// question is outstanding, it was answered, its key differs, it expired by `answer.at_ms`
    /// or by the store's clock under the write lock, or a cancel was requested.
    InputAnswered {
        /// The answer.
        answer: TaskAnswer,
    },
    /// Back to `working` after the runner took an answer. Refused once a cancel was requested.
    Working {
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// The barrier the runner passes before it starts the command's handler, once, atomically
    /// against [`TaskUpdate::CancelRequested`]: refused once a cancel was requested.
    HandlerStarted {
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// Durably mark `cancel_requested = true`, withdrawing any outstanding question (an
    /// `input_required` task is `working` again).
    CancelRequested,
    /// Transition to `Completed` with a sanitized `CallToolResult` payload, clearing the lease.
    /// The store keeps `unstarted_result` when the task asked and its handler never started
    /// (`handler_started == Some(false)`), else `mutation_result` when the task's command
    /// changes state and `result` otherwise, chosen inside the write that finishes the task (a
    /// notice's suggestion and retryability depend on it).
    Completed {
        /// Sanitized `CallToolResult` JSON object, for a command that changes nothing.
        result: Value,
        /// The same result as kept for a command that changes state.
        mutation_result: Value,
        /// The same result as kept when the handler never started: it says the command did not
        /// run.
        unstarted_result: Value,
        /// Whether the result is an approval step's refusal ([`TaskInput::approval_refusal`]).
        approval_refusal: bool,
        /// Timestamp (epoch ms).
        updated_ms: i64,
        /// Optional tightened retention TTL from `created_ms` (ms).
        ttl_ms: Option<u64>,
    },
    /// Transition to `Failed` with a protocol/internal error JSON object, clearing the lease.
    Failed {
        /// Error JSON object.
        error: Value,
        /// Timestamp (epoch ms).
        updated_ms: i64,
        /// Optional tightened retention TTL from `created_ms` (ms).
        ttl_ms: Option<u64>,
    },
    /// Transition to `Cancelled` with no result or error, clearing the lease.
    Cancelled {
        /// Timestamp (epoch ms).
        updated_ms: i64,
        /// Optional tightened retention TTL from `created_ms` (ms).
        ttl_ms: Option<u64>,
    },
}

/// Capacity bounds enforced atomically during [`TaskStore::create`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskLimits {
    /// Maximum tasks per owner (working + finished).
    pub max_per_owner: u64,
    /// Maximum tasks across all owners.
    pub max_total: u64,
}

/// How [`TaskStore::heartbeat`] renews a lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskRenewal {
    /// How long a renewed lease lasts from `now_ms`.
    pub lease_ms: i64,
    /// Renew only when less than this is left of the lease, so a runner checking every second
    /// writes about once a second whatever its check interval.
    pub below_ms: i64,
}

/// Result of [`TaskStore::create`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskCreateOutcome {
    /// Record persisted durably.
    Created,
    /// The owner's cap is reached by working tasks (no finished task of the owner could be
    /// evicted).
    OwnerLimitReached,
    /// The store-wide cap is reached by working tasks (no finished task could be evicted).
    TotalLimitReached,
}

/// The clock a task store reads, in epoch milliseconds: the host's, so that tests drive leases
/// and expiry on one injected clock. A store reads it at the moment a decision needs it (after
/// a row is read, once a transaction holds the lock), never once for a whole call.
pub type TaskClock<'a> = &'a (dyn Fn() -> i64 + Sync);

/// Predicate deciding whether a caller may see a task from its recorded space and reader-filter
/// digests, run before the row's result is decoded or any write is made (#3011, epic #2497).
pub type TaskAccessCheck<'a> = &'a dyn Fn(&str, &[String]) -> bool;

/// Host-state durable task store trait (phase 6 section 3.1, 5.3).
///
/// Every lookup finds a row by its id **and** its owner digest, so another owner's task answers
/// exactly as an unknown id does. A finished task is never changed again; an unfinished task
/// (`working` or `input_required`) whose lease ran out is finished, once and atomically, as
/// `TASK_LOST` ([`task_lost_result`]) by whichever call reads it first, with its retention
/// tightened to at most `elapsed + DEFAULT_TASK_RETENTION_MS` and never past its initial
/// `ttl_ms`, and its question and answer cleared. Every write purges the rows
/// whose retention has ended.
///
/// A backend that returns `true` from [`TaskStore::keeps_input`] keeps every field of
/// [`TaskRecord::input`] where every process sharing it reads them, and applies each
/// [`TaskUpdate`] as [`TaskRecord::apply`] does, atomically: two answers to one question record
/// one, an answer is refused once the store's clock under the write lock passes its deadline,
/// and [`TaskUpdate::HandlerStarted`] and [`TaskUpdate::CancelRequested`] are ordered, so the
/// handler never starts after a cancel was recorded (AFD's `tasks` profile 1.1, which the host's
/// adapter then claims for it).
///
/// A backend that keeps the default `false` (a `tasks` 1.0 store, as `PgTaskStore` is) holds
/// [`TaskInput::default`] on every record, refuses a new task that carries input, refuses
/// [`TaskUpdate::InputRequested`], [`TaskUpdate::InputAnswered`], [`TaskUpdate::Working`] and
/// [`TaskUpdate::HandlerStarted`] (a host on it never sends them), keeps a
/// [`TaskUpdate::Progress`] message that names a command only when it names the task's own, and
/// keeps `result` or `mutation_result` of a [`TaskUpdate::Completed`]: no record of its says the
/// handler had not started, and AFD marks no approval refusal for a host that does not ask.
pub trait TaskStore: Send + Sync {
    /// Whether this backend keeps a gated task's input with the duties above, so the host may
    /// ask a person in a task and advertise AFD's `tasks` 1.1.
    ///
    /// The default is `false`: a backend written before those duties existed, or one that does
    /// not take them on, stays a `tasks` 1.0 store, and the host advertises 1.0 and refuses to
    /// register a gated command for tasks. A backend opts in by returning `true` once it keeps
    /// input as described.
    ///
    /// This method alone leaves a 1.0 backend's behaviour unchanged, but the trait's types
    /// changed with it (D231): [`TaskRecord`] gained `input`; [`TaskUpdate`] gained four
    /// variants, `Progress` and `InputRequested` a `names` field, and `Completed`
    /// `unstarted_result` and `approval_refusal`. A backend written against the earlier types
    /// needs a source change, the one the paragraph above describes. `STORE_TRAITS_VERSION`
    /// stays 4: Umbel adds to the traits under the current number while that version's work is
    /// open (the records host specification's A3; phase 6's step order) and bumps it when a
    /// specification says so. Whether the suite version that adds the input cases bumps it is
    /// the owner's decision (STATUS.md's phase 5 follow-ups).
    fn keeps_input(&self) -> bool {
        false
    }

    /// Durably create `record` (status `Working`, its lease set, no question, answer or refusal
    /// yet; its `input.handler_started` and `input.snapshot` kept as given), committed before
    /// it returns.
    /// First purges rows whose retention ended by `record.created_ms`; then, once the write lock
    /// is held, reads `clock` and, at either limit, finishes expired-lease working tasks as
    /// `TASK_LOST` (so dead processes hold no slots, #3011) and evicts the oldest finished task:
    /// the owner's own for the owner's limit, the largest holder's for the total. "Oldest" is the
    /// least `updated_ms`, a tie going to the least task id; among owners holding as many finished
    /// tasks, the least owner digest is the largest holder. An evicted
    /// row goes as a purged row does, its input with it. A create refused at a limit commits
    /// nothing: not its purge, the leases it settled or a row it evicted for the other limit.
    ///
    /// # Errors
    /// [`super::StateError::Conflict`] when the id is already in use (a broken random source);
    /// otherwise [`super::StateError`].
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome>;

    /// Read-only lookup of the space recorded on task `id` for `owner_digest`, without decoding
    /// `result`/`error`, purging, or settling a dead lease (#3011).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>>;

    /// Look up task `id` owned by `owner_digest`.
    ///
    /// When `access_allowed` is `Some(predicate)`, the backend **must** check
    /// `predicate(space, readers)` on the row's recorded `space` and `readers` **before**
    /// decoding `result`/`error`, purging, or settling a dead lease; if `predicate` returns
    /// `false`, return `Ok(None)` immediately with no write or lock wait so a caller who lost
    /// access to the space or a reader token cannot distinguish the task from an unknown id
    /// (#3011, epic #2497).
    ///
    /// Reads `clock` after the row is read: a row whose retention has ended is purged (with every
    /// other such row) and answers `None`; a working task whose lease ran out is settled as
    /// `TASK_LOST` and read again. The row is returned only if `clock`, read once more, still
    /// finds it within its retention.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>>;

    /// Apply `change` to the unfinished task `id` owned by `owner_digest`, atomically, as
    /// [`TaskRecord::apply`] does with `clock` read once the write lock is held; then, when the
    /// task is found, purge what has gone by `clock`, even when the change is refused because the
    /// task has finished.
    ///
    /// Returns whether the change applied: `false` for an unknown id, another owner's task, a
    /// finished task or a change [`TaskRecord::apply`] refuses. A terminal task is never
    /// modified. A terminal change's `ttl_ms` only ever narrows the task's retention.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool>;

    /// Renew `process`'s lease on unfinished task `id` to `now_ms + renewal.lease_ms`, when the
    /// lease is still live at `now_ms` and less than `renewal.below_ms` of it is left.
    ///
    /// Returns `Ok(true)` if the lease was renewed, `Ok(false)` otherwise (not working, another
    /// process's, already expired, or not yet due).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool>;

    /// Purge expired tasks at `now_ms`, returning how many rows were removed.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn purge_expired(&self, now_ms: i64) -> StateResult<u64>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_lost_result_preserves_mutation_retryability() {
        let non_mut = task_lost_result(false);
        assert_eq!(non_mut["isError"], true);
        assert_eq!(non_mut["structuredContent"]["success"], false);
        assert_eq!(
            non_mut["structuredContent"]["error"]["code"],
            TASK_LOST_CODE
        );
        assert_eq!(non_mut["structuredContent"]["error"]["retryable"], true);

        let mutating = task_lost_result(true);
        assert_eq!(mutating["structuredContent"]["error"]["retryable"], false);
        assert!(
            mutating["structuredContent"]["error"]["suggestion"]
                .as_str()
                .unwrap()
                .contains("check its effect")
        );
    }
}

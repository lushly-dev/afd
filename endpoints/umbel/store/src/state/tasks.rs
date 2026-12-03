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

/// Task lifecycle state (`task-record.v1.json`).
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

/// One durable task record (`schemas/task-record.v1.json`, `tasks3`).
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
    /// Phase name only, never content.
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
    /// Durable cancellation request flag set while working before the runner stops.
    pub cancel_requested: bool,
    /// Runner lease while working (`None` once terminal).
    pub lease: Option<TaskLease>,
    /// Sanitized terminal `CallToolResult` JSON when `status == Completed` (including `TASK_LOST`).
    pub result: Option<Value>,
    /// JSON-RPC error object when `status == Failed`.
    pub error: Option<Value>,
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

/// Update applied to an existing working task by [`TaskStore::update`], mirroring AFD's
/// `TaskChange` without coupling `umbel-store` to `afd`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskUpdate {
    /// Update the task's phase name (`statusMessage`) and `updated_ms`.
    Progress {
        /// Validated phase name, or `None` for a message the host does not keep (not a phase
        /// name): the row is left as it is, and the write still purges.
        message: Option<String>,
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// Durably mark `cancel_requested = true` while keeping `status == Working`.
    CancelRequested,
    /// Transition to `Completed` with a sanitized `CallToolResult` payload, clearing the lease.
    /// The store keeps `mutation_result` when the task's command changes state and `result`
    /// otherwise, chosen inside the write that finishes the task (a notice's suggestion and
    /// retryability depend on it).
    Completed {
        /// Sanitized `CallToolResult` JSON object, for a command that changes nothing.
        result: Value,
        /// The same result as kept for a command that changes state.
        mutation_result: Value,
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
/// exactly as an unknown id does. A finished task is never changed again; a working task whose
/// lease ran out is finished, once and atomically, as `TASK_LOST` ([`task_lost_result`]) by
/// whichever call reads it first, with its retention tightened to at most
/// `elapsed + DEFAULT_TASK_RETENTION_MS` and never past its initial `ttl_ms`. Every write purges
/// the rows whose retention has ended.
pub trait TaskStore: Send + Sync {
    /// Durably create `record` (status `Working`, its lease set), committed before it returns.
    /// First purges rows whose retention ended by `record.created_ms`; then, once the write lock
    /// is held, reads `clock` and, at either limit, finishes expired-lease working tasks as
    /// `TASK_LOST` (so dead processes hold no slots, #3011) and evicts the oldest finished task:
    /// the owner's own for the owner's limit, the largest holder's for the total.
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

    /// Apply `change` to working task `id` owned by `owner_digest`, then purge what has gone by
    /// `clock` (embedded SQLite reads `clock` once the store is open before taking the write lock;
    /// PostgreSQL samples its clock inside the write transaction).
    ///
    /// Returns whether a working task was found. A terminal task is never modified.
    /// [`TaskUpdate::CancelRequested`] sets `cancel_requested = true` while keeping
    /// `status == Working`. A terminal change's `ttl_ms` only ever narrows the task's retention.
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

    /// Renew `process`'s lease on working task `id` to `now_ms + renewal.lease_ms`, when the lease
    /// is still live at `now_ms` and less than `renewal.below_ms` of it is left.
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

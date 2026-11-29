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

/// One durable task record (`schemas/task-record.v1.json`, `tasks2`).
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

/// Canonical `TASK_LOST` `CallToolResult` JSON stored when a working task's lease runs out
/// (matching `endpoints/umbel/src/shared/tasks.rs::finish_lost`).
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
        "structuredContent": structured,
    })
}

/// Update applied to an existing working task by [`TaskStore::update`], mirroring AFD's
/// `TaskChange` without coupling `umbel-store` to `afd`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskUpdate {
    /// Update the task's phase name (`statusMessage`) and `updated_ms`.
    Progress {
        /// Validated phase name.
        message: String,
        /// Timestamp (epoch ms).
        updated_ms: i64,
    },
    /// Durably mark `cancel_requested = true` while keeping `status == Working`.
    CancelRequested,
    /// Transition to `Completed` with a sanitized `CallToolResult` payload, clearing the lease.
    Completed {
        /// Sanitized `CallToolResult` JSON object.
        result: Value,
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

/// Result of [`TaskStore::create`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskCreateOutcome {
    /// Record persisted durably.
    Created,
    /// Owner's active-task cap reached (no finished task could be evicted).
    OwnerLimitReached,
    /// Store-wide active-task cap reached.
    TotalLimitReached,
}

/// Host-state durable task store trait (phase 6 section 3.1, 5.3).
pub trait TaskStore: Send + Sync {
    /// Durably create `record` at `now_ms`, first purging expired rows and settling expired-lease
    /// working tasks as `Completed` with [`task_lost_result`] (so dead processes hold no slots,
    /// #3011), and evicting oldest finished rows if needed within `limits`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        now_ms: i64,
    ) -> StateResult<TaskCreateOutcome>;

    /// Read-only lookup of the space recorded on task `id` for `owner_digest`, without decoding
    /// `result`/`error`, purging, or settling a dead lease (#3011).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>>;

    /// Look up task `id` owned by `owner_digest` at `now_ms`.
    ///
    /// When `space_allowed` is `Some(predicate)`, the backend **must** check `predicate(space)` on
    /// the row's recorded space **before** decoding `result`/`error`, purging, or settling a dead
    /// lease; if `predicate` returns `false`, return `Ok(None)` immediately with no write or lock
    /// wait so a caller who lost access to the space cannot distinguish the task from an unknown
    /// id (#3011).
    ///
    /// Returns `None` for an unknown id, another owner's task, a disallowed space, or an expired
    /// task (`now_ms >= expires_ms`). If a working task's lease expired (`lease.until_ms <= now_ms`),
    /// settles it atomically as `TaskStatus::Completed` with [`task_lost_result`] (respecting
    /// `record.mutation` for `retryable` and `suggestion`), clearing its lease and tightening its
    /// retention to at most `elapsed + DEFAULT_TASK_RETENTION_MS`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        now_ms: i64,
        space_allowed: Option<&dyn Fn(&str) -> bool>,
    ) -> StateResult<Option<TaskRecord>>;

    /// Apply `change` to working task `id` owned by `owner_digest`.
    ///
    /// A terminal task is never modified (`Ok(None)`). [`TaskUpdate::CancelRequested`] sets
    /// `cancel_requested = true` while keeping `status == Working`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        now_ms: i64,
    ) -> StateResult<Option<TaskRecord>>;

    /// Renew `process`'s lease on working task `id` until `lease_until_ms` at `now_ms`.
    ///
    /// Returns `Ok(true)` if the lease was renewed, `Ok(false)` if the task is no longer working
    /// or its lease was lost/expired.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        lease_until_ms: i64,
        now_ms: i64,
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

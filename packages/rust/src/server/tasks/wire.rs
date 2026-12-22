//! Wire-format conversions, task ID generation, and standard task error/result builders
//! (`spec/tasks.md`; SEP-2663).

use std::collections::HashMap;

use rmcp::model::{
    CallToolResponse, ClientCapabilities, DetailedTask, InputRequests, ServerCapabilities, Task,
    TaskPayload, TaskStatus, TASKS_EXTENSION_ID,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Map, Value};

use super::runtime::Stage;
use super::{TaskChange, TaskRecord, TaskState};
use crate::server::{confirmations, router};
use crate::{error_codes, failure, CommandError, CommandResult};

/// The answer to a task that is not the caller's, has expired, or does not exist: one answer
/// for all, so an id reveals nothing (SEP-2663: `-32602` for an invalid or unknown task id).
pub(super) fn task_not_found() -> ErrorData {
    ErrorData::invalid_params("Task not found", None)
}

/// JSON-RPC `-32600` (`UNSUPPORTED_OPTION`) when a `tasks` 1.0 process receives a valid
/// `tasks/update` answer to an outstanding question from a shared store (`spec/tasks.md`).
pub(super) fn task_input_disabled() -> ErrorData {
    ErrorData::invalid_request(
        "This server process does not accept task input responses (tasks 1.0)",
        Some(json!({
            "code": error_codes::UNSUPPORTED_OPTION,
            "suggestion": "The answer was not recorded and the question remains outstanding. Route tasks/update to a server process configured for tasks 1.1, or enable TaskOptions::with_allow_input consistently across every process sharing this TaskStore.",
            "retryable": false,
        })),
    )
}

/// A generic internal error that names no one and nothing.
pub(super) fn internal() -> ErrorData {
    ErrorData::internal_error("Internal error", None)
}

/// The JSON-RPC error object of a task that failed inside the server.
pub(super) fn internal_error_object() -> Map<String, Value> {
    let mut error = Map::new();
    error.insert("code".into(), json!(-32603));
    error.insert("message".into(), json!("Internal error"));
    error
}

/// JSON-RPC `-32021`, naming the Tasks extension (SEP-2663).
pub(crate) fn missing_capability() -> ErrorData {
    ErrorData::missing_required_client_capability(
        ClientCapabilities::builder().enable_tasks().build(),
    )
}

/// Whether this request may get a task: an MCP 2026-07-28 request whose own `_meta` client
/// capabilities declare the extension. A 2025 request never does, whatever its session declared
/// (SEP-2663, "Backward Compatibility").
pub(crate) fn declares_tasks(context: &RequestContext<RoleServer>) -> bool {
    confirmations::is_modern(context)
        && context
            .meta
            .client_capabilities()
            .is_some_and(|capabilities| capabilities.supports_tasks())
}

/// Remove the Tasks extension from `capabilities`.
pub(crate) fn without_tasks(capabilities: &mut ServerCapabilities) {
    if let Some(extensions) = capabilities.extensions.as_mut() {
        extensions.remove(TASKS_EXTENSION_ID);
        if extensions.is_empty() {
            capabilities.extensions = None;
        }
    }
}

/// A context hook's refusal of a `tasks/*` request, as a JSON-RPC error: only the fields a
/// client can act on (the hook's refusal already has no `details`).
pub(super) fn hook_refusal(error: CommandError) -> ErrorData {
    let mut data = Map::new();
    data.insert("code".into(), json!(error.code));
    if let Some(suggestion) = &error.suggestion {
        data.insert("suggestion".into(), json!(suggestion));
    }
    ErrorData::invalid_request(error.message, Some(Value::Object(data)))
}

/// One answer for every limit (the owner's, the store's, the process's running tasks), so the
/// answer says no more than that a limit was reached.
pub(super) fn task_limit() -> CommandError {
    CommandError::new(
        error_codes::RATE_LIMITED,
        "The task could not start: a task limit was reached, so nothing ran",
    )
    .with_suggestion("Wait for one of your tasks to finish or expire, then call again.")
    .with_retryable(true)
    .with_recovery(crate::errors::Recovery::engine_retry(None))
}

/// The refusal of a `required` command on a server that cannot tell its HTTP callers apart: it
/// cannot run inline, and no task is created without an owner that tells callers apart.
pub(crate) fn unidentified_callers(command: &str) -> CommandError {
    CommandError::new(
        error_codes::UNAUTHORIZED,
        format!(
            "Command '{}' runs only as a task, and this server cannot tell its callers apart, so it starts no task",
            crate::commands::truncate_name(command)
        ),
    )
    .with_suggestion(
        "Nothing ran. The server's operator must configure authorization, or declare that the server's context hook identifies every caller; calling again will not help until then.",
    )
    .with_retryable(false)
    .with_recovery(crate::errors::Recovery::external())
}

// ═══════════════════════════════════════════════════════════════════════════════
// IDS AND THE WIRE
// ═══════════════════════════════════════════════════════════════════════════════

const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
/// 128 bits in unpadded base32.
const ID_LENGTH: usize = 26;

/// A task id: 128 bits from the OS random source, unpadded lowercase base32 (RFC 4648).
pub(super) fn new_task_id() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)?;
    let mut id = String::with_capacity(ID_LENGTH);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            id.push(BASE32[((buffer >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        id.push(BASE32[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    Ok(id)
}

/// Whether `id` could be a task id this server issued; anything else is unknown without asking
/// the store.
pub(super) fn is_task_id(id: &str) -> bool {
    id.len() == ID_LENGTH && id.bytes().all(|byte| BASE32.contains(&byte))
}

/// Milliseconds since the epoch as ISO 8601 with milliseconds, in UTC.
fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The extension's `Task` of a record.
pub(super) fn wire_task(record: &TaskRecord) -> Task {
    let status = match record.status {
        TaskState::Working => TaskStatus::Working,
        TaskState::InputRequired => TaskStatus::InputRequired,
        TaskState::Completed => TaskStatus::Completed,
        TaskState::Failed => TaskStatus::Failed,
        TaskState::Cancelled => TaskStatus::Cancelled,
    };
    let mut task = Task::new(
        record.id.clone(),
        status,
        iso(record.created_at),
        iso(record.last_updated_at),
    )
    .with_ttl_ms(record.ttl_ms)
    .with_poll_interval_ms(record.poll_interval_ms);
    if let Some(message) = &record.status_message {
        task = task.with_status_message(message.clone());
    }
    task
}

/// The extension's `DetailedTask` of a record.
pub(super) fn detailed(record: &TaskRecord) -> DetailedTask {
    let payload = match record.status {
        TaskState::Working => TaskPayload::Working,
        TaskState::InputRequired => {
            let mut input_requests = InputRequests::new();
            if let Some(pending) = &record.pending_input {
                if let Ok(req_val) = serde_json::to_value(&pending.request) {
                    if let Ok(req) = serde_json::from_value(req_val) {
                        input_requests.insert(pending.key.clone(), req);
                    }
                }
            }
            TaskPayload::InputRequired { input_requests }
        }
        TaskState::Completed => TaskPayload::Completed {
            result: record.result.clone().unwrap_or_default(),
        },
        TaskState::Failed => TaskPayload::Failed {
            error: record.error.clone().unwrap_or_else(internal_error_object),
        },
        TaskState::Cancelled => TaskPayload::Cancelled,
    };
    DetailedTask::new(wire_task(record), payload)
}

// ═══════════════════════════════════════════════════════════════════════════════
// TERMINAL ERRORS & COMPLETION SHAPES
// ═══════════════════════════════════════════════════════════════════════════════

/// `TIMEOUT` when a task's `maxRunMs` execution run budget elapses while it is working. Retryable
/// unless the command is a mutation whose handler started: it may then have made part of its
/// change.
pub(super) fn run_timeout(stage: Stage, mutation: bool) -> CommandError {
    let (message, suggestion) = match (stage, mutation) {
        (Stage::NotStarted, _) => (
            "The task did not start: its execution run budget elapsed",
            "Nothing ran. Start the task again.",
        ),
        (Stage::Running | Stage::Finished, false) => (
            "The task stopped because its execution run budget elapsed",
            "Start the task again, or increase the server's maxRunMs for longer jobs.",
        ),
        (Stage::Running | Stage::Finished, true) => (
            "The task stopped because its execution run budget elapsed",
            "The command may have made part of its change before it stopped: check its effect, then start it again if it is still needed.",
        ),
    };
    let recovery = if stage == Stage::NotStarted {
        crate::errors::Recovery::retry(None).expect("a retry without a delay is valid")
    } else {
        crate::errors::Recovery::external()
    };
    CommandError::new(error_codes::TIMEOUT, message)
        .with_suggestion(suggestion)
        .with_retryable(stage == Stage::NotStarted || !mutation)
        .with_recovery(recovery)
}

/// `TASK_TOKEN_EXPIRED` (`spec/error-codes.md`). Retryable as it is unless the command is a
/// mutation whose handler started: it may then have made its change, in part or in full.
pub(super) fn token_expired(stage: Stage, mutation: bool) -> CommandError {
    let (message, suggestion) = match (stage, mutation) {
        (Stage::NotStarted, _) => (
            "The task did not start: the access token that started it had expired",
            "Nothing ran. Obtain a new access token and start the task again.",
        ),
        (Stage::Running, false) => (
            "The task stopped because the access token that started it expired",
            "Obtain a new access token and start the task again.",
        ),
        (Stage::Running, true) => (
            "The task stopped because the access token that started it expired",
            "The command may have made part of its change before it stopped: check its effect, then start it again with a new access token if it is still needed.",
        ),
        (Stage::Finished, false) => (
            "The task finished after the access token that started it expired, so its result is not delivered",
            "Obtain a new access token and start the task again.",
        ),
        (Stage::Finished, true) => (
            "The task finished after the access token that started it expired, so its result is not delivered",
            "The command ran to the end and made its change: check its effect before starting it again with a new access token.",
        ),
    };
    CommandError::new(error_codes::TASK_TOKEN_EXPIRED, message)
        .with_suggestion(suggestion)
        .with_retryable(stage == Stage::NotStarted || !mutation)
        .with_recovery(crate::errors::Recovery::external())
}

/// The change that completes a task with `result`, as an inline call would return it: a result
/// larger than `limit` bytes is replaced by a failure that says the command ran.
pub(super) fn completion(
    result: &CommandResult<Value>,
    limit: usize,
    at: i64,
    ttl_ms: Option<u64>,
    approval_refusal: bool,
) -> TaskChange {
    let Some(kept) = call_tool_result(result) else {
        return TaskChange::Failed {
            error: internal_error_object(),
            at,
            ttl_ms,
        };
    };
    let size = serde_json::to_vec(&kept).map_or(usize::MAX, |bytes| bytes.len());
    if size <= limit {
        return if approval_refusal {
            TaskChange::CompletedApprovalRefusal {
                result: kept,
                at,
                ttl_ms,
            }
        } else {
            TaskChange::Completed {
                result: kept,
                at,
                ttl_ms,
            }
        };
    }
    let too_large = CommandError::new(
        error_codes::INTERNAL_ERROR,
        "The command ran, but its result is larger than this server keeps for a task",
    )
    .with_suggestion(
        "The command ran: check its effect before running it again. For a read, ask for less (narrow the request or set an output budget).",
    )
    .with_details(HashMap::from([
        ("limitBytes".to_owned(), json!(limit)),
        ("actualBytes".to_owned(), json!(size)),
    ]))
    .with_retryable(false);
    match call_tool_result(&failure(too_large)) {
        Some(result) => TaskChange::Completed { result, at, ttl_ms },
        None => TaskChange::Failed {
            error: internal_error_object(),
            at,
            ttl_ms,
        },
    }
}

/// The `CallToolResult` an inline call returns for `result`, as a JSON object.
pub(super) fn call_tool_result(result: &CommandResult<Value>) -> Option<Map<String, Value>> {
    match router::tool_result(result, !result.success) {
        Ok(CallToolResponse::Complete(call)) => match serde_json::to_value(call) {
            Ok(Value::Object(object)) => Some(object),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_128_random_bits_in_base32() {
        let first = new_task_id().unwrap();
        let second = new_task_id().unwrap();
        assert_eq!(first.len(), ID_LENGTH);
        assert!(is_task_id(&first));
        assert_ne!(first, second);
        // The last character carries 3 bits: 128 = 25 × 5 + 3.
        let last = first.as_bytes()[ID_LENGTH - 1];
        let value = BASE32.iter().position(|&c| c == last).unwrap();
        assert_eq!(value & 0b11, 0);
    }

    #[test]
    fn malformed_ids_are_not_task_ids() {
        assert!(!is_task_id(""));
        assert!(!is_task_id("ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
        assert!(!is_task_id("abcdefghijklmnopqrstuvwxy1"));
        assert!(!is_task_id(&"a".repeat(27)));
    }

    #[test]
    fn run_timeout_is_retryable_unless_a_mutation_may_have_run() {
        for (stage, mutation, retryable) in [
            (Stage::NotStarted, true, true),
            (Stage::NotStarted, false, true),
            (Stage::Running, false, true),
            (Stage::Running, true, false),
            (Stage::Finished, false, true),
            (Stage::Finished, true, false),
        ] {
            let error = run_timeout(stage, mutation);
            assert_eq!(error.code, error_codes::TIMEOUT);
            assert_eq!(error.retryable, Some(retryable), "{stage:?} {mutation}");
        }
    }

    #[test]
    fn token_expiry_is_retryable_unless_a_mutation_may_have_run() {
        for (stage, mutation, retryable) in [
            (Stage::NotStarted, true, true),
            (Stage::NotStarted, false, true),
            (Stage::Running, false, true),
            (Stage::Running, true, false),
            (Stage::Finished, false, true),
            (Stage::Finished, true, false),
        ] {
            let error = token_expired(stage, mutation);
            assert_eq!(error.code, error_codes::TASK_TOKEN_EXPIRED);
            assert_eq!(error.retryable, Some(retryable), "{stage:?} {mutation}");
        }
    }

    #[test]
    fn iso_timestamps_have_milliseconds() {
        assert_eq!(iso(1_793_016_000_123), "2026-10-26T12:00:00.123Z");
    }
}

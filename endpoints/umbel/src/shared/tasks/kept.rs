//! What a task record keeps (`task-record.v2`): a status message only when it is a phase name or
//! AFD's waiting message for the task's own command, and a completed result in the host's words,
//! never content, an oversized result or a failure's own words, with a fixed gate reason for a
//! failure before the handler started.

use afd::CommandError;
use serde_json::{Map, Value, json};

use super::{MAX_RESULT_BYTES, TASK_LOST};
use crate::middleware::TRUST_KEY;

/// The longest phase name a task's `statusMessage` holds (`task-record.v2`).
const MAX_PHASE_CHARS: usize = 64;
/// The longest command name AFD's waiting message may quote (`task-record.v2`).
const MAX_COMMAND_CHARS: usize = 128;

/// Whether `message` is a phase name (`task-record.v2`'s `statusMessage`): anything else but
/// AFD's waiting message ([`waiting_for`]), a count or a document's title, is never kept.
fn is_phase(message: &str) -> bool {
    let mut bytes = message.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && message.len() <= MAX_PHASE_CHARS
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// AFD's wording when a task asks a person (`TaskChange::InputRequested`): a confirmation or an
/// approval.
pub(super) const ASKING: &[&str] = &["Waiting for confirmation of '", "Waiting for approval of '"];
/// AFD's wording while a relay waits for a decision (`TaskChange::Progress`).
pub(super) const DECIDING: &[&str] = &["Waiting for decision on '"];

/// The command `message` names when it is one of AFD's messages in `wording` for a task that
/// asks (`spec/tasks.md`): the gate and a command name, never the input (`task-record.v2`'s
/// `statusMessage`). The store keeps it only when the name is the task's own command.
pub(super) fn waiting_for<'m>(message: &'m str, wording: &[&str]) -> Option<&'m str> {
    wording
        .iter()
        .find_map(|prefix| message.strip_prefix(prefix))
        .and_then(|rest| rest.strip_suffix('\''))
        .filter(|command| {
            command.len() <= MAX_COMMAND_CHARS
                && command.split('-').count() >= 2
                && command.split('-').all(|part| {
                    let mut bytes = part.bytes();
                    matches!(bytes.next(), Some(b'a'..=b'z'))
                        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9'))
                })
        })
}

/// A task's `statusMessage` as the record keeps it, and the command it names: a phase name, or
/// AFD's waiting message in `wording` (the wording of the change that carries it), else nothing.
pub(super) fn kept_message(message: &str, wording: &[&str]) -> (Option<String>, Option<String>) {
    if is_phase(message) {
        return (Some(message.to_owned()), None);
    }
    waiting_for(message, wording).map_or((None, None), |command| {
        (Some(message.to_owned()), Some(command.to_owned()))
    })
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
pub(super) fn task_lost(mutation: bool) -> CommandError {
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

/// The JSON-RPC error a `failed` task holds: only the internal error (`task-record.v2`).
pub(super) fn internal_error_object() -> Map<String, Value> {
    let mut error = Map::new();
    error.insert("code".into(), json!(-32603));
    error.insert("message".into(), json!("Internal error"));
    error
}

/// What a `Completed` change stores: a success as it came, a failure in the host's words
/// ([`failure_as_kept`]), and in place of a result labelled content (or `external`), or one larger
/// than [`MAX_RESULT_BYTES`] as it would be stored, a failure that says the command ran.
pub(super) fn kept_result(result: Map<String, Value>, mutation: bool) -> Map<String, Value> {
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

/// The fixed `details.reason` values AFD gives a refusal before a handler starts (`spec/tasks.md`,
/// `spec/approvals.md`): a task keeps one of these and no other detail. The asking gates'
/// (`unanswered`, `declined`), a confirmation's and an idempotency key's (`input-not-canonical`),
/// `APPROVAL_UNAVAILABLE`'s (`input-changed`, `no-approval-step`, `admission-mismatch`), the
/// up-front approval step's (`input-not-known`, `too-many-approvals`), a relay's
/// (`pending-list`), and a rejected approval token's (`ApprovalRejection`).
const GATE_REASONS: &[&str] = &[
    "unanswered",
    "declined",
    "input-not-canonical",
    "input-changed",
    "no-approval-step",
    "admission-mismatch",
    "input-not-known",
    "too-many-approvals",
    "pending-list",
    "malformed",
    "invalid-signature",
    "expired",
    "command-mismatch",
    "input-mismatch",
    "actor-mismatch",
    "already-used",
    "credentials-mismatch",
];

/// A failure before the handler started as a task keeps it: its code ([`kept_code`]), whether it
/// is retryable, and a fixed gate reason ([`GATE_REASONS`]), in the host's words, which say the
/// command did not run. Nothing the failure supplied is kept besides (a summary or a command's
/// name may come from the input).
fn unstarted_failure(error: &Map<String, Value>) -> CommandError {
    use afd::error_codes::{
        APPROVAL_REQUIRED, APPROVAL_UNAVAILABLE, CONFIRMATION_DECLINED, CONFIRMATION_REQUIRED,
        TIMEOUT,
    };
    let code = kept_code(
        error
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let mut retryable = error
        .get("retryable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let reason = error
        .get("details")
        .and_then(|details| details.get("reason"))
        .and_then(Value::as_str)
        .and_then(|reason| GATE_REASONS.iter().copied().find(|kept| *kept == reason));
    let unanswered = "No one answered in time: start the task again once the person is ready.";
    let declined =
        "Do not run this again without asking the person first: they chose not to go ahead.";
    let (message, suggestion, recovery) = match (code, reason) {
        (CONFIRMATION_REQUIRED, Some("unanswered")) => (
            "The command did not run: no one confirmed it in time".to_owned(),
            unanswered,
            Some(afd::Recovery::external()),
        ),
        (APPROVAL_REQUIRED, Some("unanswered")) => (
            "The command did not run: no one approved it in time".to_owned(),
            unanswered,
            Some(afd::Recovery::external()),
        ),
        (CONFIRMATION_DECLINED, _) => (
            "The command did not run: the person did not confirm it".to_owned(),
            declined,
            Some(afd::Recovery::stop()),
        ),
        (APPROVAL_REQUIRED, Some("declined")) => (
            "The command did not run: the person did not approve it".to_owned(),
            declined,
            Some(afd::Recovery::stop()),
        ),
        (APPROVAL_REQUIRED, _) => (
            "The command did not run: it needs an approval first".to_owned(),
            "Call the command without a task to see the approval it needs, then call it again once the approval is recorded.",
            Some(afd::Recovery::external()),
        ),
        (APPROVAL_UNAVAILABLE, _) => (
            "The command did not run: it needs a person's approval, and this server cannot ask for it".to_owned(),
            "Do not retry: the operator fixes the server's approval setup.",
            Some(afd::Recovery::external()),
        ),
        // AFD's run budget, spent before the handler started (`run_timeout` at `NotStarted`).
        (TIMEOUT, _) => {
            retryable = true;
            (
                "The command did not run: the task's run budget elapsed before it started"
                    .to_owned(),
                "Nothing ran. Start the task again.",
                afd::Recovery::retry(None).ok(),
            )
        }
        _ => (
            format!(
                "The command did not run: it was refused with {code} before it started. A task keeps only the code and whether it is retryable, since the refusal's own words may repeat the call's input"
            ),
            "Call the command without a task to see the refusal in full, then correct the call.",
            None,
        ),
    };
    let mut kept = CommandError::new(code, message)
        .with_suggestion(suggestion)
        .with_retryable(retryable);
    if let Some(recovery) = recovery {
        kept = kept.with_recovery(recovery);
    }
    if let Some(reason) = reason {
        kept = kept.with_details(std::collections::HashMap::from([(
            "reason".to_owned(),
            json!(reason),
        )]));
    }
    kept
}

/// What a `Completed` change stores when the task's handler never started (the store picks it
/// when the record says so): a failure says the command did not run ([`unstarted_failure`]);
/// anything else is kept as [`kept_result`] keeps it for a command that changes nothing.
pub(super) fn unstarted_result(result: Map<String, Value>) -> Map<String, Value> {
    let notice = matches!(
        error_code(&result),
        Some(afd::error_codes::TASK_TOKEN_EXPIRED | TASK_LOST)
    );
    match failed_error(&result) {
        Some(error) if !notice => {
            afd::server::failure_result(unstarted_failure(error)).unwrap_or_default()
        }
        _ => kept_result(result, false),
    }
}

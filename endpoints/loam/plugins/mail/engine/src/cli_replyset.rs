//! The terminal's side of `mail-replyset-send` (steps E3 and F3) and of
//! `mail-replyset-part-send` (the app's amendment, E2): the reply set the
//! person reads before it is sent.

use std::io::Write;

use afd::CommandError;

use crate::PROGRAM;
use crate::cli::{
    DraftSendPrep, Runner, printable, printable_body, proposer_line, refused_by_the_engine,
};

/// Reads the reply-set preview before a terminal send: fills in `revision`
/// only when omitted, refuses non-sendable, incomplete, or stale sets before
/// asking, shows the shared text once, lists every recipient derived from its
/// source message, and marks every reply whose text differs from the shared
/// text (the specification's 10.3 and 12.1).
pub(crate) fn prepare_replyset_send(
    input: &mut serde_json::Value,
    runner: &(dyn Runner + Sync),
    runtime: &tokio::runtime::Runtime,
    err: &mut dyn Write,
) -> std::io::Result<DraftSendPrep> {
    let Some(set_id) = input.get("replyset").and_then(serde_json::Value::as_i64) else {
        return Ok(DraftSendPrep::Ready(Vec::new()));
    };
    if let Some(raw_rev) = input.get("revision")
        && !raw_rev.is_null()
        && raw_rev.as_i64().is_none()
    {
        return Ok(DraftSendPrep::Ready(Vec::new()));
    }
    let mut show_input = serde_json::Map::new();
    show_input.insert("replyset".to_string(), serde_json::json!(set_id));
    if let Some(rev) = input.get("revision").and_then(serde_json::Value::as_i64) {
        show_input.insert("revision".to_string(), serde_json::json!(rev));
    }
    // The set named by `createdAt` alone, so another set under the id is
    // refused before the person is asked, as the part send's preview is
    // (#4453).
    if let Some(made) = input.get("createdAt").and_then(serde_json::Value::as_i64) {
        show_input.insert("createdAt".to_string(), serde_json::json!(made));
    }
    let shown = runtime.block_on(runner.run(
        crate::replysets::SHOW,
        serde_json::Value::Object(show_input),
        true,
        None,
    ));
    let Some(data) = shown.data.filter(|_| shown.success) else {
        if let Some(error) = shown.error {
            // Another set under the id is said as a send's refusal (#4453).
            return Ok(DraftSendPrep::Reject(crate::replysets::for_send(
                error, set_id,
            )));
        }
        writeln!(
            err,
            "{PROGRAM}: reply set {set_id} could not be read; `mail-replyset-show` says why. Nothing was sent."
        )?;
        return Ok(DraftSendPrep::Stop);
    };
    let Some(set) = data.get("replyset") else {
        return Ok(DraftSendPrep::Stop);
    };
    let state = set
        .get("state")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    if state == "unknown" {
        return Ok(refused_by_the_engine(input, set));
    }
    if state != "open" && state != "partial" {
        let error = match state {
            "sending" => CommandError::new(
                "WORK_RUNNING",
                format!("reply set {set_id} is already being sent"),
            )
            .with_retryable(true)
            .with_suggestion("Wait for the send to finish, then check mail-replyset-show."),
            _ => CommandError::new(
                "INVALID_INPUT",
                format!("reply set {set_id} is {state} and cannot be sent"),
            )
            .with_suggestion("Inspect the reply set with mail-replyset-show."),
        };
        return Ok(DraftSendPrep::Reject(error));
    }
    let current_rev = set
        .get("revision")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    if input.get("revision").is_none_or(serde_json::Value::is_null)
        && let Some(obj) = input.as_object_mut()
    {
        obj.insert("revision".to_string(), serde_json::json!(current_rev));
    }
    let replies = set
        .get("replies")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let missing = replies
        .iter()
        .filter(|r| {
            r.pointer("/content/text")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|t| t.trim().is_empty())
        })
        .count();
    if missing > 0 {
        let phrase = if missing == 1 {
            "1 reply has no text".to_string()
        } else {
            format!("{missing} replies have no text")
        };
        return Ok(DraftSendPrep::Reject(
            CommandError::new(
                "REPLYSET_INCOMPLETE",
                format!("reply set {set_id} is not complete: {phrase}"),
            )
            .with_retryable(false)
            .with_suggestion(
                "Write every reply with mail-replyset-next or mail-replyset-update before sending.",
            ),
        ));
    }
    let account_id = set
        .pointer("/account/id")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let from = set
        .pointer("/account/address")
        .and_then(serde_json::Value::as_str)
        .map(printable)
        .unwrap_or_default();
    let mut lines = vec![format!(
        "Reply set {set_id} (revision {current_rev}, state {state}), from account {account_id} ({from}):"
    )];
    let shared_text = set
        .pointer("/content/sharedText")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if !shared_text.is_empty() {
        lines.push(format!(
            "Shared text, as written in the reply set:\n{}",
            printable_body(shared_text)
        ));
    }
    let already_sent = replies
        .iter()
        .filter(|r| r.get("state").and_then(serde_json::Value::as_str) == Some("sent"))
        .count();
    if already_sent > 0 {
        lines.push(format!(
            "{already_sent} reply/replies already sent and will not be sent again."
        ));
    }
    for reply in &replies {
        let r_state = reply
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("open");
        let r_id = reply
            .get("reply")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let msg_id = reply
            .get("message")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let addr = reply
            .pointer("/content/recipient/address")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        let name = reply
            .pointer("/content/recipient/name")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        let recipient_desc = if name.is_empty() {
            addr
        } else {
            format!("{name} <{addr}>")
        };
        if r_state == "sent" {
            lines.push(format!(
                "Reply {r_id} [already sent; will not be sent again] -> Recipient, derived from message {msg_id}: {recipient_desc}"
            ));
        } else {
            lines.push(format!(
                "Reply {r_id} -> Recipient, derived from message {msg_id}: {recipient_desc}"
            ));
        }
        if reply.get("replyToDiffers") == Some(&serde_json::Value::Bool(true)) {
            lines.push(format!(
                "  Warning: message {msg_id} has a Reply-To header that differs from its sender; sending to the sender address above."
            ));
        }
        let subject = reply
            .pointer("/content/subject")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        lines.push(format!(
            "  Subject, derived from message {msg_id}: {subject}"
        ));
        let differs = reply.get("differs") == Some(&serde_json::Value::Bool(true));
        let body = reply
            .pointer("/content/text")
            .and_then(serde_json::Value::as_str)
            .map(printable_body)
            .unwrap_or_default();
        if differs {
            lines.push(format!("  Text [DIFFERS from shared text]:\n{body}"));
        } else {
            lines.push("  Text [matches shared text].".to_string());
        }
        let source = reply
            .get("source")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        let unit = reply
            .get("unit")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_else(|| "none".to_string());
        lines.push(format!(
            "  Written by: {source} by {} (unit {unit}).",
            proposer_line(reply.get("author"))
        ));
    }
    Ok(DraftSendPrep::Ready(lines))
}

/// Reads the preview before a terminal send of part of a reply set (the app's
/// amendment, E2): asks `mail-replyset-part-preview` first, with the caller's
/// input as given, then reads the set at the revision that preview showed,
/// shows the named replies alone, counts the replies already sent without
/// showing them, and says how many of the set's unsent replies are not in
/// this send.
pub(crate) fn prepare_replyset_part_send(
    input: &mut serde_json::Value,
    runner: &(dyn Runner + Sync),
    runtime: &tokio::runtime::Runtime,
    err: &mut dyn Write,
) -> std::io::Result<DraftSendPrep> {
    let Some(set_id) = input.get("replyset").and_then(serde_json::Value::as_i64) else {
        return Ok(DraftSendPrep::Ready(Vec::new()));
    };
    // The engine's preview first, with the caller's own input as given,
    // before anything here reads it, so its refusal (an invalid `revision`
    // or `replies`, a stale revision, an unknown outcome) is the engine's, in
    // the engine's order; the set is then read at the revision the preview
    // showed.
    let previewed = match part_preview(input, runner, runtime) {
        // Another set under the id is said as a send's refusal (#4453).
        Err(error) => {
            return Ok(DraftSendPrep::Reject(crate::replysets::for_part(
                crate::replysets::for_send(*error, set_id),
            )));
        }
        Ok(revision) => revision,
    };
    if let Some(raw_rev) = input.get("revision")
        && !raw_rev.is_null()
        && raw_rev.as_i64().is_none()
    {
        return Ok(DraftSendPrep::Ready(Vec::new()));
    }
    // A list the preview took is one of reply numbers; anything else is left
    // to the registry's own refusal.
    let Some(named) = input
        .get("replies")
        .and_then(serde_json::Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .map(serde_json::Value::as_i64)
                .collect::<Option<Vec<i64>>>()
        })
    else {
        return Ok(DraftSendPrep::Ready(Vec::new()));
    };
    let is_named = |reply: &serde_json::Value| {
        reply
            .get("reply")
            .and_then(serde_json::Value::as_i64)
            .is_some_and(|id| named.contains(&id))
    };
    // A reply this send leaves out: one the set has not sent that `replies`
    // does not name. The engine refuses a list naming anything else before
    // the person is asked.
    let left_out = |reply: &serde_json::Value| {
        reply.get("state").and_then(serde_json::Value::as_str) != Some("sent") && !is_named(reply)
    };
    let revision = previewed.or_else(|| input.get("revision").and_then(serde_json::Value::as_i64));
    let mut show_input = serde_json::Map::new();
    show_input.insert("replyset".to_string(), serde_json::json!(set_id));
    if let Some(rev) = revision {
        show_input.insert("revision".to_string(), serde_json::json!(rev));
    }
    if let Some(made) = input.get("createdAt").and_then(serde_json::Value::as_i64) {
        show_input.insert("createdAt".to_string(), serde_json::json!(made));
    }
    let shown = runtime.block_on(runner.run(
        crate::replysets::SHOW,
        serde_json::Value::Object(show_input),
        true,
        None,
    ));
    let Some(data) = shown.data.filter(|_| shown.success) else {
        if let Some(error) = shown.error {
            // A set that changed after the part preview is read again by the
            // part preview, not the whole set's (re-check finding 42).
            return Ok(DraftSendPrep::Reject(crate::replysets::for_part(
                crate::replysets::for_send(error, set_id),
            )));
        }
        writeln!(
            err,
            "{PROGRAM}: reply set {set_id} could not be read; `mail-replyset-show` says why. Nothing was sent."
        )?;
        return Ok(DraftSendPrep::Stop);
    };
    let Some(set) = data.get("replyset") else {
        return Ok(DraftSendPrep::Stop);
    };
    let state = set
        .get("state")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    if state == "unknown" {
        return Ok(refused_by_the_engine(input, set));
    }
    if state != "open" && state != "partial" {
        let error = match state {
            "sending" => CommandError::new(
                "WORK_RUNNING",
                format!("reply set {set_id} is already being sent"),
            )
            .with_retryable(true)
            .with_suggestion("Wait for the send to finish, then check mail-replyset-show."),
            _ => CommandError::new(
                "INVALID_INPUT",
                format!("reply set {set_id} is {state} and cannot be sent"),
            )
            .with_suggestion("Inspect the reply set with mail-replyset-show."),
        };
        return Ok(DraftSendPrep::Reject(error));
    }
    let current_rev = set
        .get("revision")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    if input.get("revision").is_none_or(serde_json::Value::is_null)
        && let Some(obj) = input.as_object_mut()
    {
        obj.insert("revision".to_string(), serde_json::json!(current_rev));
    }
    let replies = set
        .get("replies")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let missing = replies
        .iter()
        .filter(|r| !left_out(r))
        .filter(|r| {
            r.pointer("/content/text")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|t| t.trim().is_empty())
        })
        .count();
    if missing > 0 {
        let phrase = if missing == 1 {
            "1 reply has no text".to_string()
        } else {
            format!("{missing} replies have no text")
        };
        return Ok(DraftSendPrep::Reject(
            CommandError::new(
                "REPLYSET_INCOMPLETE",
                format!("reply set {set_id} is not complete: {phrase}"),
            )
            .with_retryable(false)
            .with_suggestion(
                "Write every reply with mail-replyset-next or mail-replyset-update before sending.",
            ),
        ));
    }
    let account_id = set
        .pointer("/account/id")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let from = set
        .pointer("/account/address")
        .and_then(serde_json::Value::as_str)
        .map(printable)
        .unwrap_or_default();
    let mut lines = vec![format!(
        "Reply set {set_id} (revision {current_rev}, state {state}), from account {account_id} ({from}):"
    )];
    let shared_text = set
        .pointer("/content/sharedText")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if !shared_text.is_empty() {
        lines.push(format!(
            "Shared text, as written in the reply set:\n{}",
            printable_body(shared_text)
        ));
    }
    let already_sent = replies
        .iter()
        .filter(|r| r.get("state").and_then(serde_json::Value::as_str) == Some("sent"))
        .count();
    if already_sent > 0 {
        lines.push(format!(
            "{already_sent} reply/replies already sent and will not be sent again."
        ));
    }
    let not_in_send = replies.iter().filter(|r| left_out(r)).count();
    if not_in_send > 0 {
        lines.push(format!(
            "{not_in_send} unsent reply/replies of this set are not in this send and will not be sent now."
        ));
    }
    // A part send shows the named replies alone: a reply already sent is
    // counted above and its recipient, subject and text are not shown.
    for reply in replies.iter().filter(|r| is_named(r)) {
        let r_state = reply
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("open");
        let r_id = reply
            .get("reply")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let msg_id = reply
            .get("message")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        let addr = reply
            .pointer("/content/recipient/address")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        let name = reply
            .pointer("/content/recipient/name")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        let recipient_desc = if name.is_empty() {
            addr
        } else {
            format!("{name} <{addr}>")
        };
        if r_state == "sent" {
            lines.push(format!(
                "Reply {r_id} [already sent; will not be sent again] -> Recipient, derived from message {msg_id}: {recipient_desc}"
            ));
        } else {
            lines.push(format!(
                "Reply {r_id} -> Recipient, derived from message {msg_id}: {recipient_desc}"
            ));
        }
        if reply.get("replyToDiffers") == Some(&serde_json::Value::Bool(true)) {
            lines.push(format!(
                "  Warning: message {msg_id} has a Reply-To header that differs from its sender; sending to the sender address above."
            ));
        }
        let subject = reply
            .pointer("/content/subject")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_default();
        lines.push(format!(
            "  Subject, derived from message {msg_id}: {subject}"
        ));
        let differs = reply.get("differs") == Some(&serde_json::Value::Bool(true));
        let body = reply
            .pointer("/content/text")
            .and_then(serde_json::Value::as_str)
            .map(printable_body)
            .unwrap_or_default();
        if differs {
            lines.push(format!("  Text [DIFFERS from shared text]:\n{body}"));
        } else {
            lines.push("  Text [matches shared text].".to_string());
        }
        let source = reply
            .get("source")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        let unit = reply
            .get("unit")
            .and_then(serde_json::Value::as_str)
            .map(printable)
            .unwrap_or_else(|| "none".to_string());
        lines.push(format!(
            "  Written by: {source} by {} (unit {unit}).",
            proposer_line(reply.get("author"))
        ));
    }
    Ok(DraftSendPrep::Ready(lines))
}

/// The engine's preview of a part send, `mail-replyset-part-preview`, asked
/// with the caller's input as given before the terminal reads or checks
/// anything: the revision it showed, or its refusal unchanged, so a list the
/// engine refuses gets the engine's own error in the engine's order (its
/// state and an unknown outcome before a stale revision, the list's shape
/// before the store is read) and the person is never asked.
///
/// A running server from before the part send, reached by forwarding, does
/// not know that command and answers `COMMAND_NOT_FOUND`: the terminal says
/// so, and nothing is asked or sent. A preview too large for Loam's ceiling
/// is no refusal at the terminal, which shows any size: the set is then read
/// at the caller's revision.
fn part_preview(
    input: &serde_json::Value,
    runner: &(dyn Runner + Sync),
    runtime: &tokio::runtime::Runtime,
) -> Result<Option<i64>, Box<CommandError>> {
    let previewed =
        runtime.block_on(runner.run(crate::replysets::PART_PREVIEW, input.clone(), true, None));
    if previewed.success {
        return Ok(previewed
            .data
            .as_ref()
            .and_then(|data| data.pointer("/replyset/revision"))
            .and_then(serde_json::Value::as_i64));
    }
    match previewed.error {
        Some(error) if error.code == afd::error_codes::COMMAND_NOT_FOUND => {
            Err(Box::new(server_without_part_sends(&error)))
        }
        Some(error) if error.code != "PREVIEW_TOO_LARGE" => Err(Box::new(error)),
        _ => Ok(None),
    }
}

/// The running server does not know `mail-replyset-part-preview`: it is from
/// before the part send, so this terminal cannot show what it would send.
fn server_without_part_sends(error: &CommandError) -> CommandError {
    CommandError::new(
        error.code.clone(),
        format!(
            "the running loam-mail server does not know `{}`, so it cannot send part of a reply set; nothing was asked or sent",
            crate::replysets::PART_PREVIEW
        ),
    )
    .with_retryable(false)
    .with_suggestion(
        "Restart `loam-mail serve` on this version, or send the whole set with mail-replyset-send.",
    )
}

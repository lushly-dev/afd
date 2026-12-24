//! Failures and warnings (specification, section 12). Every code is AFD's catalog's. `details`
//! hold ids, field names, counts and enums only: a statement, a reason or a question is never in
//! a message, a suggestion, a detail or a log line.

use serde_json::{Value, json};
use umbel_sdk::{HostError, Outcome, failure};

/// The suggestion for a field that breaks a rule.
const FIX: &str = "Fix the field named in details.field and send the call again; ideas-guide lists the types, standings and limits.";

/// `VALIDATION_ERROR` for a field that breaks a rule. `rule` names the rule, never the value.
pub(crate) fn invalid(field: &str, rule: &str) -> Outcome {
    failure(
        "VALIDATION_ERROR",
        &format!("the field `{field}` {rule}"),
        FIX,
    )
    .with_error_details(json!({ "field": field }))
}

/// `VALIDATION_ERROR` for the item `index` of a list.
pub(crate) fn invalid_item(list: &str, index: usize, field: &str, rule: &str) -> Outcome {
    failure(
        "VALIDATION_ERROR",
        &format!("{list}[{index}].{field} {rule}"),
        FIX,
    )
    .with_error_details(json!({ "field": format!("{list}[{index}].{field}"), "index": index }))
}

/// `VALIDATION_ERROR` for a type the pack lacks, listing the valid ones.
pub(crate) fn invalid_type(field: &str, valid: &[String]) -> Outcome {
    failure(
        "VALIDATION_ERROR",
        &format!("the field `{field}` names a type the store does not have"),
        "Use one of the types in details.valid; ideas-guide lists them all with what each means.",
    )
    .with_error_details(json!({ "field": field, "valid": valid }))
}

/// `VALIDATION_ERROR` for a pack fault: a deployer's, naming the file and the key.
pub(crate) fn pack(file: &str, key: &str, rule: &str) -> Outcome {
    failure(
        "VALIDATION_ERROR",
        &format!("the vocabulary pack's {file} is not usable: `{key}` {rule}"),
        "Tell the operator: the space's vocabulary pack needs fixing (see the plugin's README), or remove the space's override to use the default pack.",
    )
    .with_error_details(json!({ "reason": "pack", "file": file, "key": key }))
}

/// `NOT_FOUND`: one answer for an idea that does not exist and one the caller may not read.
pub(crate) fn not_found(ids: &[String]) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("{} idea(s) were not found", ids.len()),
        "Call ideas-find, or ideas-review-show for a review.",
    )
    .with_error_details(json!({ "ids": ids }))
}

/// `CONFLICT`: an idempotency key sent again with another statement at `index`.
pub(crate) fn key_reused(index: usize) -> Outcome {
    failure(
        "CONFLICT",
        "the idempotencyKey was sent before with other ideas",
        "Use a new idempotencyKey for new ideas; send the same key only to repeat the same call.",
    )
    .with_error_details(json!({ "field": "idempotencyKey", "index": index }))
}

/// `QUOTA_EXCEEDED`: a capture of `items` ideas into a space holding `wordings`, when at most
/// `most` fit in time (#4534; specification, sections 5 and 7.1). Nothing was written.
pub(crate) fn capture_too_large(items: usize, most: u64, wordings: u64, limit: u64) -> Outcome {
    let suggestion = if most == 0 {
        "This space holds more wordings than one capture can be matched against in time; ask the operator to raise capture_wordings in the vocabulary pack's data/limits.toml (ideas-guide shows it as limits.captureWordings)."
    } else {
        "Send at most details.maxItems ideas a call and the rest in further calls, each with its own idempotencyKey; nothing of this call was written."
    };
    failure(
        "QUOTA_EXCEEDED",
        &format!(
            "a capture of {items} ideas is too large for a space holding {wordings} wordings: at most {most} fit in one call"
        ),
        suggestion,
    )
    .with_retryable(false)
    .with_error_details(json!({
        "field": "ideas",
        "items": items,
        "maxItems": most,
        "wordings": wordings,
        "captureWordings": limit,
    }))
}

/// A command the manifest does not declare.
pub(crate) fn unknown_command(command: &str) -> Outcome {
    failure(
        "COMMAND_NOT_FOUND",
        &format!("the ideas plugin has no command `{command}`"),
        "Call ideas-guide for the commands of this store.",
    )
}

/// The call has no space: every command declares one.
pub(crate) fn no_space() -> Outcome {
    failure(
        "VALIDATION_ERROR",
        "the call has no space",
        "Pass space, or set the workspace's default space.",
    )
    .with_error_details(json!({ "field": "space" }))
}

/// The prefix of a host error's message: its code, for the errors the records host
/// specification names (section 13).
fn host_code(message: &str) -> Option<&str> {
    let code = message.split(':').next()?.trim();
    (code.starts_with("RECORD_") || code.starts_with("STORE_")).then_some(code)
}

/// The limit a `RECORD_QUOTA_EXCEEDED` message names: `kind_records` or `kind_postings`.
fn quota_limit(message: &str) -> Option<&'static str> {
    ["kind_records", "kind_postings"]
        .into_iter()
        .find(|limit| message.contains(limit))
}

/// Whether the host refused a find's text for holding no token it indexes
/// (`store/src/lane/query.rs:160`). The host answers `RECORD_QUERY_INVALID` for several rules,
/// so the rule is read from its message.
pub(crate) fn no_token(error: &HostError) -> bool {
    matches!(error, HostError::Invalid(message)
        if message.starts_with("RECORD_QUERY_INVALID") && message.contains("token"))
}

/// A host error, as the plugin answers it (section 12). The host's message is never passed on:
/// only its code, in `details.host`.
pub(crate) fn host(error: &HostError) -> Outcome {
    if matches!(error,HostError::Busy(message) if message=="unfinished Ideas reviews") {
        return failure(
            "CONFLICT",
            "The kept idea has too many unfinished reviews",
            "Finish an earlier undo or fold on this idea before applying another.",
        );
    }
    match error {
        HostError::Invalid(message) | HostError::NotGranted(message) => {
            let code = host_code(message);
            match code {
                Some("RECORD_LANE_STALE") => failure(
                    "SERVICE_UNAVAILABLE",
                    "the store's record lane is being rebuilt",
                    "Retry once after a few seconds; if it persists, ask the operator to run umbel store records-reindex",
                )
                .with_retryable(true)
                .with_error_details(json!({ "host": "RECORD_LANE_STALE" })),
                Some("RECORD_QUERY_TOO_BROAD") => failure(
                    "SERVICE_UNAVAILABLE",
                    "the store holds more than a ranked read reads",
                    "The store is past its matching size; find by type or recency, and tell the operator",
                )
                .with_error_details(json!({ "host": "RECORD_QUERY_TOO_BROAD" })),
                // The writer's records write quota (D212). The refused record was not written,
                // and a call that writes several records keeps those before it, as after any
                // host fault (section 7.1). No command deletes an idea, so the remedy is the
                // operator's. The host's message names the limit, a configuration key and
                // nothing of a record; only that key is passed on.
                Some("RECORD_QUOTA_EXCEEDED") => failure(
                    "QUOTA_EXCEEDED",
                    "the host's records quota for this writer is reached; records this call wrote, other than the refused one, stay",
                    "Ask the operator to raise limits.kind_records or limits.kind_postings in umbel.toml (umbel workspace doctor names the kind), then send the call again with the same idempotencyKey to finish it; without one, find which ideas landed before sending the rest again",
                )
                .with_retryable(false)
                .with_error_details(json!({
                    "host": "RECORD_QUOTA_EXCEEDED",
                    "limit": quota_limit(message),
                })),
                Some(
                    host @ ("RECORD_DECISION_NOT_GATED" | "RECORD_DECISION_NOT_THE_PERSON"),
                ) => failure(
                    "FORBIDDEN",
                    "the host refused a decision on standing",
                    "Have the space's person confirm it on the review page or at a terminal",
                )
                .with_error_details(json!({ "host": host })),
                Some(host @ "STORE_WRITE_NOT_ALLOWED") => failure(
                    "FORBIDDEN",
                    "the caller may not write ideas in this space",
                    "Write to your own space, or ask the operator to grant write access under [plugins.ideas.grants.records_write] in umbel.toml.",
                )
                .with_error_details(json!({ "host": host })),
                Some(host) => failure(
                    "SERVICE_UNAVAILABLE",
                    "the host refused a record operation",
                    "Tell the operator; details.host names the host's code.",
                )
                .with_error_details(json!({ "host": host })),
                None if matches!(error, HostError::NotGranted(_)) => failure(
                    "FORBIDDEN",
                    "the ideas plugin does not hold a grant this call needs for this space",
                    "Enable the ideas plugin with its grants in umbel.toml: records_write allowed for the space.",
                )
                .with_error_details(json!({ "host": "NOT_GRANTED" })),
                None => failure(
                    "INTERNAL_ERROR",
                    "the host refused a record operation",
                    "Tell the operator.",
                ),
            }
        }
        HostError::Busy(_) => failure(
            "SERVICE_UNAVAILABLE",
            "the store is busy",
            "Retry once after a few seconds.",
        )
        .with_retryable(true)
        .with_error_details(json!({ "host": "STORE_BUSY" })),
        HostError::Conflict { .. } => failure(
            "CONFLICT",
            "a record changed while the call was writing it",
            "Send the call again.",
        )
        .with_retryable(true),
        _ => failure(
            "INTERNAL_ERROR",
            "the store failed",
            "Retry; if it persists, tell the operator to run umbel store check.",
        ),
    }
}

/// Adds `CONTENT_FLAGGED` when a returned wording was flagged by the host's scan.
pub(crate) fn warn_flagged(outcome: Outcome, count: usize) -> Outcome {
    if count == 0 {
        return outcome;
    }
    outcome.with_warning_details(
        "CONTENT_FLAGGED",
        &format!("{count} returned wording(s) matched the instruction or hidden-text scan"),
        json!({ "count": count }),
    )
}

/// Adds `MATCH_UNAVAILABLE` with the host's code (7.1, step 3).
pub(crate) fn warn_match_unavailable(outcome: Outcome, error: &HostError) -> Outcome {
    let code = match error {
        HostError::Invalid(message) | HostError::NotGranted(message) => {
            host_code(message).unwrap_or("HOST_ERROR").to_owned()
        }
        HostError::Busy(_) => "STORE_BUSY".to_owned(),
        _ => "HOST_ERROR".to_owned(),
    };
    outcome.with_warning_details(
        "MATCH_UNAVAILABLE",
        "the ideas were captured without candidates: the host's match failed",
        json!({ "host": code }),
    )
}

/// The flags of a host scan, as wire names.
pub(crate) fn flag_names(flags: &[umbel_store::memory::MemoryFlag]) -> Value {
    json!(flags.iter().map(|flag| flag.as_str()).collect::<Vec<_>>())
}

/// `NOT_FOUND` for a review: one named that does not exist or that the caller may not read, or
/// none open when none was named.
pub(crate) fn review_not_found(id: Option<&str>) -> Outcome {
    let (message, details) = match id {
        Some(id) => ("the review was not found", json!({ "review": id })),
        None => ("you have no open review", json!({ "review": null })),
    };
    failure(
        "NOT_FOUND",
        message,
        "Call ideas-guide for the open reviews, or stage proposals with ideas-review-stage to open one.",
    )
    .with_error_details(details)
}

/// `CONFLICT`: the part changed after its digest was taken (8.4 and 8.5, step 1).
pub(crate) fn part_changed() -> Outcome {
    failure(
        "CONFLICT",
        "the review changed after its digest was taken",
        "The review changed after it was shown: call ideas-review-show for the new digest and ask the person again",
    )
    .with_error_details(json!({ "field": "digest" }))
}

/// `CONFLICT`: a proposal on the idea is staged in another open review (8.1).
pub(crate) fn staged_elsewhere(index: usize, review: &str) -> Outcome {
    failure(
        "CONFLICT",
        &format!("proposals[{index}] names an idea with a proposal staged in another review"),
        "Unstage it there first, or stage into that review",
    )
    .with_error_details(json!({ "index": index, "review": review }))
}

/// `QUOTA_EXCEEDED`: a review past `review_max` staged, or a group past `part_max` (8.1, 8.3).
pub(crate) fn review_full(max: u64, group: Option<&str>) -> Outcome {
    let message = match group {
        Some(_) => format!("the call would stage more than {max} proposals in one group"),
        None => format!("the call would stage more than {max} proposals in the review"),
    };
    failure(
        "QUOTA_EXCEEDED",
        &message,
        "Apply or unstage part of the review first, or open another with review: new",
    )
    .with_error_details(json!({ "max": max, "group": group }))
}

/// `QUOTA_EXCEEDED`: `"*"` on a review past `part_max` staged (8.3).
pub(crate) fn whole_too_large(staged: usize, max: u64) -> Outcome {
    failure(
        "QUOTA_EXCEEDED",
        &format!("the review holds {staged} staged proposals, more than {max} confirmed as one part"),
        "Confirm the review a group at a time: ideas-review-show lists the parts with their digests.",
    )
    .with_error_details(json!({ "staged": staged, "max": max, "part": "*" }))
}

/// `FORBIDDEN`: `ideas-review-apply` reached without a person's proof the host would accept for
/// a decision, refused before anything is written.
pub(crate) fn not_decided_by_person() -> Outcome {
    failure(
        "FORBIDDEN",
        "no person confirmed this call",
        "Have the space's person confirm it on the review page or at a terminal",
    )
    .with_error_details(json!({ "host": "RECORD_DECISION_NOT_GATED" }))
}

/// `QUOTA_EXCEEDED`: a part whose preview is longer than a terminal shows, confirmed there
/// (amendment C3-11).
pub(crate) fn preview_too_long(chars: usize, max: usize) -> Outcome {
    failure(
        "QUOTA_EXCEEDED",
        &format!("the part's preview is {chars} characters; a terminal shows {max}, so the person did not read it all"),
        "Confirm a smaller group at a terminal: unstage some of it, or stage it again in smaller groups, and ask the person again; on the review page any size is read in pages.",
    )
    .with_error_details(json!({ "chars": chars, "max": max }))
}

/// `VALIDATION_ERROR`: the page asked a paged preview for a page past the part's last
/// (amendment C4-3). The person page then shows "could not be shown".
pub(crate) fn page_past_last(asked: u32, pages: u32) -> Outcome {
    failure(
        "VALIDATION_ERROR",
        &format!("page {asked} was asked of a preview of {pages} pages"),
        "Open the review page from its first page again.",
    )
    .with_error_details(json!({ "field": "page", "page": asked, "pages": pages }))
}

/// `QUOTA_EXCEEDED`: a part whose items need more pages than the host shows (amendment C4-11).
pub(crate) fn too_many_pages(pages: u32, max: u32) -> Outcome {
    failure(
        "QUOTA_EXCEEDED",
        &format!("the part needs {pages} pages; the review page shows at most {max}"),
        "Confirm a smaller group: unstage some of it, or stage it again in smaller groups.",
    )
    .with_error_details(json!({ "pages": pages, "max": max }))
}

/// `OUTPUT_BUDGET_EXCEEDED`: an `ideas-match` whose answer cannot keep one candidate for each
/// input inside the call's output budget (amendment F-3). Refused rather than every list emptied.
pub(crate) fn match_too_large(inputs: usize, fit: usize, budget: Option<u64>) -> Outcome {
    failure(
        "OUTPUT_BUDGET_EXCEEDED",
        &format!(
            "{inputs} statements and ids cannot each keep a candidate inside the output budget"
        ),
        &format!(
            "Send at most {fit} statements and ids a call, in several calls; or ask for a larger output budget with _meta[\"dev.afd/outputBudget\"]."
        ),
    )
    .with_error_details(json!({ "inputs": inputs, "fit": fit, "limitBytes": budget }))
}

/// An unfinished affirmation must be confirmed separately before mixing kinds.
pub(crate) fn unfinished_group() -> Outcome {
    failure(
        "CONFLICT",
        "This group has unfinished decisions",
        "Call ideas-review-show, then confirm the unfinished group by name before changing it",
    )
}

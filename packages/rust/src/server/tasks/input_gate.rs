//! Helpers for asking a person in an MCP task (`spec/tasks.md`, "Asking a person in a task",
//! `tasks` profile 1.1; #2507): question keys, elicitation capability checks, strict
//! `tasks/update` response validation, approver token stripping, and host-verified relay helpers.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rmcp::model::{
    ClientCapabilities, ElicitationCapability, ErrorCode, FormElicitationCapability,
    UrlElicitationCapability,
};
use rmcp::ErrorData;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::{TaskInputRequest, TaskInputResponse};
use crate::approval::relay::RelayEvidence;
use crate::server::confirmations::ConfirmationMode;
use crate::server::human_relay::{self, HumanRelay, RelayCall, RelayPrompt};
use crate::{error_codes, Actor, CommandDefinition, CommandError, Recovery};

/// Generate a unique question key: `<gate>-<128 random bits in unpadded base64url>`.
pub(crate) fn new_question_key(
    gate: &str,
    used: &mut HashSet<String>,
) -> Result<String, getrandom::Error> {
    loop {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes)?;
        let key = format!("{gate}-{}", crate::canonical::base64url_encode(&bytes));
        if used.insert(key.clone()) {
            return Ok(key);
        }
    }
}

/// Whether `capabilities` declares form elicitation (`{}` or `{ form: ... }`).
pub(crate) fn allows_form_elicitation(capabilities: Option<&ClientCapabilities>) -> bool {
    capabilities
        .and_then(|caps| caps.elicitation.as_ref())
        .is_some_and(|elicitation| elicitation.form.is_some() || elicitation.url.is_none())
}

/// Whether `capabilities` declares the elicitation mode required by `request`.
pub(crate) fn allows_request_elicitation_mode(
    request: &TaskInputRequest,
    capabilities: Option<&ClientCapabilities>,
) -> bool {
    match request.mode() {
        Some("url") => human_relay::supports_url(capabilities),
        _ => allows_form_elicitation(capabilities),
    }
}

/// JSON-RPC `-32021` naming the missing elicitation mode (`form` or `url`) (`spec/tasks.md`).
pub(crate) fn missing_elicitation_capability(mode: &str) -> ErrorData {
    let mut required = ClientCapabilities::default();
    let elicitation = if mode == "url" {
        ElicitationCapability::new().with_url(UrlElicitationCapability::default())
    } else {
        ElicitationCapability::new().with_form(FormElicitationCapability::default())
    };
    required.elicitation = Some(elicitation);
    ErrorData::new(
        ErrorCode::MISSING_REQUIRED_CLIENT_CAPABILITY,
        format!("Client does not declare required capability: elicitation.{mode}"),
        Some(json!({ "requiredCapabilities": required })),
    )
}

fn is_valid_elicit_content_value(value: &Value) -> bool {
    match value {
        Value::String(_) | Value::Bool(_) => true,
        Value::Number(num) => num.as_f64().is_some_and(f64::is_finite),
        Value::Array(items) => items.iter().all(Value::is_string),
        _ => false,
    }
}

/// Validate a `tasks/update` entry under the outstanding question's key (`spec/tasks.md`,
/// "Recording an answer"). Returns the normalized elicitation response, or `None` when the entry
/// is another response kind or malformed (in which case nothing is recorded and the question stays
/// outstanding).
pub(crate) fn validate_task_input_response(
    request: &TaskInputRequest,
    raw: &Value,
) -> Option<TaskInputResponse> {
    let obj = raw.as_object()?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "action" | "content" | "_meta") {
            return None;
        }
    }
    if let Some(meta) = obj.get("_meta") {
        if !meta.is_object() {
            return None;
        }
    }
    let action = obj.get("action")?.as_str()?;
    match action {
        "decline" | "cancel" => {
            if obj.contains_key("content") {
                return None;
            }
            Some(TaskInputResponse::new(action, None))
        }
        "accept" => {
            if request.mode() == Some("url") {
                // A relay `accept` carries no form content (`spec/tasks.md`, "Recording an answer").
                if obj.contains_key("content") {
                    return None;
                }
                return Some(TaskInputResponse::new("accept", None));
            }
            let content = obj.get("content")?.as_object()?;
            let schema = request.params.get("requestedSchema")?.as_object()?;
            let field = schema.get("required")?.as_array()?.first()?.as_str()?;
            // Reject unexpected extra fields and non-primitive values.
            if content.len() != 1 {
                return None;
            }
            for val in content.values() {
                if !is_valid_elicit_content_value(val) {
                    return None;
                }
            }
            let accepted = content.get(field)?.as_bool()?;
            let mut normalized = Map::new();
            normalized.insert(field.to_owned(), Value::Bool(accepted));
            Some(TaskInputResponse::new("accept", Some(normalized)))
        }
        _ => None,
    }
}

fn has_approval_token_obj(value: &Value) -> bool {
    value
        .as_object()
        .and_then(|obj| obj.get("error"))
        .and_then(Value::as_object)
        .and_then(|err| err.get("details"))
        .and_then(Value::as_object)
        .is_some_and(|details| details.contains_key("approvalToken"))
}

fn parse_approval_candidate(text: &str) -> Option<Value> {
    // A custom task store can encode any letter of the key as a Unicode escape.
    if !text.contains("approvalToken") && !text.contains(r"\u") {
        return None;
    }
    serde_json::from_str(text).ok()
}

/// Whether `result` carries `error.details.approvalToken` in `structuredContent` or text JSON.
pub(crate) fn has_approval_token_in_result(result: Option<&Map<String, Value>>) -> bool {
    let Some(result) = result else {
        return false;
    };
    if result
        .get("structuredContent")
        .is_some_and(has_approval_token_obj)
    {
        return true;
    }
    if let Some(items) = result.get("content").and_then(Value::as_array) {
        for item in items {
            let Some(obj) = item.as_object() else {
                continue;
            };
            if obj.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            if let Some(text) = obj.get("text").and_then(Value::as_str) {
                if let Some(parsed) = parse_approval_candidate(text) {
                    if has_approval_token_obj(&parsed) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Clone `result` with `error.details.approvalToken` removed from both `structuredContent` and
/// any JSON text inside `content[].text` (`spec/tasks.md`, "Asking").
pub(crate) fn strip_approval_token_from_result(result: &Map<String, Value>) -> Map<String, Value> {
    fn strip_obj(value: &mut Value) -> bool {
        let Some(details) = value
            .as_object_mut()
            .and_then(|obj| obj.get_mut("error"))
            .and_then(Value::as_object_mut)
            .and_then(|err| err.get_mut("details"))
            .and_then(Value::as_object_mut)
        else {
            return false;
        };
        details.remove("approvalToken").is_some()
    }

    let mut copy = result.clone();
    if let Some(structured) = copy.get_mut("structuredContent") {
        strip_obj(structured);
    }
    if let Some(items) = copy.get_mut("content").and_then(Value::as_array_mut) {
        for item in items {
            let Some(obj) = item.as_object_mut() else {
                continue;
            };
            if obj.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            if let Some(text) = obj.get("text").and_then(Value::as_str) {
                if let Some(mut parsed) = parse_approval_candidate(text) {
                    if strip_obj(&mut parsed) {
                        if let Ok(updated) = serde_json::to_string(&parsed) {
                            obj.insert("text".into(), Value::String(updated));
                        }
                    }
                }
            }
        }
    }
    copy
}

/// `CONFIRMATION_REQUIRED` when a task's confirmation or relay wait expired unanswered.
pub(crate) fn confirm_unanswered_error(command_name: &str) -> CommandError {
    CommandError::new(
        error_codes::CONFIRMATION_REQUIRED,
        format!("'{command_name}' was not confirmed in time"),
    )
    .with_suggestion(
        "No one answered the confirmation in time; start the task again once the person is ready.",
    )
    .with_retryable(false)
    .with_recovery(Recovery::external())
    .with_details(HashMap::from([
        ("commands".to_owned(), json!([command_name])),
        ("reason".to_owned(), json!("unanswered")),
    ]))
}

/// `CONFIRMATION_DECLINED` when a person declined or cancelled confirmation.
pub(crate) fn confirm_declined_error(command_name: &str) -> CommandError {
    crate::server::confirmations::declined(&[command_name.to_owned()])
}

/// Inline `CONFIRMATION_REQUIRED` when a confirm-gated call cannot elicit.
pub(crate) fn confirm_required_error(
    command: &CommandDefinition,
    mode: ConfirmationMode,
    how_to_acknowledge: &str,
) -> CommandError {
    let prompt = command.confirm_prompt.as_deref().unwrap_or_default();
    let suggestion = if mode == ConfirmationMode::Enforce {
        format!("Make sure the user intends this, then {how_to_acknowledge}.")
    } else {
        "This server accepts only a confirmation from the user: use an MCP client that supports elicitation.".to_owned()
    };
    CommandError::new(
        error_codes::CONFIRMATION_REQUIRED,
        format!("'{}' needs confirmation: {prompt}", command.name),
    )
    .with_suggestion(suggestion)
    .with_retryable(false)
    .with_recovery(Recovery::external())
    .with_details(HashMap::from([(
        "commands".to_owned(),
        json!([command.name]),
    )]))
}

/// Inline `CONFIRMATION_REQUIRED` when a host-verified prompt cannot be sent (no URL mode).
pub(crate) fn relay_url_required_error(command_name: &str) -> CommandError {
    human_relay::required(
        &[command_name.to_owned()],
        format!(
            "Use an MCP client that supports URL-mode elicitation: only a person, through the link the host sends, can confirm '{command_name}'."
        ),
    )
}

/// Validate a [`RelayPrompt`] and build its wire URL-mode [`TaskInputRequest`].
pub(crate) fn build_relay_prompt_request(
    prompt: RelayPrompt,
) -> Option<(RelayPrompt, TaskInputRequest)> {
    if !human_relay::is_relay_url(&prompt.url) || prompt.state.is_empty() {
        return None;
    }
    let elicitation_id = crate::canonical::base64url_encode(&Sha256::digest(prompt.url.as_bytes()));
    let request = TaskInputRequest::url(prompt.message.clone(), prompt.url.clone(), elicitation_id);
    Some((prompt, request))
}

/// Prepared relay approval context extras and private evidence.
pub(crate) struct PreparedRelayApproval {
    pub(crate) extra: Map<String, Value>,
    pub(crate) evidence: RelayEvidence,
}

/// Validate a relay `Approved` outcome and build its private evidence and filtered
/// `approved_context` extras.
pub(crate) async fn prepare_relay_approval(
    relay: &Arc<dyn HumanRelay>,
    decision_id: String,
    call: &RelayCall,
    actor: Option<&Actor>,
    credentials_binding: &str,
) -> Option<PreparedRelayApproval> {
    if !human_relay::is_decision_id(&decision_id) {
        return None;
    }
    let raw_extra = relay.approved_context(&decision_id, call).await;
    let mut extra = Map::new();
    for (key, value) in raw_extra {
        if !crate::context_fields::is_reserved_name(&key) {
            extra.insert(key, value);
        }
    }
    Some(PreparedRelayApproval {
        extra,
        evidence: RelayEvidence {
            command: call.command.clone(),
            input_digest: call.input_digest.clone(),
            actor: crate::credentials::actor_binding_json(actor),
            credentials_binding: credentials_binding.to_owned(),
            decision_id,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::confirmations::confirm_requested_schema;

    #[test]
    fn large_poll_results_only_need_parsing_for_possible_approval_fields() {
        let payload = "x".repeat(300_000);
        let plain = json!({"data":payload}).to_string();
        let expected = json!({"data":payload,"error":{"details":{"keep":1}}});
        for key in [None, Some("approvalToken"), Some(r"\u0061pprovalToken")] {
            let text = match key {
                None => plain.clone(),
                Some(name) => format!(
                    r#"{{"data":"{payload}","error":{{"details":{{"{name}":"test","keep":1}}}}}}"#
                ),
            };
            let result = json!({"content":[{"type":"text","text":text}]});
            let map = result.as_object().unwrap();
            assert_eq!(has_approval_token_in_result(Some(map)), key.is_some());
            let stripped = strip_approval_token_from_result(map);
            if key.is_some() {
                let clean: Value =
                    serde_json::from_str(stripped["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(clean, expected);
            } else {
                assert_eq!(stripped, *map);
            }
        }
        assert!(parse_approval_candidate(&plain).is_none());
    }

    #[test]
    fn validate_task_input_response_rejects_null_meta_and_extra_form_fields() {
        let req = TaskInputRequest::form("Confirm?", confirm_requested_schema());
        assert!(validate_task_input_response(
            &req,
            &json!({ "action": "accept", "content": { "confirm": true }, "_meta": null })
        )
        .is_none());
        assert!(validate_task_input_response(
            &req,
            &json!({ "action": "accept", "content": { "confirm": true, "extra": "unexpected" } })
        )
        .is_none());
        assert!(
            validate_task_input_response(&req, &json!({ "action": "decline", "content": {} }))
                .is_none()
        );
        assert!(validate_task_input_response(
            &req,
            &json!({ "action": "accept", "content": { "confirm": "yes" } })
        )
        .is_none());
        let ok = validate_task_input_response(
            &req,
            &json!({ "action": "accept", "content": { "confirm": true }, "_meta": { "k": "v" } }),
        )
        .unwrap();
        assert_eq!(ok.action, "accept");
        assert_eq!(ok.content.unwrap().get("confirm"), Some(&Value::Bool(true)));
    }

    #[test]
    fn validate_task_input_response_for_url_rejects_content() {
        let req = TaskInputRequest::url("Open link", "https://example.com/a", "eid");
        assert!(validate_task_input_response(
            &req,
            &json!({ "action": "accept", "content": { "confirm": true } })
        )
        .is_none());
        let ok = validate_task_input_response(&req, &json!({ "action": "accept" })).unwrap();
        assert_eq!(ok.action, "accept");
        assert!(ok.content.is_none());
    }
}

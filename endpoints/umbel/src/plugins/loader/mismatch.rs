//! Whether a compiled plugin's finished definition agrees with its manifest entry (specification
//! section 6.1): the loader refuses one that differs.

use afd::{ApprovalPolicy, CommandContext, CommandDefinition};
use serde_json::Value;

use crate::plugins::manifest::CommandDecl;

/// How a finished definition differs from its manifest entry, if it does.
pub(super) fn mismatch(
    command: &CommandDecl,
    definition: &CommandDefinition,
    given: &Value,
    declared: &Value,
) -> Option<String> {
    let name = &command.name;
    if definition.description != command.description {
        return Some(format!(
            "`{name}`: the definition's description differs from the manifest's"
        ));
    }
    if given != declared {
        return Some(format!(
            "`{name}`: the definition's input schema differs from the manifest's"
        ));
    }
    if definition.is_mutation() != command.mutation() {
        return Some(format!(
            "`{name}`: the definition's `mutation` ({}) disagrees with the manifest's effects",
            definition.is_mutation()
        ));
    }
    if definition.confirm_prompt != command.confirm_prompt {
        return Some(format!(
            "`{name}`: the definition's confirm_prompt differs from the manifest's"
        ));
    }
    if !approval_matches(command.approval, definition.approval.as_ref()) {
        return Some(format!(
            "`{name}`: the definition's approval differs from the manifest's"
        ));
    }
    let contexts = definition.contexts.clone().unwrap_or_default();
    if contexts != command.contexts {
        return Some(format!(
            "`{name}`: the definition's contexts differ from the manifest's"
        ));
    }
    // The host alone makes a command host-verified, from `confirm = "require-human"` with
    // `person.mcp` and its mode: a definition's own mode would gate, and ask in a task, what the
    // manifest does not declare (D241).
    if let Some(mode) = definition.confirmation_mode {
        return Some(format!(
            "`{name}`: the definition's confirmation mode ({}) is not the plugin's to set; the host sets it from the manifest's confirm and person",
            mode.as_str()
        ));
    }
    None
}

/// Whether `actual` equals the manifest's `declared` approval policy (D202).
///
/// For `non-human`, `actual` must be a synchronous conditional policy that returns `NotRequired`
/// for `ActorKind::Human` and `Required` for every other [`afd::ActorKind`] (including an agent
/// acting `on_behalf_of` a human) and for an absent actor. A policy that yields `Pending` or
/// panics during probing is refused.
fn approval_matches(
    declared: crate::plugins::manifest::ApprovalDecl,
    actual: Option<&ApprovalPolicy>,
) -> bool {
    use crate::plugins::manifest::ApprovalDecl;
    match declared {
        ApprovalDecl::None => matches!(actual, None | Some(ApprovalPolicy::NotRequired)),
        ApprovalDecl::Required => matches!(actual, Some(ApprovalPolicy::Required)),
        ApprovalDecl::NonHuman => {
            let Some(policy @ ApprovalPolicy::Conditional(_)) = actual else {
                return false;
            };
            let input = Value::Object(serde_json::Map::new());
            let probe = |actor: Option<afd::Actor>, expected: afd::ApprovalDecision| -> bool {
                let mut context = CommandContext::new();
                context.actor = actor;
                let decision = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let mut future = Box::pin(policy.decide(&input, &context));
                    let waker = std::task::Waker::noop();
                    let mut cx = std::task::Context::from_waker(waker);
                    match future.as_mut().poll(&mut cx) {
                        std::task::Poll::Ready(decision) => Some(decision),
                        std::task::Poll::Pending => None,
                    }
                }));
                matches!(decision, Ok(Some(actual)) if actual == expected)
            };
            afd::ACTOR_KINDS.into_iter().all(|kind| {
                let expected = if kind == afd::ActorKind::Human {
                    afd::ApprovalDecision::NotRequired
                } else {
                    afd::ApprovalDecision::Required
                };
                probe(Some(afd::Actor::new(kind).with_id("probe")), expected)
            }) && probe(
                Some(
                    afd::Actor::new(afd::ActorKind::Agent)
                        .with_id("probe")
                        .with_on_behalf_of("human"),
                ),
                afd::ApprovalDecision::Required,
            ) && probe(None, afd::ApprovalDecision::Required)
        }
    }
}

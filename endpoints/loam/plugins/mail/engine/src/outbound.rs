//! Settling a send of unknown outcome (the app's amendment, E7; step F7h;
//! the specification's 9.5, 10.3 and section 11).
//!
//! `mail-outbound-settle` takes `{ outbound, went }` for an attempt that
//! `mail-status` lists under `outbound.unknownSends`, and records what the
//! person found in their sent mail:
//!
//! - `went: true` marks the attempt and its draft or reply `sent`;
//! - `went: false` marks the attempt `failed` and returns its draft to open,
//!   or its reply to be sent by its set's next send, at a new revision, so
//!   the approval of the send before no longer matches and a new send needs
//!   a new approval;
//! - an unsubscribe attempt is marked `sent` or `failed` and nothing is
//!   reopened: unsubscribing again is a new confirmation from
//!   `mail-unsubscribe-show`.
//!
//! Only the person settles: at a terminal, or through an approver's token
//! over HTTP, as the dismissals of step F7d take them. At the command line
//! the boundary is a terminal on standard input, which is all the command
//! line can tell; a program run with the terminal's input is taken for the
//! person. Any other caller (an agent's token, stdio's one caller, the
//! command line with no terminal on standard input) is refused `FORBIDDEN`
//! before anything is read; the command line refuses the last before it
//! opens the store, whose opening settles interrupted sends as `unknown`
//! ([`refused_without_a_terminal`]). A wrong "it went" cannot be undone by
//! any command, and suppresses that send. Loam reaches the engine with
//! an approver's token, so only Loam's entry keeps its copilot from this
//! command: the mount package lists it as an unnamed `store-write` tool,
//! which Loam gives neither its copilot nor its palette (M49).
//!
//! It is a local mutation, never held and never destructive: it sends
//! nothing, and a draft or reply it reopens is sent only by a new send under
//! a new approval. The journal keeps it as it keeps every mutation.

use std::collections::HashMap;
use std::sync::Arc;

use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, JsonSchemaType,
    failure, success,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use crate::commands::store_failure;
use crate::engine::Engine;
use crate::read::{parameter, read_exposure, required};
use crate::screening::person_at_terminal;
use crate::store::Settled;

/// The name of the command.
pub const SETTLE: &str = "mail-outbound-settle";

/// A caller other than the person.
#[must_use]
pub fn forbidden() -> CommandError {
    CommandError::new(
        "FORBIDDEN",
        "only the person, at a terminal or through an approver, may settle a send of unknown outcome",
    )
    .with_suggestion("Only the person settles a send of unknown outcome.")
}

/// What the command line prints, before it opens the store, when it is asked
/// to settle with no terminal on standard input: the handler's own refusal,
/// so the store is left as it was (the specification's 9.5).
#[must_use]
pub fn refused_without_a_terminal() -> String {
    let refused: CommandResult<Value> = failure(forbidden());
    serde_json::to_value(&refused)
        .and_then(|value| serde_json::to_string_pretty(&value))
        .unwrap_or_default()
}

/// What the person checks before settling a send of mail.
pub const CHECK_SENT: &str = "check their Sent mailbox for it";

/// The suggestion of a send of unknown outcome (`SEND_OUTCOME_UNKNOWN`): a
/// handoff to the person, who does what `check` says and then settles the
/// send, named when it is at hand; while they are unsure it stays unsettled.
/// Whoever made the call may be an agent or a script, which cannot settle,
/// so it is told what the person does, never to settle itself. It names no
/// address, subject or text.
#[must_use]
pub fn settle_suggestion(check: &str, outbound: Option<i64>) -> String {
    let which = match outbound {
        Some(id) => format!("mail-outbound-settle {{\"outbound\": {id}, \"went\": true or false}}"),
        None => "mail-outbound-settle, naming its send from mail-status's outbound.unknownSends"
            .to_string(),
    };
    format!(
        "Whether it went is for the person: they {check}, then settle it with {which}. While they are unsure, leave it unsettled; it is never sent again by itself."
    )
}

/// A refusal of a draft or a reply set left `unknown`: `outbound` is the
/// attempt the refusing read found with it, under the same lock, never one
/// looked up after, which could be a later attempt or none (step F7h). It
/// is named in `details.outbound` and in the suggestion when there is one.
#[must_use]
pub fn unknown_refusal(message: String, outbound: Option<i64>) -> CommandError {
    let error = CommandError::new("SEND_OUTCOME_UNKNOWN", message)
        .with_retryable(false)
        .with_suggestion(settle_suggestion(CHECK_SENT, outbound));
    match outbound {
        Some(id) => error.with_details(HashMap::from([("outbound".to_string(), json!(id))])),
        None => error,
    }
}

/// An attempt that is not `unknown`, or none with that id.
fn not_unknown(outbound: i64) -> CommandError {
    CommandError::new(
        "INVALID_INPUT",
        format!("send {outbound} is not one whose outcome is unknown"),
    )
    .with_suggestion("Run mail-status to see the sends of unknown outcome.")
}

/// A settled attempt as the result gives it: ids, states and revisions,
/// nothing from mail.
fn settled_json(settled: &Settled) -> Value {
    json!({
        "outbound": settled.outbound,
        "account": settled.account.0,
        "kind": settled.kind,
        "state": settled.state.as_str(),
        "draft": settled.draft.as_ref().map(|draft| json!({
            "draft": draft.draft,
            "state": draft.state,
            "revision": draft.revision,
        })),
        "replyset": settled.reply.as_ref().map(|reply| json!({
            "replyset": reply.replyset,
            "reply": reply.reply,
            "replyState": reply.reply_state,
            "state": reply.state,
            "revision": reply.revision,
        })),
    })
}

struct Settle {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Settle {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        // The person at the command line, or an approver over HTTP (the
        // app's amendment, E7); any other caller before anything is read.
        if !person_at_terminal(&context) && !crate::is_approver(&self.engine, &context) {
            return failure(forbidden());
        }
        let outbound = match required(&input, "outbound") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        let Some(went) = input.get("went").and_then(Value::as_bool) else {
            return failure(
                CommandError::new("INVALID_INPUT", "`went` is true or false")
                    .with_suggestion("Pass `went`: true if the send went, false if it did not."),
            );
        };
        let now = context.clock().now();
        match self
            .engine
            .with_store(|store| store.settle_outbound(outbound, went, now))
        {
            Ok(Some(settled)) => success(settled_json(&settled)),
            Ok(None) => failure(not_unknown(outbound)),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-outbound-settle`: the person says whether a send of unknown outcome
/// went (the app's amendment, E7).
#[must_use]
pub fn settle(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        SETTLE,
        "Settle a send of unknown outcome: the person says whether it went",
        vec![
            parameter(
                "outbound",
                JsonSchemaType::Integer,
                "The send's id, from mail-status's outbound.unknownSends",
                true,
            ),
            parameter(
                "went",
                JsonSchemaType::Boolean,
                "The outcome the person has verified: true if it went, false if it did not, which reopens its draft or reply at a new revision. While unsure, leave it unsettled: either answer is final",
                true,
            ),
        ],
        Settle { engine },
    )
    .as_mutation()
    .with_expose(read_exposure())
}

//! Sender decisions in a batch (the app's amendment, E3, its Q1 (c); step
//! F7f): `mail-sender-screen-batch-show` previews a batch of the person's
//! decisions on known senders, and `mail-sender-screen-batch` records them,
//! all or none, once the person has seen that preview.
//!
//! `mail-sender-screen` stays the terminal's, unchanged: one sender or a
//! typed address, `mine` included, with no prompt. The batch takes known
//! senders by id alone, each `in`, `out` or `undecided`. It is held for
//! approval every time (`ApprovalPolicy::Required`), listed over MCP, and
//! released only by the person at the terminal or by an approver's
//! evidence, as the four released before it are (the plugin's
//! specification, section 5).
//!
//! The preview gives, for each decision in the order asked, the sender's
//! id, the decision, the one now (`current`), how many held messages would
//! change class (`changes`), how many messages the person has sent it
//! (`written`, as `mail-sender-show` counts them), and its address and name
//! as written in its mail, in a part labelled as content; and the digest of
//! all of that. The batch names the digest, which is checked before the hold
//! and again under the same hold of the store as the change, so what is
//! recorded is what the person saw. A batch is at most [`MOST_DECISIONS`]
//! decisions: as many as Loam's confirmation shows whole (D175's ceiling,
//! 200 JSON values and 64 KiB of canonical JSON).

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use afd::{
    ApprovalPolicy, CommandContext, CommandDefinition, CommandError, CommandHandler,
    CommandInterface, CommandParameter, CommandResult, JsonSchema, JsonSchemaType, failure,
    success,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use crate::commands::{released_exposure, store_failure};
use crate::engine::Engine;
use crate::operations::digest_parameter;
use crate::read::{MOST_BUDGET, budget, content, fits, parameter, read_exposure};
use crate::replysets::{MAX_PREVIEW_MCP_BYTES, SHELL_MAX_BYTES, SHELL_VALUES_MAX};
use crate::screening::{decided_json, not_ready, own_address, own_by_mail, person_at_terminal};
use crate::store::{Decided, Decision, Store, StoreError};

/// The name of the batch's preview.
pub const SHOW: &str = "mail-sender-screen-batch-show";

/// The name of the batch.
pub const BATCH: &str = "mail-sender-screen-batch";

/// JSON values in the preview's head, containers counted as Loam counts
/// them: the result's data, `decisions` and `digest`.
pub const HEAD_VALUES: usize = 3;

/// JSON values in each decision of the preview: the decision, `sender`,
/// `decision`, `current`, `changes`, `written`, the labelled part, its
/// `trust`, `address` and `name`.
pub const DECISION_VALUES: usize = 10;

/// The most decisions a batch takes: as many as Loam's confirmation shows
/// in [`SHELL_VALUES_MAX`] values, 19. At the longest address and name a
/// message can give a sender (320 characters each), the preview of 19 is
/// still within [`SHELL_MAX_BYTES`].
pub const MOST_DECISIONS: usize = (SHELL_VALUES_MAX - HEAD_VALUES) / DECISION_VALUES;

/// Default and largest output budget of the preview.
const SHOW_BUDGET: u64 = MOST_BUDGET;

/// One decision of a batch, as the preview shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    /// The sender, by id.
    pub sender: i64,
    /// The decision asked: in, out, or none (`undecided`).
    pub decision: Option<Decision>,
    /// The decision now.
    pub current: Option<Decision>,
    /// How many held messages would change class.
    pub changes: u64,
    /// How many of the person's messages were sent to it.
    pub written: u64,
    /// Its address. From a message.
    pub address: String,
    /// The name on its newest message. From a message.
    pub name: String,
}

fn decision_str(decision: Option<Decision>) -> &'static str {
    decision.map_or("undecided", Decision::as_str)
}

/// The preview of `shown`, in the order asked, with the digest of all of it.
#[must_use]
pub fn preview_json(shown: &[Shown]) -> Value {
    let decisions: Vec<Value> = shown
        .iter()
        .map(|one| {
            json!({
                "sender": one.sender,
                "decision": decision_str(one.decision),
                "current": decision_str(one.current),
                "changes": one.changes,
                "written": one.written,
                "content": content(json!({ "address": one.address, "name": one.name })),
            })
        })
        .collect();
    let digest = afd::input_digest(&json!({ "decisions": decisions })).unwrap_or_default();
    json!({ "decisions": decisions, "digest": digest })
}

fn invalid(message: impl Into<String>, suggestion: impl Into<String>) -> Box<CommandError> {
    Box::new(CommandError::new("INVALID_INPUT", message).with_suggestion(suggestion))
}

/// One decision asked: a sender's id, and in, out or none.
#[derive(Debug, Clone, Copy)]
struct Asked {
    sender: i64,
    decision: Option<Decision>,
}

/// The decisions `input` asks for, checked as far as they can be without
/// the store: 1 to [`MOST_DECISIONS`], each a sender's id once and in, out
/// or undecided.
fn asked(input: &Value) -> Result<Vec<Asked>, Box<CommandError>> {
    let shape = || {
        format!(
            "Give 1 to {MOST_DECISIONS} decisions, each {{ sender, decision }} with a sender's id from mail-sender-list and in, out or undecided."
        )
    };
    let Some(items) = input.get("decisions").and_then(Value::as_array) else {
        return Err(invalid("`decisions` is a list", shape()));
    };
    if items.is_empty() {
        return Err(invalid("`decisions` is empty", shape()));
    }
    if items.len() > MOST_DECISIONS {
        return Err(invalid(
            format!(
                "{} decisions are more than one confirmation shows whole, at most {MOST_DECISIONS}",
                items.len()
            ),
            format!("Split the decisions into batches of at most {MOST_DECISIONS}."),
        ));
    }
    let mut seen = BTreeSet::new();
    let mut asked = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let sender = item.get("sender").and_then(Value::as_i64);
        let text = item.get("decision").and_then(Value::as_str);
        let (Some(sender), Some(text)) = (sender, text) else {
            return Err(invalid(
                format!("`decisions[{index}]` is not {{ sender, decision }}"),
                shape(),
            ));
        };
        let decision = match text {
            "in" | "out" | "undecided" => Decision::parse(text),
            "mine" => {
                return Err(invalid(
                    "a batch does not say that an address is the person's",
                    "Say an address is yours at the terminal with mail-sender-screen.",
                ));
            }
            _ => {
                return Err(invalid(
                    format!("`decisions[{index}].decision` is not one this command takes"),
                    "Use in, out or undecided.",
                ));
            }
        };
        if !seen.insert(sender) {
            return Err(invalid(
                format!("sender {sender} is named twice"),
                "Name each sender once.",
            ));
        }
        asked.push(Asked { sender, decision });
    }
    Ok(asked)
}

/// No sender has the id named in a batch.
fn not_found(sender: i64) -> CommandError {
    CommandError::new("SENDER_NOT_FOUND", format!("no sender has the id {sender}"))
        .with_suggestion("Run mail-sender-list with waiting to see the senders.")
}

/// What the preview shows for `asked`, or the refusal the batch gives before
/// its hold, in order: screening not ready, a sender not found, and in or
/// out on an address that is the person's. Readiness comes first: a rebuild
/// empties the derived senders, so a known sender would otherwise be
/// refused as not found, which cannot be retried.
fn read(store: &Store, asked: &[Asked]) -> Result<Result<Vec<Shown>, CommandError>, StoreError> {
    let readiness = store.screening_readiness()?;
    if !readiness.ready() {
        return Ok(Err(not_ready(readiness)));
    }
    let mut rows = Vec::with_capacity(asked.len());
    for one in asked {
        let Some(row) = store.sender(one.sender)? else {
            return Ok(Err(not_found(one.sender)));
        };
        if own_by_mail(store, &row.address, one.decision)? {
            return Ok(Err(own_address()));
        }
        rows.push(row);
    }
    let mut shown = Vec::with_capacity(rows.len());
    for (one, row) in asked.iter().zip(rows) {
        shown.push(Shown {
            changes: store.would_change_to(&row.address, one.decision)?,
            sender: row.id,
            decision: one.decision,
            current: row.decision,
            written: row.written,
            address: row.address,
            name: row.name,
        });
    }
    Ok(Ok(shown))
}

fn preview_changed() -> CommandError {
    CommandError::new(
        "PREVIEW_CHANGED",
        "a sender of the batch changed since its preview was read. Nothing was decided.",
    )
    .with_retryable(false)
    .with_suggestion("Read it again with mail-sender-screen-batch-show and ask the person again.")
}

fn preview_too_large() -> CommandError {
    CommandError::new(
        "PREVIEW_TOO_LARGE",
        "the batch's preview exceeds what one call or one confirmation can show whole",
    )
    .with_retryable(false)
    .with_suggestion("Split the decisions into smaller batches.")
}

/// Whether `preview` fits `room`, an MCP reply and Loam's confirmation.
fn shows_whole(preview: &Value, room: usize) -> bool {
    fits(preview, room)
        && crate::reply_size(&success(preview.clone()), Some(CommandInterface::Mcp))
            <= MAX_PREVIEW_MCP_BYTES
        && afd::canonical_json(preview).is_ok_and(|text| text.len() <= SHELL_MAX_BYTES)
}

/// The preview of `asked`, checked as the batch checks it: its senders and
/// screening ([`read`]), then `digest` when one is named
/// (`PREVIEW_CHANGED`), then its size (`PREVIEW_TOO_LARGE`).
fn previewed(
    store: &Store,
    asked: &[Asked],
    digest: Option<&str>,
    room: usize,
) -> Result<Result<(Vec<Shown>, Value), CommandError>, StoreError> {
    let shown = match read(store, asked)? {
        Ok(shown) => shown,
        Err(error) => return Ok(Err(error)),
    };
    let preview = preview_json(&shown);
    if digest.is_some_and(|digest| preview["digest"] != digest) {
        return Ok(Err(preview_changed()));
    }
    if !shows_whole(&preview, room) {
        return Ok(Err(preview_too_large()));
    }
    Ok(Ok((shown, preview)))
}

/// The batch's `digest`, which the registry has checked is there.
fn digest_of(input: &Value) -> Result<&str, Box<CommandError>> {
    input.get("digest").and_then(Value::as_str).ok_or_else(|| {
        invalid(
            "`digest` is required",
            "Read the batch with mail-sender-screen-batch-show and pass its `digest`.",
        )
    })
}

/// Checks a batch before the approval middleware holds it, so a batch the
/// engine would refuse, or whose preview has changed, never issues an
/// approval token.
#[must_use]
pub fn pre_approval_check(engine: &Engine, input: &Value) -> Option<CommandError> {
    let asked = match asked(input) {
        Ok(asked) => asked,
        Err(error) => return Some(*error),
    };
    let digest = match digest_of(input) {
        Ok(digest) => digest,
        Err(error) => return Some(*error),
    };
    let room = usize::try_from(SHOW_BUDGET).unwrap_or(usize::MAX);
    match engine.with_store(|store| previewed(store, &asked, Some(digest), room)) {
        Ok(Ok(_)) => None,
        Ok(Err(error)) => Some(error),
        Err(error) => Some(store_failure(&error)),
    }
}

fn counted(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// What the person is asked to approve for a batch: how many senders, each
/// decision by its count, and how many held messages change class, with no
/// address or name, which came from mail (the engine's 3.5). A batch that
/// cannot be decided now says so: the command refuses it even if approved.
#[must_use]
pub fn approval_summary(engine: &Engine, input: &Value) -> Option<String> {
    let asked = asked(input).ok()?;
    let of =
        |decision: Option<Decision>| asked.iter().filter(|one| one.decision == decision).count();
    let mut what = Vec::new();
    let ins = of(Some(Decision::In));
    if ins > 0 {
        let whose = if ins == 1 { "its" } else { "their" };
        what.push(format!(
            "screen in {}, so {whose} mail is known",
            counted(ins, "sender", "senders")
        ));
    }
    for (n, words) in [
        (of(Some(Decision::Out)), "block"),
        (of(None), "take back the decision on"),
    ] {
        if n > 0 {
            what.push(format!("{words} {}", counted(n, "sender", "senders")));
        }
    }
    let senders = counted(asked.len(), "sender", "senders");
    let changes = engine
        .with_store(|store| {
            Ok(read(store, &asked)?
                .map(|shown| shown.iter().map(|one| one.changes).sum::<u64>())
                .map_err(|error| error.code))
        })
        .ok()?;
    Some(match changes {
        Ok(changes) => format!(
            "Decide on {senders}: {}; {} held {} class",
            what.join("; "),
            changes,
            if changes == 1 {
                "message changes"
            } else {
                "messages change"
            }
        ),
        Err(code) => {
            format!("Decide on {senders}, which cannot be done now ({code}): nothing will change")
        }
    })
}

/// The longest decision word, `undecided`: a longer one is refused before
/// the handler, so no caller text past it reaches the journal.
const LONGEST_DECISION: usize = 9;

/// `decisions`, each item's two keys declared, so the registry drops any
/// other key before the handler and the journal see the input. Neither is
/// required here: a missing one is the handler's `INVALID_INPUT`, in E3's
/// words.
fn decisions_parameter() -> CommandParameter {
    let properties = HashMap::from([
        (
            "sender".to_string(),
            JsonSchema {
                schema_type: Some(JsonSchemaType::Integer),
                ..JsonSchema::default()
            },
        ),
        (
            "decision".to_string(),
            JsonSchema {
                schema_type: Some(JsonSchemaType::String),
                max_length: Some(LONGEST_DECISION),
                ..JsonSchema::default()
            },
        ),
    ]);
    // In the schema too: an MCP client reads a parameter's own schema whole,
    // and its description only when it has none.
    let description = format!(
        "1 to {MOST_DECISIONS} decisions, each {{ sender, decision }}: a sender's id from mail-sender-list, and in, out or undecided"
    );
    CommandParameter {
        schema: Some(JsonSchema {
            schema_type: Some(JsonSchemaType::Array),
            description: Some(description.clone()),
            items: Some(Box::new(JsonSchema {
                schema_type: Some(JsonSchemaType::Object),
                properties: Some(properties),
                ..JsonSchema::default()
            })),
            ..JsonSchema::default()
        }),
        ..parameter("decisions", JsonSchemaType::Array, &description, true)
    }
}

struct Show {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Show {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let asked = match asked(&input) {
            Ok(asked) => asked,
            Err(error) => return failure(*error),
        };
        let digest = input.get("digest").and_then(Value::as_str);
        let room = budget(&context, SHOW_BUDGET);
        match self
            .engine
            .with_store(|store| previewed(store, &asked, digest, room))
        {
            Ok(Ok((_, preview))) => success(preview),
            Ok(Err(error)) => failure(error),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-sender-screen-batch-show`: the preview of a batch of decisions on
/// senders, for the person's confirmation, or the error the batch would
/// give before its hold. With a `digest`, `PREVIEW_CHANGED` when it is not
/// the preview's now.
#[must_use]
pub fn show(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        SHOW,
        "Preview a batch of decisions on senders: each sender's decision now, what changes, and its address and name as written in its mail",
        vec![
            decisions_parameter(),
            digest_parameter(
                "Optional digest to check against the preview now",
                false,
            ),
        ],
        Show { engine },
    )
    .with_output_budget(SHOW_BUDGET, SHOW_BUDGET)
    .with_expose(read_exposure())
}

/// The batch's result: each decision with the one before it (which undoes
/// it) and how many held messages changed class, and their total.
fn result_json(shown: &[Shown], decided: &[Decided]) -> Value {
    let decisions: Vec<Value> = shown
        .iter()
        .zip(decided)
        .map(|(one, decided)| decided_json(&one.address, one.decision, decided))
        .collect();
    let changed: u64 = decided.iter().map(|decided| decided.changed).sum();
    json!({ "decisions": decisions, "changed": changed })
}

struct Batch {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Batch {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        // The approval middleware has held every call without the person's
        // evidence; this is the same rule again, as the four released before
        // it keep it.
        if !person_at_terminal(&context) && !crate::is_approver(&self.engine, &context) {
            return failure(
                CommandError::new(
                    "PERSON_REQUIRED",
                    "`mail-sender-screen-batch` is a person's command and must be approved at a terminal or through an approver",
                )
                .with_suggestion(
                    "Run it at a terminal, or decide in Loam, which shows the person the preview and asks. An agent can suggest a decision with mail-sender-suggest.",
                ),
            );
        }
        let asked = match asked(&input) {
            Ok(asked) => asked,
            Err(error) => return failure(*error),
        };
        let digest = match digest_of(&input) {
            Ok(digest) => digest,
            Err(error) => return failure(*error),
        };
        let room = usize::try_from(SHOW_BUDGET).unwrap_or(usize::MAX);
        let now = context.clock().now();
        // Checked again and recorded under one hold of the store, and in one
        // transaction: nothing changes between the check and the change, and
        // every decision is recorded or none is.
        let done = self.engine.with_store(|store| {
            let shown = match previewed(store, &asked, Some(digest), room)? {
                Ok((shown, _)) => shown,
                Err(error) => return Ok(Err(error)),
            };
            let decisions: Vec<(String, Option<Decision>)> = shown
                .iter()
                .map(|one| (one.address.clone(), one.decision))
                .collect();
            let decided = store.decide_all(&decisions, now)?;
            Ok(Ok(result_json(&shown, &decided)))
        });
        match done {
            Ok(Ok(result)) => success(result),
            Ok(Err(error)) => failure(error),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-sender-screen-batch`: the person's decisions on up to
/// [`MOST_DECISIONS`] known senders, in, out or undecided, all recorded or
/// none. Held for approval every time and released over MCP (the app's
/// amendment, E3): the command line reads the preview and asks, and Loam
/// shows the person `mail-sender-screen-batch-show`. Undone by a batch of
/// each sender's `previous`.
#[must_use]
pub fn batch(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        BATCH,
        "Record the person's decisions on a batch of senders, in, out or undecided, after its preview",
        vec![
            decisions_parameter(),
            digest_parameter(
                "The preview's digest from mail-sender-screen-batch-show",
                true,
            ),
        ],
        Batch { engine },
    )
    .as_mutation()
    .with_confirm_prompt("Record these decisions on senders")
    .with_approval(ApprovalPolicy::Required)
    .with_expose(released_exposure())
}

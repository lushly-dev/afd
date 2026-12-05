//! What a caller does with an operation once it is made (the
//! specification's 9.1, 9.3 and 9.4): `mail-operation-list` and `-show`
//! read them; `-resume` carries on a stopped one with its frozen set, never
//! resolving its query again; `-cancel` stops one after the batch in hand;
//! `-undo` puts back what one changed, from the places and states it
//! recorded, as an operation of its own; and `-approve` and `-dismiss`
//! decide a proposal.
//!
//! An agent's or a script's resume or undo is under the person's policy by
//! its size, as a change is: over it, it is a proposal (M28). Anyone may
//! cancel. A proposal runs only when the person approves it at the terminal,
//! after its preview: the command, the proposer, the query, and the counts
//! by account, mailbox and class, with a line of its own for mail from
//! senders the person knows. The person or its proposer may dismiss it.
//! Results hold ids, counts and the engine's words, and text from mail only
//! in parts labelled as content.

use std::sync::Arc;

use afd::{
    ApprovalPolicy, CommandContext, CommandDefinition, CommandError, CommandHandler,
    CommandInterface, CommandResult, JsonSchemaType, failure, success,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use crate::changes::{
    accounts_for_mailboxes, beyond_policy, carry_out, proposal_room, proposed, spans_accounts,
};
use crate::commands::{released_exposure, store_failure};
use crate::engine::Engine;
use crate::operate::{normalized_asked, operation_json};
use crate::read::{
    MOST_BUDGET, budget, fits, integer, limit, parameter, read_exposure, required, too_small,
};
use crate::screening::{not_ready, person_at_terminal, proposer_json, proposer_of};
use crate::store::{
    Action, ApprovalRefusal, Kind, NewItem, NewOperation, OperationItem, OperationRow,
    OperationState, PlacesIn, Proposer, Role, Step, Store, StoreError, TokenRow,
};

/// The name of the command that shows an operation or its proposal preview.
pub const SHOW: &str = "mail-operation-show";

/// The name of the command that undoes an operation.
pub const UNDO: &str = "mail-operation-undo";

/// The name of the command that resumes one.
pub const RESUME: &str = "mail-operation-resume";

/// The name of the command that approves a proposal.
pub const APPROVE: &str = "mail-operation-approve";

/// Default and maximum output budget for `mail-operation-show` in both forms
/// (plugin.spec.md, section 6).
const SHOW_BUDGET: u64 = MOST_BUDGET;

/// Largest MCP reply size a preview may take: 3.5 MiB, leaving 0.5 MiB under
/// the 4 MiB ceiling for the MCP envelope (plugin.spec.md, section 6).
const MAX_PREVIEW_MCP_BYTES: usize = 3_670_016;

fn not_found(id: i64) -> CommandError {
    CommandError::new("OPERATION_NOT_FOUND", format!("there is no operation {id}"))
        .with_suggestion("Run `loam-mail mail-operation-list` to see the operations.")
}

/// A list's cursor: an id, or for the proposals, when the last was proposed
/// and its id.
fn parse_list_cursor(text: &str, proposed: bool) -> Option<(i64, i64)> {
    if proposed {
        let (at, id) = text.split_once(':')?;
        Some((at.parse().ok()?, id.parse().ok()?))
    } else {
        Some((0, text.parse().ok()?))
    }
}

fn bad_cursor() -> CommandError {
    CommandError::new("INVALID_INPUT", "`cursor` is not one this command gave").with_suggestion(
        "Pass the `nextCursor` of the result before, with the same `proposed`, or none.",
    )
}

/// No proposal has the id named (12.3).
fn no_proposal(id: i64) -> CommandError {
    CommandError::new("PROPOSAL_NOT_OPEN", format!("there is no operation {id}")).with_suggestion(
        "Run `loam-mail mail-operation-list` with `proposed` to see the proposals waiting.",
    )
}

/// Operation `id`, or its failure.
fn named(store: &Store, id: i64) -> Result<Result<OperationRow, CommandError>, StoreError> {
    Ok(store.operation(id)?.ok_or_else(|| not_found(id)))
}

struct List {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for List {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        // An operation's id; for the proposals, when it was proposed and its
        // id, since a resume proposed keeps an older id.
        let cursor = match input.get("cursor") {
            None | Some(Value::Null) => None,
            Some(value) => match value.as_str() {
                Some(text) => Some(text.to_string()),
                None => return failure(bad_cursor()),
            },
        };
        let limit = match limit(&input, 20, 100) {
            Ok(limit) => limit,
            Err(error) => return failure(*error),
        };
        let only_proposed = match input.get("proposed") {
            None | Some(Value::Null) => false,
            Some(value) => match value.as_bool() {
                Some(proposed) => proposed,
                None => {
                    return failure(
                        CommandError::new("INVALID_INPUT", "`proposed` is true or false")
                            .with_suggestion("Pass true to list only the proposals waiting."),
                    );
                }
            },
        };
        let before = match &cursor {
            None => None,
            Some(text) => match parse_list_cursor(text, only_proposed) {
                Some(before) => Some(before),
                None => return failure(bad_cursor()),
            },
        };
        let now = context.clock().now();
        let listed = self.engine.with_store(|store| {
            store.expire_proposals(now)?;
            let rows = if only_proposed {
                store.proposals(before, limit + 1)?
            } else {
                store.operations(before.map(|(_, id)| id), limit + 1)?
            };
            let tokens = store.tokens()?;
            let mut listed = Vec::with_capacity(rows.len());
            for row in &rows {
                let counts = store.operation_counts(row.id)?;
                let cursor = match (&row.proposal, only_proposed) {
                    (Some(proposal), true) => format!("{}:{}", proposal.proposed_at, row.id),
                    _ => row.id.to_string(),
                };
                listed.push((cursor, operation_json(row, &counts, &tokens)));
            }
            Ok(listed)
        });
        let mut listed = match listed {
            Ok(listed) => listed,
            Err(error) => return failure(store_failure(&error)),
        };
        let next = (listed.len() > limit as usize).then(|| {
            listed.truncate(limit as usize);
            listed.last().map(|(cursor, _)| cursor.clone())
        });
        success(json!({
            "operations": listed.into_iter().map(|(_, value)| value).collect::<Vec<_>>(),
            "nextCursor": next.flatten(),
        }))
    }
}

/// `mail-operation-list`: the operations, newest first.
#[must_use]
pub fn list(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-operation-list",
        "List the changes made to mail at the provider, newest first, with their counts",
        vec![
            parameter(
                "cursor",
                JsonSchemaType::String,
                "The `nextCursor` of the page before",
                false,
            ),
            parameter(
                "limit",
                JsonSchemaType::Integer,
                "How many to list, 1 to 100; 20 by default",
                false,
            ),
            parameter(
                "proposed",
                JsonSchemaType::Boolean,
                "true to list only the proposals that wait for the person, the most recently proposed first",
                false,
            ),
        ],
        List { engine },
    )
    .with_expose(read_exposure())
}

/// An item as `mail-operation-show` gives it: ids and its step.
fn item_json(item: &OperationItem) -> Value {
    json!({
        "message": item.message,
        "mailbox": item.mailbox,
        "toMailbox": item.to_mailbox,
        "step": item.step.as_str(),
    })
}

/// A cursor over items: the place of the last one given.
fn item_cursor(item: &OperationItem) -> String {
    format!("{}:{}:{}", item.mailbox, item.validity, item.provider_id)
}

fn parse_item_cursor(text: &str) -> Option<(i64, String, String)> {
    let mut parts = text.splitn(3, ':');
    let mailbox = parts.next()?.parse().ok()?;
    let validity = parts.next()?.to_string();
    let provider_id = parts.next()?.to_string();
    Some((mailbox, validity, provider_id))
}

struct Show {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Show {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        let asked_digest = match optional_digest(&input) {
            Ok(digest) => digest,
            Err(error) => return failure(*error),
        };
        let now = context.clock().now();
        // Preview-only form (plugin.spec.md, sections 6 and 7): returns the
        // proposal's stable preview without `items`, `nextCursor`, or `refused`,
        // and refuses a non-matching digest with `PREVIEW_CHANGED`.
        if let Some(expected_digest) = asked_digest {
            let previewed = self.engine.with_store(|store| {
                store.expire_proposals(now)?;
                let Some(row) = store.operation(id)? else {
                    return Ok(Err(no_proposal(id)));
                };
                if let Some(error) = approvable(store, &row, now)? {
                    return Ok(Err(error));
                }
                let digest = store.proposal_digest(&row)?;
                if digest != expected_digest {
                    return Ok(Err(preview_changed()));
                }
                let tokens = store.tokens()?;
                let value = preview_only_json(store, &row, &tokens, &digest)?;
                Ok(Ok(value))
            });
            let value = match previewed {
                Ok(Ok(value)) => value,
                Ok(Err(error)) => return failure(error),
                Err(error) => return failure(store_failure(&error)),
            };
            let max_bytes = budget(&context, SHOW_BUDGET);
            if !fits(&value, max_bytes)
                || crate::reply_size(&success(value.clone()), Some(CommandInterface::Mcp))
                    > MAX_PREVIEW_MCP_BYTES
            {
                return failure(preview_too_large());
            }
            return success(value);
        }
        let after = match input.get("cursor") {
            None | Some(Value::Null) => None,
            Some(value) => match value.as_str().and_then(parse_item_cursor) {
                Some(after) => Some(after),
                None => {
                    return failure(
                        CommandError::new("INVALID_INPUT", "`cursor` is not one this command gave")
                            .with_suggestion(
                                "Pass the `nextCursor` of the result before, or none.",
                            ),
                    );
                }
            },
        };
        let limit = match limit(&input, 50, 500) {
            Ok(limit) => limit,
            Err(error) => return failure(*error),
        };
        let shown = self.engine.with_store(|store| {
            store.expire_proposals(now)?;
            let row = match named(store, id)? {
                Ok(row) => row,
                Err(error) => return Ok(Err(error)),
            };
            let counts = store.operation_counts(id)?;
            let tokens = store.tokens()?;
            let items = store.operation_items(
                id,
                after.as_ref().map(|(mailbox, validity, provider_id)| {
                    (*mailbox, validity.as_str(), provider_id.as_str())
                }),
                limit + 1,
            )?;
            let is_proposal = row.state == OperationState::Proposed;
            let mut value = operation_json(&row, &counts, &tokens);
            if is_proposal {
                value["preview"] = preview_json(store, &row, now)?;
            }
            Ok(Ok((value, items, is_proposal)))
        });
        let (mut value, mut items, is_proposal) = match shown {
            Ok(Ok(shown)) => shown,
            Ok(Err(error)) => return failure(error),
            Err(error) => return failure(store_failure(&error)),
        };
        let next = (items.len() > limit as usize).then(|| {
            items.truncate(limit as usize);
            items.last().map(item_cursor)
        });
        value["items"] = json!(items.iter().map(item_json).collect::<Vec<_>>());
        value["nextCursor"] = json!(next.flatten());
        let max_bytes = budget(&context, SHOW_BUDGET);
        if is_proposal {
            if !fits(&value, max_bytes)
                || crate::reply_size(&success(value.clone()), Some(CommandInterface::Mcp))
                    > MAX_PREVIEW_MCP_BYTES
            {
                return failure(preview_too_large());
            }
        } else if !fits(&value, max_bytes) {
            return failure(too_small(max_bytes));
        }
        success(value)
    }
}

/// `mail-operation-show`: one operation, its counts, and a page of what it
/// did to each message.
#[must_use]
pub fn show(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        SHOW,
        "Show one change to mail: its state, its counts and the step each message reached; for a proposal, what the person reads before approving it",
        vec![
            parameter(
                "operation",
                JsonSchemaType::Integer,
                "The operation's id",
                true,
            ),
            parameter(
                "cursor",
                JsonSchemaType::String,
                "The `nextCursor` of the page of items before",
                false,
            ),
            parameter(
                "limit",
                JsonSchemaType::Integer,
                "How many items to give, 1 to 500; 50 by default",
                false,
            ),
            digest_parameter(
                "Optional proposal digest; when given, returns the preview alone and fails with PREVIEW_CHANGED if it does not match",
                false,
            ),
        ],
        Show { engine },
    )
    .with_output_budget(SHOW_BUDGET, SHOW_BUDGET)
    .with_expose(read_exposure())
}

struct Resume {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Resume {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        if self.engine.operation_busy(id) {
            return failure(busy(id));
        }
        let creator = proposer_of(&context);
        let now = context.clock().now();
        let resumed = self.engine.with_store(|store| {
            store.expire_proposals(now)?;
            let row = match named(store, id)? {
                Ok(row) => row,
                Err(error) => return Ok(Err(error)),
            };
            if row.state == OperationState::Running {
                return Ok(Err(busy(id)));
            }
            if let Some(error) = proposal_state(&row) {
                return Ok(Err(error));
            }
            if let Some(undo) = store.undo_proposed(id)? {
                return Ok(Err(undo_waits(id, undo)));
            }
            if let Some(undo) = row.undone_by {
                return Ok(Err(CommandError::new(
                    "INVALID_INPUT",
                    format!("operation {id} was undone by operation {undo}, and is not carried on"),
                )
                .with_suggestion("Make the change again, if it is still wanted.")));
            }
            let counts = store.operation_counts(id)?;
            if row.state == OperationState::Done || counts.waiting == 0 {
                return Ok(Err(CommandError::new(
                    "INVALID_INPUT",
                    format!("operation {id} is done: nothing is left to carry on"),
                )
                .with_suggestion(
                    "Run `loam-mail mail-operation-show` to see what it did.",
                )));
            }
            // M36: an agent or a script never resumes an operation whose open
            // items span more than one account, whether or not any account is
            // guarded.
            let accounts = store.operation_open_accounts(id)?;
            if creator.kind != "human" && accounts.len() > 1 {
                return Ok(Err(spans_accounts()));
            }
            let single_account = (accounts.len() == 1).then(|| accounts[0]);
            // An operation this caller already made and was charged for is not
            // counted twice against its day; resuming another caller's (e.g. a
            // human's) stopped trash operation still checks this caller's daily
            // trash budget.
            let already_charged = row.charged && row.creator == creator;
            if let Some(why) = beyond_policy(
                store,
                &creator,
                single_account,
                row.kind,
                counts.waiting,
                !already_charged,
                now,
            )? {
                if let Some(error) = proposal_room(store, &creator, now)? {
                    return Ok(Err(error));
                }
                store.propose_resume(id, &creator, now)?;
                return Ok(Ok(Err(why)));
            }
            store.set_operation_state(id, OperationState::Running, None, now)?;
            Ok(Ok(Ok(counts.waiting)))
        });
        let waiting = match resumed {
            Ok(Ok(Ok(waiting))) => waiting,
            Ok(Ok(Err(why))) => return proposed(&self.engine, id, &why),
            Ok(Err(error)) => return failure(error),
            Err(error) => return failure(store_failure(&error)),
        };
        carry_out(&self.engine, id, waiting, &context).await
    }
}

/// An operation that runs, which an undo waits for.
fn running(id: i64) -> CommandError {
    CommandError::new("WORK_RUNNING", format!("operation {id} runs now"))
        .with_suggestion(
            "Stop it with mail-operation-cancel and wait for the batch in hand, then undo what it did.",
        )
        .with_retryable(true)
}

fn busy(id: i64) -> CommandError {
    CommandError::new("WORK_RUNNING", format!("operation {id} runs already"))
        .with_suggestion("Wait for it: `mail-operation-show` reports how far it has come.")
        .with_retryable(true)
}

/// `mail-operation-resume`: carries on a stopped operation from the step
/// each message reached.
#[must_use]
pub fn resume(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        RESUME,
        "Carry on a stopped change to mail from where each message reached, with the same messages",
        vec![parameter(
            "operation",
            JsonSchemaType::Integer,
            "The operation's id",
            true,
        )],
        Resume { engine },
    )
    .as_mutation()
    .with_expose(read_exposure())
}

struct Cancel {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Cancel {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        let cancelled = self.engine.with_store(|store| {
            let row = match named(store, id)? {
                Ok(row) => row,
                Err(error) => return Ok(Err(error)),
            };
            let asked = store.ask_operation_stop(id)?;
            let counts = store.operation_counts(id)?;
            let tokens = store.tokens()?;
            let row = store.operation(id)?.unwrap_or(row);
            let mut value = operation_json(&row, &counts, &tokens);
            // Whether it was running: it stops after the batch in hand.
            value["stopping"] = json!(asked);
            Ok(Ok(value))
        });
        match cancelled {
            Ok(Ok(value)) => success(value),
            Ok(Err(error)) => failure(error),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-operation-cancel`: stops an operation after the batch in hand.
#[must_use]
pub fn cancel(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-operation-cancel",
        "Stop a change to mail after the batch in hand; it can be resumed or undone",
        vec![parameter(
            "operation",
            JsonSchemaType::Integer,
            "The operation's id",
            true,
        )],
        Cancel { engine },
    )
    .as_mutation()
    .with_expose(read_exposure())
}

/// What undoing `row` does to each message it changed: the inverse of its
/// action, from the places and states it recorded.
fn inverse(row: &OperationRow, done: &[OperationItem]) -> (Action, Vec<NewItem>) {
    let action = match row.action {
        Action::Move => Action::Move,
        Action::Copy => Action::Remove,
        Action::Remove => Action::Copy,
        Action::Flags => Action::Flags,
    };
    let mut items = Vec::with_capacity(done.len());
    for item in done {
        let undo = match row.action {
            // From where it went, back to where it was. For a removed copy,
            // from the message it was copied from, into the mailbox the copy
            // was in. For a copy, the copy goes while its original stays.
            Action::Move | Action::Remove => {
                let (Some(to), Some(validity), Some(provider_id)) = (
                    item.to_mailbox,
                    item.to_validity.clone(),
                    item.to_provider_id.clone(),
                ) else {
                    continue;
                };
                NewItem {
                    mailbox: to,
                    validity,
                    provider_id,
                    message: item.message,
                    to_mailbox: Some(item.mailbox),
                    to_validity: None,
                    to_provider_id: None,
                    flags_wanted: None,
                    step: Step::Waiting,
                }
            }
            Action::Copy => {
                let (Some(to), Some(validity), Some(provider_id)) = (
                    item.to_mailbox,
                    item.to_validity.clone(),
                    item.to_provider_id.clone(),
                ) else {
                    continue;
                };
                NewItem {
                    mailbox: to,
                    validity,
                    provider_id,
                    message: item.message,
                    to_mailbox: Some(item.mailbox),
                    to_validity: Some(item.validity.clone()),
                    to_provider_id: Some(item.provider_id.clone()),
                    flags_wanted: None,
                    step: Step::Waiting,
                }
            }
            Action::Flags => {
                let (Some(before), Some(wanted)) = (&item.flags_before, &item.flags_wanted) else {
                    continue;
                };
                let wanted: serde_json::Map<String, Value> =
                    serde_json::from_str(wanted).unwrap_or_default();
                let back: serde_json::Map<String, Value> = wanted
                    .keys()
                    .map(|flag| (flag.clone(), json!(before.contains(flag))))
                    .collect();
                NewItem {
                    mailbox: item.mailbox,
                    validity: item.validity.clone(),
                    provider_id: item.provider_id.clone(),
                    message: item.message,
                    to_mailbox: None,
                    to_validity: None,
                    to_provider_id: None,
                    flags_wanted: Some(Value::Object(back).to_string()),
                    step: Step::Waiting,
                }
            }
        };
        items.push(undo);
    }
    (action, items)
}

struct Undo {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Undo {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        if self.engine.operation_busy(id) {
            return failure(running(id));
        }
        let creator = proposer_of(&context);
        let now = context.clock().now();
        let made = self.engine.with_store(|store| {
            store.expire_proposals(now)?;
            let row = match named(store, id)? {
                Ok(row) => row,
                Err(error) => return Ok(Err(error)),
            };
            if row.state == OperationState::Running {
                return Ok(Err(running(id)));
            }
            if let Some(error) = proposal_state(&row) {
                return Ok(Err(error));
            }
            if let Some(undo) = store.undo_proposed(id)? {
                return Ok(Err(undo_waits(id, undo)));
            }
            if let Some(undo) = row.undone_by {
                return Ok(Err(CommandError::new(
                    "INVALID_INPUT",
                    format!("operation {id} was undone already, by operation {undo}"),
                )
                .with_suggestion(
                    "Resume that undo if it stopped, or undo it to make the change again.",
                )));
            }
            // A message part-way through a step (copied and its original not
            // yet removed, or flagged to be) is finished first: undone from
            // there, an original flagged to be deleted would stay so, and
            // another client could remove it for good.
            let counts = store.operation_counts(id)?;
            if counts.midway > 0 {
                return Ok(Err(CommandError::new(
                    "INVALID_INPUT",
                    format!(
                        "operation {id} stopped with {} places part-way through a step; they are finished before it is undone",
                        counts.midway
                    ),
                )
                .with_suggestion(
                    "Resume it with mail-operation-resume until those places are finished (mail-operation-cancel stops it after the batch in hand), then undo it.",
                )));
            }
            let done = store.operation_done_items(id)?;
            let (action, mut items) = inverse(&row, &done);
            // An undo that moves mail out of a trash or spam whose provider
            // states how long it keeps mail there is refused once that time
            // has passed for every message: counted from when the operation
            // last stopped or ended, the latest any of them went there.
            // Before then it acts on what the provider still holds, and a
            // message the provider deleted is reported missing, as it is when
            // an undo made in time is approved or resumed later.
            let began = row.started_at.unwrap_or(row.created_at);
            let went = row.ended_at.unwrap_or(began);
            let mut past = 0u64;
            let mut days = 0;
            for account in store.accounts()? {
                let Some(kept) = crate::provider::trash_kept_for(&account.provider) else {
                    continue;
                };
                if action != Action::Move || now < went.saturating_add(kept) {
                    continue;
                }
                let trash: Vec<i64> = store
                    .mailboxes(account.id)?
                    .into_iter()
                    .filter(|mailbox| matches!(mailbox.role, Role::Trash | Role::Junk))
                    .map(|mailbox| mailbox.id.0)
                    .collect();
                let here = items
                    .iter()
                    .filter(|item| trash.contains(&item.mailbox))
                    .count() as u64;
                if here > 0 {
                    past += here;
                    days = kept / (24 * 60 * 60 * 1000);
                }
            }
            if past > 0 {
                return Ok(Err(CommandError::new(
                    "UNDO_NOT_POSSIBLE",
                    format!(
                        "operation {id} put {past} messages in a trash or spam the provider empties after {days} days, and that time has passed; they may be deleted for good"
                    ),
                )
                .with_suggestion(
                    "Search for the messages with mail-search; any the provider still holds can be moved with mail-label.",
                )));
            }
            // A message a later change moved away and back has a new id
            // where it was: it is undone from where the store shows it now,
            // at a place first seen after this operation began. A place
            // another item holds already is not taken twice; that item stays
            // where it was recorded, and is found missing.
            let mut taken: std::collections::HashSet<(i64, String, String)> = items
                .iter()
                .map(|item| (item.mailbox, item.validity.clone(), item.provider_id.clone()))
                .collect();
            for item in &mut items {
                let Some(message) = item.message else {
                    continue;
                };
                let Some((validity, provider_id)) =
                    store.place_now(message, item.mailbox, &item.validity, &item.provider_id, began)?
                else {
                    continue;
                };
                if validity == item.validity && provider_id == item.provider_id {
                    continue;
                }
                if taken.insert((item.mailbox, validity.clone(), provider_id.clone())) {
                    item.validity = validity;
                    item.provider_id = provider_id;
                }
            }
            let messages = items.len() as u64;
            // An undo that moves mail into the trash, or junk, counts as
            // trash.
            let mut all_mailboxes = Vec::new();
            let mut trash_boxes = Vec::new();
            for account in store.accounts()? {
                for mailbox in store.mailboxes(account.id)? {
                    if matches!(mailbox.role, Role::Trash | Role::Junk) {
                        trash_boxes.push(mailbox.id.0);
                    }
                    all_mailboxes.push((account.id, mailbox));
                }
            }
            // M36: an agent or a script never undoes an operation spanning more
            // than one account, whether or not any account is guarded.
            let accounts =
                accounts_for_mailboxes(&all_mailboxes, items.iter().map(|item| item.mailbox));
            if creator.kind != "human" && accounts.len() > 1 {
                return Ok(Err(spans_accounts()));
            }
            let single_account = (accounts.len() == 1).then(|| accounts[0]);
            let kind = if action == Action::Move
                && items
                    .iter()
                    .any(|item| item.to_mailbox.is_some_and(|to| trash_boxes.contains(&to)))
            {
                Kind::Trash
            } else {
                Kind::Change
            };
            // Over the policy, the undo is a proposal.
            let over = beyond_policy(store, &creator, single_account, kind, messages, true, now)?;
            if over.is_some()
                && let Some(error) = proposal_room(store, &creator, now)?
            {
                return Ok(Err(error));
            }
            let undo = store.create_operation(
                &NewOperation {
                    command: UNDO.to_string(),
                    action,
                    kind,
                    asked: json!({ "operation": id }).to_string(),
                    undo_of: Some(id),
                    selection: None,
                    query: None,
                    creator: creator.clone(),
                    messages,
                    items,
                    proposed: over.is_some(),
                },
                now,
            )?;
            Ok(Ok((undo.id, messages, over)))
        });
        let (undo, messages, over) = match made {
            Ok(Ok(made)) => made,
            Ok(Err(error)) => return failure(error),
            Err(error) => return failure(store_failure(&error)),
        };
        if let Some(why) = over {
            return proposed(&self.engine, undo, &why);
        }
        carry_out(&self.engine, undo, messages, &context).await
    }
}

/// `mail-operation-undo`: puts back what an operation changed, as an
/// operation of its own.
#[must_use]
pub fn undo(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        UNDO,
        "Undo a change to mail: put each message it changed back where and as it was",
        vec![parameter(
            "operation",
            JsonSchemaType::Integer,
            "The operation's id",
            true,
        )],
        Undo { engine },
    )
    .as_mutation()
    .with_expose(read_exposure())
}

/// Why an operation in a proposal's state cannot be resumed or undone, or
/// `None` for one in any other.
fn proposal_state(row: &OperationRow) -> Option<CommandError> {
    let id = row.id;
    match row.state {
        OperationState::Proposed => Some(
            CommandError::new(
                "INVALID_INPUT",
                format!("operation {id} is a proposal that waits for the person's approval"),
            )
            .with_suggestion(
                "The person approves it with mail-operation-approve at the terminal; mail-operation-dismiss withdraws it.",
            ),
        ),
        OperationState::Dismissed | OperationState::Expired => Some(
            CommandError::new(
                "INVALID_INPUT",
                format!(
                    "operation {id} was a proposal that was {} and changed nothing",
                    row.state.as_str()
                ),
            )
            .with_suggestion("Make the change again, if it is still wanted."),
        ),
        OperationState::Running | OperationState::Stopped | OperationState::Done => None,
    }
}

/// An undo of operation `id` waits for the person.
fn undo_waits(id: i64, undo: i64) -> CommandError {
    CommandError::new(
        "INVALID_INPUT",
        format!("an undo of operation {id}, operation {undo}, waits for the person's approval"),
    )
    .with_suggestion(format!(
        "The person approves or dismisses operation {undo} first, with mail-operation-approve or mail-operation-dismiss."
    ))
}

/// The proposal named is not open.
fn not_open_state(id: i64, state: OperationState) -> CommandError {
    let words = match state {
        OperationState::Dismissed | OperationState::Expired => {
            format!("operation {id} was a proposal, and was {}", state.as_str())
        }
        other => format!(
            "operation {id} is not a proposal waiting for the person: it is {}",
            other.as_str()
        ),
    };
    CommandError::new("PROPOSAL_NOT_OPEN", words).with_suggestion(
        "Run `loam-mail mail-operation-list` with `proposed` to see the proposals waiting.",
    )
}

/// The proposal named is not open.
fn not_open(row: &OperationRow) -> CommandError {
    not_open_state(row.id, row.state)
}

/// Whether proposal `row` can be approved now: it is open, the operation an
/// undo would undo is still as it was, and screening can be read for the
/// preview's classes.
fn approvable(
    store: &Store,
    row: &OperationRow,
    now: i64,
) -> Result<Option<CommandError>, StoreError> {
    let open = row.state == OperationState::Proposed
        && row
            .proposal
            .as_ref()
            .is_some_and(|proposal| proposal.expires_at > now);
    if !open {
        return Ok(Some(not_open(row)));
    }
    if let Some(original) = row.undo_of {
        let Some(original) = store.operation(original)? else {
            return Ok(Some(not_found(original)));
        };
        if original.state == OperationState::Running {
            return Ok(Some(running(original.id)));
        }
        if let Some(undo) = original.undone_by
            && undo != row.id
        {
            return Ok(Some(
                CommandError::new(
                    "INVALID_INPUT",
                    format!(
                        "operation {} was undone already, by operation {undo}",
                        original.id
                    ),
                )
                .with_suggestion("Dismiss this proposal with mail-operation-dismiss."),
            ));
        }
    }
    let readiness = store.screening_readiness()?;
    if !readiness.ready() {
        return Ok(Some(not_ready(readiness)));
    }
    Ok(None)
}

/// A mailbox and its places, as a preview gives it; its name is the
/// provider's text, labelled as content (12.1).
fn places_json(places: &PlacesIn) -> Value {
    json!({
        "mailbox": places.mailbox,
        "account": places.account,
        "provider": places.provider,
        "role": places.role.as_str(),
        "name": { "trust": "content", "text": places.name },
        "places": places.places,
    })
}

fn preview_changed() -> CommandError {
    CommandError::new(
        "PREVIEW_CHANGED",
        "The proposal changed since its preview was read. Nothing was changed.",
    )
    .with_retryable(false)
    .with_suggestion("Read it again with mail-operation-show and ask the person again.")
}

fn preview_too_large() -> CommandError {
    CommandError::new(
        "PREVIEW_TOO_LARGE",
        "The proposal's preview is too large to show whole within the reply limit. Nothing was changed.",
    )
    .with_retryable(false)
    .with_suggestion(
        "Dismiss this proposal with mail-operation-dismiss and split the change into smaller selections.",
    )
}

fn is_valid_digest(text: &str) -> bool {
    text.len() == 43
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// A preview's `digest` input: 43 characters of base64url, as `afd::input_digest` gives.
pub(crate) fn digest_parameter(description: &str, required: bool) -> afd::CommandParameter {
    let mut param = parameter("digest", JsonSchemaType::String, description, required);
    param.schema = Some(afd::JsonSchema {
        schema_type: Some(JsonSchemaType::String),
        description: Some(description.to_string()),
        min_length: Some(43),
        max_length: Some(43),
        pattern: Some("^[A-Za-z0-9_-]{43}$".to_string()),
        ..afd::JsonSchema::default()
    });
    param
}

fn optional_digest(input: &Value) -> Result<Option<String>, Box<CommandError>> {
    match input.get("digest") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if is_valid_digest(text) => Ok(Some(text.clone())),
        Some(_) => Err(Box::new(
            CommandError::new(
                "INVALID_INPUT",
                "`digest` must be a 43-character base64url digest",
            )
            .with_suggestion("Pass the `digest` returned by mail-operation-show."),
        )),
    }
}

fn required_digest(input: &Value) -> Result<String, Box<CommandError>> {
    optional_digest(input)?.ok_or_else(|| {
        Box::new(
            CommandError::new("INVALID_INPUT", "`digest` is required").with_suggestion(
                "Read the proposal with mail-operation-show and pass its `digest`.",
            ),
        )
    })
}

fn refusal_error(id: i64, refusal: ApprovalRefusal) -> CommandError {
    match refusal {
        ApprovalRefusal::Missing => no_proposal(id),
        ApprovalRefusal::NotOpen(state) => not_open_state(id, state),
        ApprovalRefusal::UndoTargetMissing(original) => not_found(original),
        ApprovalRefusal::UndoTargetRunning(original) => running(original),
        ApprovalRefusal::UndoTargetUndone {
            original,
            undone_by,
        } => CommandError::new(
            "INVALID_INPUT",
            format!("operation {original} was undone already, by operation {undone_by}"),
        )
        .with_suggestion("Dismiss this proposal with mail-operation-dismiss."),
        ApprovalRefusal::ScreeningNotReady(readiness) => not_ready(readiness),
        ApprovalRefusal::PreviewChanged => preview_changed(),
    }
}

/// Checks `mail-operation-approve` inputs, proposal state, screening readiness
/// and digest before the approval middleware holds the call, so a closed,
/// unready or stale proposal never issues an approval token (plugin.spec.md, §7).
#[must_use]
pub fn pre_approval_check(engine: &Engine, input: &Value, now: i64) -> Option<CommandError> {
    let id = match required(input, "operation") {
        Ok(id) => id,
        Err(error) => return Some(*error),
    };
    let digest = match required_digest(input) {
        Ok(digest) => digest,
        Err(error) => return Some(*error),
    };
    match engine.with_store(|store| store.check_proposal_approval(id, &digest, now)) {
        Ok(Ok(())) => None,
        Ok(Err(refusal)) => Some(refusal_error(id, refusal)),
        Err(error) => Some(store_failure(&error)),
    }
}

/// Builds the common preview counts object for proposal `row`.
fn preview_body(
    store: &Store,
    row: &OperationRow,
    digest: &str,
    approvable: bool,
    refused: Option<CommandError>,
    include_refused: bool,
) -> Result<Value, StoreError> {
    let preview = store.proposal_preview(row.id)?;
    let generation = row
        .proposal
        .as_ref()
        .map_or(0, |proposal| proposal.generation);
    let mut accounts: Vec<(i64, String, u64)> = Vec::new();
    for places in &preview.mailboxes {
        match accounts
            .iter_mut()
            .find(|(account, _, _)| *account == places.account)
        {
            Some((_, _, n)) => *n += places.places,
            None => accounts.push((places.account, places.provider.clone(), places.places)),
        }
    }
    let classes: serde_json::Map<String, Value> = preview
        .classes
        .iter()
        .map(|(class, n)| (class.clone(), json!(n)))
        .collect();
    let mut map = serde_json::Map::new();
    map.insert("approvable".to_string(), json!(approvable));
    if include_refused {
        // Why it cannot be approved now, in the engine's words.
        map.insert(
            "refused".to_string(),
            json!(refused.map(|error| json!({
                "code": error.code,
                "message": error.message,
                "retryable": error.retryable,
                "suggestion": error.suggestion,
            }))),
        );
    }
    map.insert("proposal".to_string(), json!(generation));
    map.insert("digest".to_string(), json!(digest));
    map.insert(
        "byAccount".to_string(),
        json!(
            accounts
                .iter()
                .map(|(account, provider, places)| {
                    json!({ "account": account, "provider": provider, "places": places })
                })
                .collect::<Vec<_>>()
        ),
    );
    map.insert(
        "byMailbox".to_string(),
        json!(
            preview
                .mailboxes
                .iter()
                .map(places_json)
                .collect::<Vec<_>>()
        ),
    );
    map.insert(
        "destinations".to_string(),
        json!(
            preview
                .destinations
                .iter()
                .map(places_json)
                .collect::<Vec<_>>()
        ),
    );
    // Messages, each once, by screening class; `own` is the person's own
    // mail, which has none.
    map.insert("byClass".to_string(), Value::Object(classes));
    map.insert(
        "knownSenders".to_string(),
        json!({
            "messages": preview.known_messages,
            "senders": preview.known_senders,
        }),
    );
    map.insert("unreturned".to_string(), json!(preview.unreturned));
    Ok(Value::Object(map))
}

/// What the person reads before approving proposal `row` (9.4): where its
/// messages are and go, by account and by mailbox, their classes, and how
/// many come from senders the person knows. The query, which the proposer
/// wrote and mail may have steered, is in the operation's own `query`.
fn preview_json(store: &Store, row: &OperationRow, now: i64) -> Result<Value, StoreError> {
    let refused = approvable(store, row, now)?;
    let digest = store.proposal_digest(row)?;
    preview_body(store, row, &digest, refused.is_none(), refused, true)
}

/// The preview-only result returned by `mail-operation-show` when called with
/// `digest` (plugin.spec.md, section 6): stable for an unchanged proposal, with
/// no `items`, `nextCursor`, or `refused`.
fn preview_only_json(
    store: &Store,
    row: &OperationRow,
    tokens: &[TokenRow],
    digest: &str,
) -> Result<Value, StoreError> {
    let preview = preview_body(store, row, digest, true, None, false)?;
    Ok(json!({
        "operation": row.id,
        "command": row.command,
        "asked": normalized_asked(row),
        "query": row
            .query
            .as_deref()
            .and_then(|query| serde_json::from_str::<Value>(query).ok())
            .map(|query| json!({ "trust": "content", "written": query })),
        "proposal": row.proposal.as_ref().map(|proposal| json!({
            "proposer": proposer_json(&proposal.proposer, tokens),
            "generation": proposal.generation,
            "proposedAt": proposal.proposed_at,
            "expiresAt": proposal.expires_at,
            "approvedAt": proposal.approved_at,
        })),
        "preview": preview,
    }))
}

/// Who proposed something, in the engine's words for a summary: a token's
/// name is the person's own, typed at the terminal (3.5).
fn proposer_words(proposer: &Proposer, tokens: &[TokenRow]) -> String {
    match (proposer.kind.as_str(), proposer.id.as_deref()) {
        ("agent", Some(id)) => match tokens.iter().find(|token| token.id == id) {
            Some(token) => format!("the agent with the token \"{}\" ({id})", token.name),
            None => format!("the agent with the token {id}"),
        },
        ("agent", None) => "the agent on standard input".to_string(),
        ("script", _) => "a script at the command line".to_string(),
        (kind, _) => format!("a caller of kind {kind}"),
    }
}

/// What proposal `row` does, in counts: what the person approves.
fn proposal_words(row: &OperationRow, waiting: u64) -> String {
    let id = row.id;
    if row.started_at.is_some() {
        return format!(
            "carry on operation {id}, {}: {waiting} places left",
            row.command
        );
    }
    let n = row.messages;
    let asked = normalized_asked(row);
    match row.command.as_str() {
        "mail-archive" => format!("archive {n} messages"),
        "mail-trash" => format!("move {n} messages to the trash"),
        "mail-label" => {
            let verb = if asked["copy"] == Value::Bool(true) {
                "copy"
            } else {
                "move"
            };
            format!("{verb} {n} messages to mailbox {}", asked["mailbox"])
        }
        "mail-mark" => {
            let mut how = Vec::new();
            match asked.get("read").and_then(Value::as_bool) {
                Some(true) => how.push("read"),
                Some(false) => how.push("unread"),
                None => {}
            }
            match asked.get("flagged").and_then(Value::as_bool) {
                Some(true) => how.push("flagged"),
                Some(false) => how.push("not flagged"),
                None => {}
            }
            format!("mark {n} messages {}", how.join(" and "))
        }
        UNDO => format!(
            "undo operation {}: put back {n} places it changed",
            row.undo_of.unwrap_or_default()
        ),
        other => format!("{other} on {n} messages"),
    }
}

/// What the person is asked to approve for `mail-operation-approve`: what
/// the proposal does and who proposed it, in counts and the engine's words
/// alone; the detail is in the preview (3.5). One that cannot be approved
/// now says so: the command refuses it even if approved.
#[must_use]
pub fn approval_summary(engine: &Engine, input: &Value, now: i64) -> Option<String> {
    let id = integer(input, "operation").ok()??;
    engine
        .with_store(|store| {
            store.expire_proposals(now)?;
            let Some(row) = store.operation(id)? else {
                return Ok(Some(format!(
                    "Approve operation {id}, which is not there: nothing will change"
                )));
            };
            if let Some(why) = approvable(store, &row, now)? {
                return Ok(Some(format!(
                    "Approve operation {id}, which cannot be approved now ({}): nothing will change",
                    why.code
                )));
            }
            let counts = store.operation_counts(id)?;
            let tokens = store.tokens()?;
            let by = row.proposal.as_ref().map_or_else(
                || "an unknown caller".to_string(),
                |proposal| proposer_words(&proposal.proposer, &tokens),
            );
            Ok(Some(format!(
                "Approve operation {id}: {}, proposed by {by}",
                proposal_words(&row, counts.waiting)
            )))
        })
        .ok()?
}

struct Approve {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Approve {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        let digest = match required_digest(&input) {
            Ok(digest) => digest,
            Err(error) => return failure(*error),
        };
        let now = context.clock().now();
        // From here it runs as the person's: no limit applies, and it counts
        // against no caller's day. Open state, undo target, screening
        // readiness, digest match and the transition to `running` happen in one
        // SQLite transaction (plugin.spec.md, section 7).
        let approved = self
            .engine
            .with_store(|store| store.approve_proposal_checked(id, &digest, now));
        let waiting = match approved {
            Ok(Ok(waiting)) => waiting,
            Ok(Err(refusal)) => return failure(refusal_error(id, refusal)),
            Err(error) => return failure(store_failure(&error)),
        };
        carry_out(&self.engine, id, waiting, &context).await
    }
}

/// `mail-operation-approve`: runs a proposal as the person's (M28;
/// plugin.spec.md, sections 5–8). Held for approval for every caller; exposed
/// to `cli` and `mcp` (released over MCP for an approver's evidence). The
/// approval is bound to the operation's id and its preview digest, so what runs
/// is exactly what was shown.
#[must_use]
pub fn approve(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        APPROVE,
        "Approve a change to mail an agent or a script proposed, and run it",
        vec![
            parameter(
                "operation",
                JsonSchemaType::Integer,
                "The proposal's operation id",
                true,
            ),
            digest_parameter(
                "The proposal preview's digest from mail-operation-show",
                true,
            ),
        ],
        Approve { engine },
    )
    .as_mutation()
    .with_confirm_prompt("Approve the proposal and make the change it names")
    .with_approval(ApprovalPolicy::Required)
    .with_expose(released_exposure())
}

struct Dismiss {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Dismiss {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let id = match required(&input, "operation") {
            Ok(id) => id,
            Err(error) => return failure(*error),
        };
        // The person dismisses any at the command line, and an approver any
        // over HTTP (the app's amendment, E4); any other caller its own.
        let anyone = person_at_terminal(&context) || crate::is_approver(&self.engine, &context);
        let caller = proposer_of(&context);
        let now = context.clock().now();
        let dismissed = self.engine.with_store(|store| {
            store.expire_proposals(now)?;
            let Some(row) = store.operation(id)? else {
                return Ok(Err(no_proposal(id)));
            };
            if row.state != OperationState::Proposed {
                return Ok(Err(not_open(&row)));
            }
            let theirs = row
                .proposal
                .as_ref()
                .is_some_and(|proposal| proposal.proposer == caller);
            if !anyone && !theirs {
                return Ok(Err(CommandError::new(
                    "FORBIDDEN",
                    "only the person, an approver, or the caller that proposed it, may dismiss a proposal",
                )
                .with_suggestion("Dismiss only your own proposals; the person dismisses any at the terminal.")));
            }
            if store.dismiss_proposal(id, now)?.is_none() {
                return Ok(Err(not_open(&row)));
            }
            let row = store.operation(id)?.unwrap_or(row);
            let counts = store.operation_counts(id)?;
            let tokens = store.tokens()?;
            Ok(Ok(operation_json(&row, &counts, &tokens)))
        });
        match dismissed {
            Ok(Ok(value)) => success(value),
            Ok(Err(error)) => failure(error),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-operation-dismiss`: discards a proposal: any, for the person at a
/// terminal or an approver over HTTP (the app's amendment, E4); otherwise
/// the caller's own alone. A change that never ran is dropped with its frozen set;
/// a stopped operation proposed to be carried on is stopped again.
#[must_use]
pub fn dismiss(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-operation-dismiss",
        "Dismiss a proposed change to mail: any for the person or an approver, else the proposer's own",
        vec![parameter(
            "operation",
            JsonSchemaType::Integer,
            "The proposal's operation id",
            true,
        )],
        Dismiss { engine },
    )
    .as_mutation()
    .with_expose(read_exposure())
}

/// Whether `input` names an operation, for the command line's question.
#[must_use]
pub fn operation_input(input: &Value) -> Option<i64> {
    integer(input, "operation").ok().flatten()
}

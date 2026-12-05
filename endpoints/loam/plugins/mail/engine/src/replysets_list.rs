//! `mail-replyset-list`: the reply sets, the newest first, by cursor (the
//! app's amendment, E1; engine.spec.md 10.3 and 11).
//!
//! Each row carries `mail-replyset-show`'s names for the same facts and no
//! content: no shared text, question, answer, recipient, subject or reply
//! text. Like `mail-replyset-show`, it reads every set in the store for
//! every caller that may read, so a set it lists is one `mail-replyset-show`
//! shows to the same caller.

use std::sync::Arc;

use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, JsonSchemaType,
    failure, success,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use super::LIST;
use crate::commands::store_failure;
use crate::engine::Engine;
use crate::read::{LIST_BUDGET, MOST_BUDGET, budget, fit, limit, parameter, read_exposure};
use crate::store::ReplySetListed;

/// The cursor this command gives: the `createdAt` and `id` of the page's
/// last set, written as `nextCursor` writes them. Only a cursor written as
/// this command writes one is taken, so a text that parses but is written
/// otherwise (`0.-1`, `01.1`, `+1.1`) is refused as any other the list did
/// not give. A cursor so written is a place in the list's order, taken as
/// `mail-draft-list` takes one whether or not a set is there now (a set goes
/// with its account, so a cursor the list gave may come to name none): the
/// page is every set after that place, so none after it is skipped.
fn cursor(input: &Value) -> Result<Option<(i64, i64)>, Box<CommandError>> {
    let Some(text) = input.get("cursor").and_then(Value::as_str) else {
        return Ok(None);
    };
    text.split_once('.')
        .and_then(|(at, id)| Some((at.parse::<i64>().ok()?, id.parse::<i64>().ok()?)))
        .filter(|&(at, id)| at >= 0 && id >= 1 && format!("{at}.{id}") == text)
        .map(Some)
        .ok_or_else(|| {
            Box::new(
                CommandError::new("INVALID_INPUT", "`cursor` is not one this command gave")
                    .with_suggestion("Pass the `nextCursor` of the result before, or none."),
            )
        })
}

fn listed_json(set: &ReplySetListed) -> Value {
    json!({
        "id": set.id,
        "revision": set.revision,
        "state": set.state.as_str(),
        "account": set.account.0,
        "story": set.story,
        "totalReplies": set.total_replies,
        "readyReplies": set.ready_replies,
        "sentReplies": set.sent_replies,
        "createdAt": set.created_at,
        "updatedAt": set.updated_at,
    })
}

struct List {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for List {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let read = || -> Result<Value, Box<CommandError>> {
            let limit = limit(&input, 50, 200)?;
            let before = cursor(&input)?;
            let rows = self
                .engine
                .with_store(|store| store.replysets(before, limit + 1))
                .map_err(|error| Box::new(store_failure(&error)))?;
            let more = rows.len() > limit as usize;
            let items: Vec<Value> = rows.iter().take(limit as usize).map(listed_json).collect();
            let (kept, cut) = fit(items, budget(&context, LIST_BUDGET));
            let next = (more || cut)
                .then(|| kept.last())
                .flatten()
                .map(|last| format!("{}.{}", last["createdAt"], last["id"]));
            Ok(json!({ "replysets": kept, "nextCursor": next }))
        };
        match read() {
            Ok(result) => success(result),
            Err(error) => failure(*error),
        }
    }
}

/// `mail-replyset-list`: the reply sets, the most recently made first, paged
/// by cursor, each with its counts of replies and no content.
#[must_use]
pub fn list(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        LIST,
        "List the reply sets, the most recently made first: each set's state, revision, account, story and counts of replies, with no content",
        vec![
            parameter(
                "cursor",
                JsonSchemaType::String,
                "Where the page before ended",
                false,
            ),
            parameter(
                "limit",
                JsonSchemaType::Integer,
                "At most this many reply sets (1 to 200)",
                false,
            ),
        ],
        List { engine },
    )
    .with_output_budget(LIST_BUDGET, MOST_BUDGET)
    .with_expose(read_exposure())
}

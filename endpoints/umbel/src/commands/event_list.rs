//! `event-list`: read one space's events after a cursor.
//!
//! To a caller whose positions are sealed (phase 5 section 9.3: a hosted caller that is neither
//! the operator nor stdio) every position is one of an event it can read: a page holds `limit`
//! events it can read, `cursor` is the last of them, `head` the last event it can read, and each
//! is a cursor version 1. Its events carry no `seq`, `journalSeq`, `changes` or record `version`,
//! and their `id` and `cursor` are the event's own cursor version 1
//! (`schemas/event-view.v1.json`), so nothing it is shown counts an event it cannot read. Every
//! other caller reads as before.

use super::{
    Builtin, blocking, caller, consumer_arg, consumer_property, expose_everywhere_but_the_palette,
    returns_object, validation_error,
};
use crate::access::{Caller, identities, reader_filter};
use crate::events::{
    Cursor, Event, EventsError, Projector, access_of, invalid_cursor, read_cursor_as,
    retired_cursor,
};
use crate::positions::{Kind, Presenter};
use crate::workspace::{SpaceId, Workspace};
use afd::{CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult};
use afd::{failure, success};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;
use umbel_store::ReaderFilter;
use umbel_store::state::{ReadableRange, event_readable};

const DEFAULT_LIMIT: u64 = 100;
const MAX_LIMIT: u64 = 1000;

struct Handler {
    workspace: Arc<Workspace>,
    projector: Arc<Projector>,
}

struct Request {
    space: SpaceId,
    consumer: String,
    limit: usize,
    after: Option<String>,
    caller: Option<(afd::Actor, String)>,
    /// Who reads (phase 5 section 5.4): the effective principal, its equivalents and claim
    /// groups, and what its token narrows it to.
    reader: Caller,
}

fn limit_arg(input: &Value) -> Result<usize, CommandError> {
    let limit = match input.get("limit") {
        None | Some(Value::Null) => DEFAULT_LIMIT,
        Some(value) => value
            .as_u64()
            .filter(|limit| (1..=MAX_LIMIT).contains(limit))
            .ok_or_else(|| {
                validation_error(
                    format!("limit must be an integer from 1 to {MAX_LIMIT}"),
                    &format!("Pass a limit from 1 to {MAX_LIMIT}, or omit it for {DEFAULT_LIMIT}."),
                )
            })?,
    };
    Ok(usize::try_from(limit).unwrap_or(usize::MAX))
}

fn stored_cursor_problem(error: EventsError, seals: bool) -> CommandError {
    match error {
        // A stored cursor of a retired or newer version is the operator's, not the caller's to
        // replace; a caller whose positions are sealed is told no path or position (D125).
        error if error.is_the_operators() => {
            if seals {
                error.to_sealed_command_error()
            } else {
                error.to_command_error()
            }
        }
        EventsError::Damaged(_) if seals => sealed_stored_cursor_damaged(),
        EventsError::Damaged(message) => invalid_cursor(message).with_suggestion(STORE_ANOTHER),
        other => other.to_command_error(),
    }
}

/// What a caller whose positions are sealed is told of its damaged stored cursor: no path, cursor
/// or space (D125).
pub(crate) fn sealed_stored_cursor_damaged() -> CommandError {
    invalid_cursor("The cursor stored for you is damaged".to_owned()).with_suggestion(STORE_ANOTHER)
}

const STORE_ANOTHER: &str =
    "Store a valid cursor with event-ack, for example the head from space-list.";

/// The legacy principals whose stored cursors `actor` reads until it stores its own (phase 5
/// section 4.6): those its own principal string stands for, then those the person it reads as
/// (`effective`) stands for.
pub(crate) fn legacy_of(
    workspace: &Workspace,
    actor: &afd::Actor,
    id: &str,
    effective: Option<&str>,
) -> Vec<String> {
    let kind = serde_json::to_value(actor.kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default();
    let mut legacy: Vec<String> = identities(workspace.config(), Some(&format!("{kind}:{id}")))
        .into_iter()
        .skip(1)
        .collect();
    for principal in identities(workspace.config(), effective)
        .into_iter()
        .skip(1)
    {
        if !legacy.contains(&principal) {
            legacy.push(principal);
        }
    }
    legacy
}

/// Who a stored cursor belongs to: the actor, and, for a caller whose positions are sealed, the
/// person it acts for, so people sharing one OAuth client keep cursors of their own.
pub(crate) fn person_of<'a>(actor: &'a afd::Actor, presenter: &Presenter) -> Option<&'a str> {
    actor.on_behalf_of.as_deref().filter(|_| presenter.seals())
}

/// `after` or `cursor` (`text`) refused for a caller whose positions are sealed: malformed,
/// another caller's, another space's, a plain one and a position past the stream alike, with
/// nothing about the stream in the message. A cursor of a version the collapse retired, which
/// only its prefix tells, is refused as predating the upgrade (the phase 7 specification, section
/// 1 item 6), as it is for every caller.
pub(crate) fn sealed_cursor_refused(name: &str, text: &str) -> CommandError {
    if Cursor::is_retired(text) {
        return retired_cursor();
    }
    invalid_cursor(format!(
        "{name} is not a cursor event-list gave you for this space"
    ))
    .with_suggestion("Pass a cursor event-list returned to you for this space, or leave it out.")
}

/// Whether the caller's reader filter admits `event`: the event log's rule
/// ([`event_readable`]), so the unsealed page filters as the sealed scan does.
fn admits(reader: &ReaderFilter, event: &Event) -> bool {
    event_readable(reader, Some(access_of(event)))
}

/// `event` as a line of `event-list`: the stored line.
fn shown(event: &Event) -> Value {
    serde_json::to_value(event).unwrap_or(Value::Null)
}

/// Whether a caller with reader filter `reader` wrote `event`: its effective principal is the
/// caller's. A filter with no token list (the derivation's) wrote nothing a sealed caller reads.
fn wrote(reader: &ReaderFilter, event: &Event) -> bool {
    let tokens = reader.token_list().unwrap_or_default();
    event
        .provenance
        .principal
        .as_deref()
        .is_some_and(|principal| tokens.contains(&format!("principal:{principal}")))
}

/// An event as a caller whose positions are sealed sees it (`schemas/event-view.v1.json`). The
/// trace id of another principal's call is withheld, at the top level and in the envelope (#3297):
/// a sealed caller sees only its own principal's trace ids. That is a rule of who wrote the event,
/// not of the id's form: AFD's ids are now opaque and independent per batch item (`spec/dispatch.md`
/// T1, T2), and the withholding stays, so another principal's calls cannot be correlated by them.
pub(crate) fn view(
    event: &Event,
    space: &SpaceId,
    presenter: &Presenter,
    reader: &ReaderFilter,
) -> Value {
    let mut value = shown(event);
    if let Some(map) = value.as_object_mut() {
        if !wrote(reader, event) {
            map.remove("traceId");
            if let Some(provenance) = map.get_mut("provenance").and_then(Value::as_object_mut) {
                if provenance.contains_key("traceId") {
                    provenance.insert("traceId".to_owned(), Value::Null);
                }
                if provenance.contains_key("session") {
                    provenance.insert("session".to_owned(), Value::Null);
                }
            }
        }
        let cursor = presenter.cursor(space, event.seq);
        map.remove("seq");
        map.remove("journalSeq");
        map.remove("changes");
        map.insert("id".to_owned(), Value::String(cursor.clone()));
        map.insert("cursor".to_owned(), Value::String(cursor));
        if let Some(record) = map.get_mut("record").and_then(Value::as_object_mut) {
            record.remove("version");
        }
    }
    value
}

/// `event-list` for a caller whose positions are sealed.
#[allow(clippy::too_many_arguments)]
fn list_sealed(
    projector: &Projector,
    presenter: &Presenter,
    space: &SpaceId,
    consumer: &str,
    limit: usize,
    after: Option<String>,
    acknowledged: u64,
    head: u64,
    reader: &ReaderFilter,
) -> Result<Value, CommandError> {
    if acknowledged > head {
        return Err(invalid_cursor(
            "The cursor you acknowledged is past the end of this space's events".to_owned(),
        )
        .with_suggestion(
            "Store a valid cursor with event-ack, for example the head from space-list.",
        ));
    }
    let start = match after {
        Some(text) => presenter
            .open(Kind::Cursor, space.as_str(), &text)
            .filter(|seq| *seq <= head)
            .ok_or_else(|| sealed_cursor_refused("after", &text))?,
        None => acknowledged,
    };
    let range = ReadableRange {
        start,
        mark: acknowledged,
        limit,
        head,
    };
    let scan = projector
        .scan_readable(space, range, reader)
        .map_err(|error| error.to_sealed_command_error())?;
    let events: Vec<Value> = scan
        .events
        .iter()
        .map(|event| view(event, space, presenter, reader))
        .collect();
    Ok(json!({
        "space": space.as_str(),
        "consumer": consumer,
        "events": events,
        "cursor": presenter.cursor(space, scan.cursor),
        "acknowledged": presenter.cursor(space, scan.marked),
        "head": presenter.cursor(space, scan.head),
        "hasMore": scan.more(),
    }))
}

fn list(
    workspace: &Workspace,
    projector: &Projector,
    request: Request,
) -> Result<Value, CommandError> {
    {
        let Request {
            space,
            consumer,
            limit,
            after,
            caller,
            reader,
        } = request;
        let events_error = |error: EventsError| error.to_command_error();
        let presenter = Presenter::of(workspace, &reader)?;
        let effective = reader.principal().map(str::to_owned);
        // Who may read the space, and which of its events (phase 2 specification, section 2.2):
        // `SPACE_NOT_READABLE` before anything is read.
        let reader = reader_filter(workspace.config(), space.as_str(), &reader)?;
        projector
            .catch_up_if_pending_space(&space)
            .map_err(events_error)?;
        let head = projector.tail(&space).map_err(events_error)?.seq;

        let acknowledged = match &caller {
            Some((actor, id)) => read_cursor_as(
                projector.cursors(),
                workspace.layout(),
                &space,
                (actor, id, person_of(actor, &presenter)),
                &consumer,
                &legacy_of(workspace, actor, id, effective.as_deref()),
            )
            .map_err(|error| stored_cursor_problem(error, presenter.seals()))?,
            None => None,
        };
        if presenter.seals() {
            return list_sealed(
                projector,
                &presenter,
                &space,
                &consumer,
                limit,
                after,
                acknowledged.map_or(0, |cursor| cursor.seq()),
                head,
                &reader,
            );
        }
        let acknowledged = acknowledged.unwrap_or_else(|| Cursor::zero(space.clone()));
        if acknowledged.seq() > head {
            return Err(invalid_cursor(format!(
                "The cursor you acknowledged, {acknowledged}, is past the head of space {space}, {}",
                Cursor::new(space.clone(), head)
            ))
            .with_suggestion(
                "Store a valid cursor with event-ack, for example the head from space-list.",
            ));
        }
        let start = match after {
            Some(text) => Cursor::within(&text, &space, head)?,
            None => acknowledged.clone(),
        };

        let events = projector
            .read_after(&space, start.seq(), limit, head)
            .map_err(events_error)?;
        let cursor = events.last().map_or_else(
            || start.clone(),
            |event| Cursor::new(space.clone(), event.seq),
        );
        // A version 1 event is returned only when the caller's reader filter holds a token of the
        // envelope's `access`; a version 0 line carries no access set and is returned as before.
        // Skipped events leave gaps in `seq`, a count leak accepted in mode `none` and for the
        // operator and stdio (phase 2 section 6; phase 5 section 9.3 closes it for every other
        // hosted caller, above); the cursor still moves past them.
        let events: Vec<Value> = events
            .iter()
            .filter(|event| admits(&reader, event))
            .map(shown)
            .collect();
        Ok(json!({
            "space": space.as_str(),
            "consumer": consumer,
            "events": events,
            "cursor": cursor.to_string(),
            "acknowledged": acknowledged.to_string(),
            "head": Cursor::new(space.clone(), head).to_string(),
            "hasMore": cursor.seq() < head,
        }))
    }
}

/// The read behind the `events` grant (specification section 7.1): `event-list`'s read for
/// `space` under the caller's principal, as the consumer `default`, without acknowledging.
pub(crate) fn read_events(
    workspace: &Workspace,
    projector: &Projector,
    space: SpaceId,
    after: Option<String>,
    limit: usize,
    caller: Option<(afd::Actor, String)>,
    reader: Caller,
) -> Result<Value, CommandError> {
    list(
        workspace,
        projector,
        Request {
            space,
            consumer: "default".to_owned(),
            limit,
            after,
            caller,
            reader,
        },
    )
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let request = (|| {
            Ok::<_, CommandError>(Request {
                space: self.workspace.resolve_space(&input, &context)?,
                consumer: consumer_arg(&input)?,
                limit: limit_arg(&input)?,
                after: input
                    .get("after")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                caller: caller(&context),
                reader: Caller::of(self.workspace.config(), &context),
            })
        })();
        let request = match request {
            Ok(request) => request,
            Err(error) => return failure(error),
        };
        let workspace = Arc::clone(&self.workspace);
        let projector = Arc::clone(&self.projector);
        match blocking(move || list(&workspace, &projector, request)).await {
            Ok(data) => success(data),
            Err(error) => failure(error),
        }
    }
}

/// `event-list`.
pub(crate) fn event_list(workspace: Arc<Workspace>, projector: Arc<Projector>) -> Builtin {
    let definition = CommandDefinition::new(
        "event-list",
        "Read one space's events after a cursor; without a cursor, after the one you acknowledged",
        vec![],
        Handler {
            workspace,
            projector,
        },
    )
    .with_category("events")
    .with_returns(returns_object(
        "space, consumer, events, cursor, acknowledged, head and hasMore",
    ))
    .with_expose(expose_everywhere_but_the_palette());
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "space": {
                    "type": "string",
                    "description": "The space; default: the workspace's default space"
                },
                "after": {
                    "type": "string",
                    "description": "Read events after this cursor, as event-list returned it; default: after your acknowledged cursor"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_LIMIT,
                    "description": "Most events to return; default 100"
                },
                "consumer": consumer_property(),
            },
            "additionalProperties": false,
        }),
    }
}

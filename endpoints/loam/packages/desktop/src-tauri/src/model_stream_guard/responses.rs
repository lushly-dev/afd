//! The Responses event grammar both stream guards hold (phase 5 specification, 4.2, "The Responses event grammar";
//! #5447), as `ResponsesGrammar` in `endpoints/loam/packages/host/src/copilot-stream-responses.ts` holds it.
//!
//! It accepts only a stream whose `response.` events follow the grammar, so that the text the runtime joins is the
//! text the guard joins, and it names the channels each accepted event feeds. It feeds nothing itself.

use super::{IngestOutcome, ModelStreamGuard, canonical_safe_index};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// The longest item id, call id or tool name the grammar accepts, so tracked names stay small and the panel's cut
/// never reaches one.
const MAX_ID_BYTES: usize = 512;

/// The longest piece the grammar feeds, in UTF-16 code units: the panel keeps this much of an event's text (3.2).
const MAX_PIECE_UNITS: usize = 65_536;

/// The events that end a response.
const RESPONSES_ENDS: [&str; 3] = [
    "response.completed",
    "response.incomplete",
    "response.failed",
];

/// Every `response.` event the grammar knows, besides those that end a response.
const KNOWN: [&str; 18] = [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.output_item.done",
    "response.content_part.added",
    "response.content_part.done",
    "response.output_text.delta",
    "response.output_text.done",
    "response.refusal.delta",
    "response.refusal.done",
    "response.reasoning_text.delta",
    "response.reasoning_text.done",
    "response.reasoning_summary_part.added",
    "response.reasoning_summary_part.done",
    "response.reasoning_summary_text.delta",
    "response.reasoning_summary_text.done",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
];

/// The finished response's message texts, joined in output order.
const COMPLETED_TEXT: &str = "resp:completed:text";

/// The only keys an unknown `response.` event may carry, none of them text.
const UNKNOWN_KEYS: [&str; 6] = [
    "type",
    "sequence_number",
    "item_id",
    "output_index",
    "content_index",
    "summary_index",
];

type Step<T> = Result<T, IngestOutcome>;

const REFUSED: IngestOutcome = IngestOutcome::Refused;

/// Where a finished text appears, which decides whether the runtime takes it when nothing streamed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    TextDone,
    PartDone,
    SummaryAdded,
    ItemDone,
    Completed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Before,
    Open,
    Ended,
}

struct Part {
    kind: &'static str,
    text: String,
    text_done: bool,
    closed: bool,
}

struct Item {
    kind: &'static str,
    index: String,
    call_id: String,
    name: String,
    closed: bool,
    parts: HashMap<String, Part>,
}

#[derive(Default)]
pub(super) struct ResponsesGrammar {
    phase: Phase,
    items: HashMap<String, Item>,
    indexes: HashSet<String>,
    call_ids: HashSet<String>,
    tracked: usize,
    /// The runtime's own flags: text or reasoning has streamed, and the response has text.
    text_streamed: bool,
    reasoning_streamed: bool,
    has_text: bool,
    feeds: Vec<(String, String)>,
    room: usize,
}

/// The joined stream of each part type.
fn stream_of(kind: &str) -> &'static str {
    match kind {
        "output_text" => "text",
        "refusal" => "refusal",
        "reasoning_text" | "summary_text" => "reasoning",
        _ => "args",
    }
}

/// The text field of a part of `kind`: `refusal` for a refusal, `text` otherwise.
fn text_field(kind: &str) -> &'static str {
    if kind == "refusal" { "refusal" } else { "text" }
}

/// The content part types each item type holds.
fn content_types(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "message" => Some(&["output_text", "refusal"]),
        "reasoning" => Some(&["reasoning_text"]),
        "function_call" => Some(&[]),
        _ => None,
    }
}

/// The grammar's own copy of a type name it knows.
fn known_kind(kind: &str) -> Option<&'static str> {
    [
        "message",
        "reasoning",
        "function_call",
        "output_text",
        "refusal",
        "reasoning_text",
        "summary_text",
        "arguments",
    ]
    .into_iter()
    .find(|known| *known == kind)
}

/// The part type a delta or `.done` text event names.
fn part_type_of(kind: &str) -> &'static str {
    if kind.starts_with("response.output_text.") {
        "output_text"
    } else if kind.starts_with("response.refusal.") {
        "refusal"
    } else if kind.starts_with("response.reasoning_text.") {
        "reasoning_text"
    } else if kind.starts_with("response.reasoning_summary_text.") {
        "summary_text"
    } else {
        "arguments"
    }
}

/// Whether a field an item opens with is empty: absent, an empty list, or `null` where that is allowed.
fn empty(value: Option<&Value>, allow_null: bool) -> bool {
    match value {
        None => true,
        Some(Value::Null) => allow_null,
        Some(Value::Array(list)) => list.is_empty(),
        _ => false,
    }
}

fn str_of<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

impl ResponsesGrammar {
    /// Items and parts held, counted toward the guard's tracked-state cap.
    pub(super) fn size(&self) -> usize {
        self.tracked
    }

    /// Checks one `response.` event against the grammar, and names the channels it feeds; `room` is what is left of
    /// the tracked-state cap.
    pub(super) fn event(
        &mut self,
        kind: &str,
        obj: &Map<String, Value>,
        room: usize,
    ) -> Step<Vec<(String, String)>> {
        self.feeds.clear();
        self.room = room;
        self.accept(kind, obj)?;
        Ok(std::mem::take(&mut self.feeds))
    }

    fn accept(&mut self, kind: &str, obj: &Map<String, Value>) -> Step<()> {
        if self.phase == Phase::Ended {
            return Err(REFUSED);
        }
        if kind == "response.created" {
            if self.phase != Phase::Before {
                return Err(REFUSED);
            }
            self.phase = Phase::Open;
            return Ok(());
        }
        if self.phase != Phase::Open {
            return Err(REFUSED);
        }
        if RESPONSES_ENDS.contains(&kind) {
            self.phase = Phase::Ended;
            if kind == "response.completed" {
                self.completed(obj.get("response"))?;
            }
            if kind == "response.incomplete" {
                self.incomplete(obj.get("response"))?;
            }
            return Ok(());
        }
        if !KNOWN.contains(&kind) {
            if obj.keys().any(|key| !UNKNOWN_KEYS.contains(&key.as_str())) {
                return Err(REFUSED);
            }
            return Ok(());
        }
        match kind {
            "response.in_progress" => Ok(()),
            "response.output_item.added" => self.open_item(obj),
            "response.output_item.done" => {
                let index = canonical_safe_index(obj.get("output_index"));
                let id = self.named_item(obj.get("item"), index, false)?;
                let given = obj.get("item").and_then(Value::as_object).ok_or(REFUSED)?;
                self.finish_item(&id, given, Form::ItemDone, false)?;
                let item = self.items.get_mut(&id).ok_or(REFUSED)?;
                item.closed = true;
                for part in item.parts.values_mut() {
                    part.closed = true;
                }
                Ok(())
            }
            "response.content_part.added" | "response.reasoning_summary_part.added" => {
                self.open_named_part(kind == "response.reasoning_summary_part.added", obj)
            }
            "response.content_part.done" | "response.reasoning_summary_part.done" => {
                let summary = kind == "response.reasoning_summary_part.done";
                let (id, key) = self.event_part(obj, summary, None)?;
                let part_kind = self.part(&id, &key).kind;
                let given = obj.get("part").and_then(Value::as_object);
                let Some(given) = given.filter(|given| str_of(given, "type") == Some(part_kind))
                else {
                    return Err(REFUSED);
                };
                self.finish(
                    &id,
                    &key,
                    given.get(text_field(part_kind)),
                    Form::PartDone,
                    false,
                )?;
                self.part_mut(&id, &key).closed = true;
                Ok(())
            }
            "response.output_text.delta"
            | "response.refusal.delta"
            | "response.reasoning_text.delta"
            | "response.reasoning_summary_text.delta"
            | "response.function_call_arguments.delta" => {
                let (id, key) =
                    self.event_part(obj, kind.contains("summary"), Some(part_type_of(kind)))?;
                let Some(delta) = str_of(obj, "delta") else {
                    return Err(REFUSED);
                };
                if self.part(&id, &key).text_done {
                    return Err(REFUSED);
                }
                self.piece(&id, &key, delta)
            }
            _ => {
                // The `.done` text events.
                let (id, key) =
                    self.event_part(obj, kind.contains("summary"), Some(part_type_of(kind)))?;
                if self.part(&id, &key).text_done {
                    return Err(REFUSED);
                }
                let field = if kind == "response.function_call_arguments.done" {
                    "arguments"
                } else {
                    text_field(self.part(&id, &key).kind)
                };
                if field == "arguments" {
                    self.same_call(&id, obj)?;
                }
                self.finish(&id, &key, obj.get(field), Form::TextDone, false)?;
                self.part_mut(&id, &key).text_done = true;
                Ok(())
            }
        }
    }

    fn open_item(&mut self, obj: &Map<String, Value>) -> Step<()> {
        let item = obj.get("item").and_then(Value::as_object);
        let at = canonical_safe_index(obj.get("output_index"));
        let (Some(item), Some(at)) = (item, at) else {
            return Err(REFUSED);
        };
        if at.starts_with('-') || self.indexes.contains(&at) {
            return Err(REFUSED);
        }
        let id = str_of(item, "id");
        let kind = str_of(item, "type").filter(|kind| content_types(kind).is_some());
        let (Some(id), Some(kind)) = (id, kind.and_then(known_kind)) else {
            return Err(REFUSED);
        };
        if !is_id(id) || self.items.contains_key(id) {
            return Err(REFUSED);
        }
        let mut call_id = "";
        let mut name = "";
        if kind == "message" && !empty(item.get("content"), false) {
            return Err(REFUSED);
        }
        if kind == "reasoning"
            && (!empty(item.get("summary"), false) || !empty(item.get("content"), true))
        {
            return Err(REFUSED);
        }
        if kind == "function_call" {
            if item
                .get("arguments")
                .is_some_and(|args| args.as_str() != Some(""))
            {
                return Err(REFUSED);
            }
            match (str_of(item, "call_id"), str_of(item, "name")) {
                // The runtime joins two calls' arguments by their call id.
                (Some(given_call), Some(given_name))
                    if is_id(given_call)
                        && !self.call_ids.contains(given_call)
                        && is_id(given_name) =>
                {
                    call_id = given_call;
                    name = given_name;
                }
                _ => return Err(REFUSED),
            }
        }
        self.take()?;
        self.indexes.insert(at.clone());
        self.items.insert(
            id.to_owned(),
            Item {
                kind,
                index: at,
                call_id: call_id.to_owned(),
                name: name.to_owned(),
                closed: false,
                parts: HashMap::new(),
            },
        );
        if kind == "function_call" {
            self.call_ids.insert(call_id.to_owned());
            self.open_part(id, "args", "arguments")?;
            self.feeds
                .push((item_channel(id, "call_id"), call_id.to_owned()));
            self.feeds.push((item_channel(id, "name"), name.to_owned()));
        }
        Ok(())
    }

    /// `response.content_part.added` or `response.reasoning_summary_part.added`.
    fn open_named_part(&mut self, summary: bool, obj: &Map<String, Value>) -> Step<()> {
        let id = self.event_item(obj)?;
        let at = canonical_safe_index(obj.get(if summary {
            "summary_index"
        } else {
            "content_index"
        }));
        let part = obj.get("part").and_then(Value::as_object);
        let (Some(at), Some(part)) = (at, part) else {
            return Err(REFUSED);
        };
        if at.starts_with('-') {
            return Err(REFUSED);
        }
        let item_kind = self.items.get(&id).ok_or(REFUSED)?.kind;
        let types: &[&str] = if summary {
            if item_kind == "reasoning" {
                &["summary_text"]
            } else {
                &[]
            }
        } else {
            content_types(item_kind).unwrap_or(&[])
        };
        let Some(part_kind) = str_of(part, "type")
            .filter(|kind| types.contains(kind))
            .and_then(known_kind)
        else {
            return Err(REFUSED);
        };
        let key = format!("{}{at}", if summary { 's' } else { 'c' });
        if self.items.get(&id).ok_or(REFUSED)?.parts.contains_key(&key) {
            return Err(REFUSED);
        }
        let Some(text) = str_of(part, text_field(part_kind)) else {
            return Err(REFUSED);
        };
        self.open_part(&id, &key, part_kind)?;
        if summary {
            self.finish(
                &id,
                &key,
                part.get(text_field(part_kind)),
                Form::SummaryAdded,
                false,
            )
        } else {
            self.piece(&id, &key, text)
        }
    }

    fn open_part(&mut self, id: &str, key: &str, kind: &'static str) -> Step<()> {
        self.take()?;
        let item = self.items.get_mut(id).ok_or(REFUSED)?;
        item.parts.insert(
            key.to_owned(),
            Part {
                kind,
                text: String::new(),
                text_done: false,
                closed: false,
            },
        );
        Ok(())
    }

    /// Counts one more tracked item or part, or ends the stream at the cap.
    fn take(&mut self) -> Step<()> {
        if self.room == 0 {
            return Err(IngestOutcome::Limit);
        }
        self.room -= 1;
        self.tracked += 1;
        Ok(())
    }

    fn part(&self, id: &str, key: &str) -> &Part {
        &self.items[id].parts[key]
    }

    fn part_mut(&mut self, id: &str, key: &str) -> &mut Part {
        self.items
            .get_mut(id)
            .and_then(|item| item.parts.get_mut(key))
            .expect("a part the grammar opened")
    }

    /// The open item an event names by `item_id` and `output_index`.
    fn event_item(&self, obj: &Map<String, Value>) -> Step<String> {
        let id = str_of(obj, "item_id").ok_or(REFUSED)?;
        let item = self.items.get(id).ok_or(REFUSED)?;
        if item.closed
            || canonical_safe_index(obj.get("output_index")).as_deref() != Some(item.index.as_str())
        {
            return Err(REFUSED);
        }
        Ok(id.to_owned())
    }

    /// The open part an event names, of `kind` when given; a call's arguments part has no index.
    fn event_part(
        &self,
        obj: &Map<String, Value>,
        summary: bool,
        kind: Option<&str>,
    ) -> Step<(String, String)> {
        let id = self.event_item(obj)?;
        let key = if kind == Some("arguments") {
            "args".to_owned()
        } else {
            let at = canonical_safe_index(obj.get(if summary {
                "summary_index"
            } else {
                "content_index"
            }))
            .ok_or(REFUSED)?;
            format!("{}{at}", if summary { 's' } else { 'c' })
        };
        let part = self.items[&id].parts.get(&key).ok_or(REFUSED)?;
        if part.closed || kind.is_some_and(|kind| part.kind != kind) {
            return Err(REFUSED);
        }
        Ok((id, key))
    }

    /// An item a finished event names, which the stream opened with the same type and index.
    fn named_item(
        &self,
        given: Option<&Value>,
        index: Option<String>,
        closed_too: bool,
    ) -> Step<String> {
        let given = given.and_then(Value::as_object).ok_or(REFUSED)?;
        let id = str_of(given, "id").ok_or(REFUSED)?;
        let item = self.items.get(id).ok_or(REFUSED)?;
        if (item.closed && !closed_too)
            || str_of(given, "type") != Some(item.kind)
            || index.as_deref() != Some(item.index.as_str())
        {
            return Err(REFUSED);
        }
        Ok(id.to_owned())
    }

    /// Streamed text: a delta or an added part's own text.
    fn piece(&mut self, id: &str, key: &str, text: &str) -> Step<()> {
        if text.is_empty() {
            return Ok(());
        }
        let part = self.part_mut(id, key);
        part.text.push_str(text);
        let kind = part.kind;
        self.feed(id, key, kind, text)
    }

    /// Feeds a piece to its part's channel and its stream's joined channel, and sets the runtime's flags. A piece the
    /// panel would cut is refused, since the cut would join text on either side of it.
    fn feed(&mut self, id: &str, key: &str, kind: &str, text: &str) -> Step<()> {
        if utf16_units(text) > MAX_PIECE_UNITS {
            return Err(REFUSED);
        }
        let stream = stream_of(kind);
        self.feeds.push((item_channel(id, key), text.to_owned()));
        self.feeds
            .push((format!("resp:all:{stream}"), text.to_owned()));
        if stream == "text" {
            self.text_streamed = true;
            self.has_text = true;
        }
        if stream == "reasoning" {
            self.reasoning_streamed = true;
        }
        Ok(())
    }

    /// A part's finished text: what streamed, or, where nothing did, text the runtime takes.
    fn finish(
        &mut self,
        id: &str,
        key: &str,
        text: Option<&Value>,
        form: Form,
        take_all: bool,
    ) -> Step<()> {
        let text = text.and_then(Value::as_str).ok_or(REFUSED)?;
        let part = self.part(id, key);
        if !part.text.is_empty() {
            return if text == part.text {
                Ok(())
            } else {
                Err(REFUSED)
            };
        }
        if text.is_empty() {
            return Ok(());
        }
        let kind = part.kind;
        if !self.takes(kind, form, take_all) {
            return Err(REFUSED);
        }
        self.part_mut(id, key).text = text.to_owned();
        self.feed(id, key, kind, text)?;
        // The runtime takes a finished output_text part without marking text as streamed (it was not, or it would not
        // take it), so a later part's finished text is taken too.
        if kind == "output_text" && form == Form::PartDone {
            self.text_streamed = false;
        }
        Ok(())
    }

    /// Whether the runtime takes a finished text of `kind` that nothing streamed.
    fn takes(&self, kind: &str, form: Form, take_all: bool) -> bool {
        match kind {
            "output_text" => {
                if form == Form::PartDone {
                    !self.text_streamed
                } else {
                    form == Form::Completed && take_all
                }
            }
            "reasoning_text" => form == Form::PartDone && !self.reasoning_streamed,
            "refusal" => form == Form::PartDone,
            "arguments" => form != Form::PartDone && form != Form::SummaryAdded,
            _ => false,
        }
    }

    fn same_call(&self, id: &str, given: &Map<String, Value>) -> Step<()> {
        let item = &self.items[id];
        for (field, opened) in [("call_id", &item.call_id), ("name", &item.name)] {
            if given
                .get(field)
                .is_some_and(|value| value.as_str() != Some(opened.as_str()))
            {
                return Err(REFUSED);
            }
        }
        Ok(())
    }

    /// Checks a finished item's parts against what the stream opened and streamed for it.
    fn finish_item(
        &mut self,
        id: &str,
        given: &Map<String, Value>,
        form: Form,
        take_all: bool,
    ) -> Step<()> {
        let item_kind = self.items[id].kind;
        if item_kind == "function_call" {
            self.same_call(id, given)?;
            return self.finish(id, "args", given.get("arguments"), form, false);
        }
        let lists: Vec<(char, Option<&Value>, bool, &[&str])> = if item_kind == "message" {
            vec![(
                'c',
                given.get("content"),
                false,
                &["output_text", "refusal"],
            )]
        } else {
            vec![
                ('s', given.get("summary"), true, &["summary_text"]),
                ('c', given.get("content"), true, &["reasoning_text"]),
            ]
        };
        for (prefix, list, nullable, types) in lists {
            let list: &[Value] = match list {
                Some(Value::Array(list)) => list,
                None | Some(Value::Null) if nullable => &[],
                _ => return Err(REFUSED),
            };
            for (at, value) in list.iter().enumerate() {
                let value = value.as_object().ok_or(REFUSED)?;
                let Some(value_kind) = str_of(value, "type")
                    .filter(|kind| types.contains(kind))
                    .and_then(known_kind)
                else {
                    return Err(REFUSED);
                };
                let key = format!("{prefix}{at}");
                if !self.items[id].parts.contains_key(&key) {
                    self.open_part(id, &key, value_kind)?;
                }
                if self.part(id, &key).kind != value_kind {
                    return Err(REFUSED);
                }
                self.finish(id, &key, value.get(text_field(value_kind)), form, take_all)?;
            }
            let extra = self.items[id].parts.keys().any(|key| {
                key.starts_with(prefix)
                    && key[1..]
                        .parse::<u64>()
                        .map_or(true, |at| at >= list.len() as u64)
            });
            if extra {
                return Err(REFUSED);
            }
        }
        Ok(())
    }

    fn completed(&mut self, response: Option<&Value>) -> Step<()> {
        let output = response
            .and_then(Value::as_object)
            .and_then(|response| response.get("output"))
            .and_then(Value::as_array)
            .ok_or(REFUSED)?;
        // The runtime takes a finished response's message texts, all at once, only when the response has no text yet.
        let take_all = !self.has_text;
        let mut named = HashSet::new();
        for (at, given) in output.iter().enumerate() {
            // A finished response names the items its stream opened, most of them already finished, each once.
            let id = self.named_item(Some(given), Some(at.to_string()), true)?;
            if !named.insert(id.clone()) {
                return Err(REFUSED);
            }
            let given = given.as_object().ok_or(REFUSED)?;
            self.finish_item(&id, given, Form::Completed, take_all)?;
            if self.items[&id].kind == "message" {
                self.scan_completed(given.get("content"));
            }
        }
        // The runtime sends the message texts it takes here as one piece.
        let units: usize = self
            .feeds
            .iter()
            .filter(|(channel, _)| channel == "resp:all:text")
            .map(|(_, text)| utf16_units(text))
            .sum();
        if units > MAX_PIECE_UNITS {
            return Err(REFUSED);
        }
        Ok(())
    }

    /// Feeds a finished message's texts to a channel of their own. The runtime joins them in output order whether or not
    /// it takes the join, and they may have streamed in another order.
    fn scan_completed(&mut self, content: Option<&Value>) {
        let parts = content.and_then(Value::as_array).into_iter().flatten();
        for part in parts.filter_map(Value::as_object) {
            if str_of(part, "type") == Some("output_text")
                && let Some(text) = str_of(part, "text")
            {
                self.feeds
                    .push((COMPLETED_TEXT.to_owned(), text.to_owned()));
            }
        }
    }

    /// An incomplete response names only items its stream opened: the runtime reports a web search call it names.
    fn incomplete(&mut self, response: Option<&Value>) -> Step<()> {
        let response = response.and_then(Value::as_object).ok_or(REFUSED)?;
        let output = match response.get("output") {
            None | Some(Value::Null) => return Ok(()),
            Some(output) => output.as_array().ok_or(REFUSED)?,
        };
        let mut named = HashSet::new();
        for (at, given) in output.iter().enumerate() {
            let id = self.named_item(Some(given), Some(at.to_string()), true)?;
            if !named.insert(id) {
                return Err(REFUSED);
            }
        }
        Ok(())
    }
}

/// An item's own channel, in a namespace of its own so no item id can name a joined channel.
fn item_channel(id: &str, key: &str) -> String {
    format!("resp:item:{id}:{key}")
}

/// An id, call id or name: a string of 1 to `MAX_ID_BYTES` bytes.
fn is_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_ID_BYTES
}

/// A text's length as the panel counts it.
fn utf16_units(text: &str) -> usize {
    text.encode_utf16().count()
}

impl ModelStreamGuard {
    /// Feeds a channel and its JSON-unescaped twin.
    pub(super) fn feed_pair(
        &mut self,
        name: &str,
        text: &str,
        deps: &mut HashMap<String, usize>,
    ) -> IngestOutcome {
        if text.is_empty() {
            return IngestOutcome::Ok;
        }
        let res = self.feed_channel(name, text, false, deps);
        if res != IngestOutcome::Ok {
            return res;
        }
        self.feed_channel(&format!("{name}:unesc"), text, true, deps)
    }
}

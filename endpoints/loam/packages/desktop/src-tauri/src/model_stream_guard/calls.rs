//! What the runtime joins beyond one tool call or one request (phase 5 specification, 4.2; #5545), for
//! `ModelStreamGuard`. Mirrors `endpoints/loam/packages/host/src/copilot-stream-calls.ts` and passes the shared
//! fixture `endpoints/loam/packages/manifest/test/fixtures/model-run-cases.json`.

use super::{HOLD_BACK_MAX_BYTES, IngestOutcome, MAX_CHANNELS, ModelStreamGuard};
use crate::models::Kind;
use serde_json::Value;
use std::collections::HashMap;

/// The model's text already in a request's body, joined in order: what the text of the answer follows in a run's
/// reply. It includes earlier turns' replies, which no one reads joined to this one; that only refuses more.
pub fn earlier_reply(kind: Kind, body: &Value) -> String {
    let list = if kind == Kind::Openai {
        "input"
    } else {
        "messages"
    };
    let mut text = String::new();
    for item in body
        .get(list)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if item.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        match item.get("content") {
            Some(Value::String(content)) => text.push_str(content),
            Some(Value::Array(parts)) => {
                for part in parts {
                    text.push_str(part.get("text").and_then(Value::as_str).unwrap_or(""));
                }
            }
            _ => {}
        }
    }
    text
}

/// A field the runtime joins as text: nothing when it is left out, and `None` for a value that is not text.
fn joined(value: Option<&Value>) -> Option<&str> {
    match value {
        None | Some(Value::Null) => Some(""),
        Some(value) => value.as_str(),
    }
}

/// The ids and names of a stream's calls, each kept once and known by a small number from then on, so neither a
/// channel's name nor a queued frame holds a copy. `""` is `0`.
#[derive(Default)]
struct Names {
    known: HashMap<String, usize>,
    bytes: usize,
}

impl Names {
    fn number(&mut self, name: &str) -> Result<usize, IngestOutcome> {
        if name.is_empty() {
            return Ok(0);
        }
        if let Some(known) = self.known.get(name) {
            return Ok(*known);
        }
        self.bytes += name.len();
        if self.known.len() >= MAX_CHANNELS || self.bytes > HOLD_BACK_MAX_BYTES {
            return Err(IngestOutcome::Limit);
        }
        let number = self.known.len() + 1;
        self.known.insert(name.to_owned(), number);
        Ok(number)
    }
}

#[derive(Clone, Copy, Default)]
struct Call {
    id: usize,
    name: usize,
    /// Whether the runtime has announced the call, which it does once it has an id and a name.
    started: bool,
}

/// Text or arguments, and the channels that follow where the runtime and the panel join them.
#[derive(Default)]
pub(super) struct Placed<'a> {
    channels: Vec<String>,
    text: &'a str,
}

/// The arguments the panel joins by a call's id, whichever call they were sent for.
fn by_id(id: usize) -> String {
    format!("call:id:{id}")
}

/// An index as JavaScript's `Map` tells numbers apart: `0` and `-0` are one, and an integer equals its float.
fn slot(index: f64) -> u64 {
    if index == 0.0 { 0 } else { index.to_bits() }
}

/// The calls of a stream, placed as TanStack's adapters place them. A value of the wrong type in a field they join is
/// refused, since they join it as text all the same.
#[derive(Default)]
pub(super) struct StreamCalls {
    names: Names,
    calls: HashMap<u64, Call>,
    latest: Option<(f64, Call)>,
    /// The id of the Anthropic `tool_use` block that is open.
    open: Option<usize>,
}

impl StreamCalls {
    /// A Chat Completions `tool_calls` entry of the first choice (`chat-completions-text.ts`, checked against
    /// `@tanstack/openai-base` 1.0.4). It is placed by a numeric `index`, and one without by the latest call or the
    /// next free index when its id or name differs from the latest call's. The command is called with what its place
    /// joins.
    pub(super) fn chat_entry<'a>(&mut self, value: &'a Value) -> Result<Placed<'a>, IngestOutcome> {
        let entry = value.as_object().ok_or(IngestOutcome::Refused)?;
        let function = entry.get("function").and_then(Value::as_object);
        let field = |name| joined(function.and_then(|function| function.get(name)));
        let (Some(id), Some(name), Some(text)) =
            (joined(entry.get("id")), field("name"), field("arguments"))
        else {
            return Err(IngestOutcome::Refused);
        };
        let id = self.names.number(id)?;
        let name = self.names.number(name)?;

        let mut index = 0.0;
        if let Some(explicit) = entry.get("index").and_then(Value::as_f64) {
            index = explicit;
        } else if let Some((at, latest)) = self.latest {
            index = at;
            let next = if id != 0 && latest.id != 0 {
                id != latest.id
            } else {
                name != 0 && latest.name != 0 && name != latest.name
            };
            while next && (index == at || self.calls.contains_key(&slot(index))) {
                // Past 2^53 a float has no next integer: the runtime would never find a free index.
                if index + 1.0 == index {
                    return Err(IngestOutcome::Refused);
                }
                index += 1.0;
            }
        }
        let slot = slot(index);
        if !self.calls.contains_key(&slot) && self.calls.len() >= MAX_CHANNELS {
            return Err(IngestOutcome::Limit);
        }
        let call = self.calls.entry(slot).or_default();
        if id != 0 {
            // The panel would add the rest to whichever call already has the new id, in this answer or an earlier one.
            if call.started && id != call.id {
                return Err(IngestOutcome::Refused);
            }
            call.id = id;
        }
        if name != 0 {
            call.name = name;
        }
        call.started |= call.id != 0 && call.name != 0;
        self.latest = Some((index, *call));
        let mut channels = vec![format!("call:slot:{slot}")];
        // The panel ignores a call's arguments until it is announced.
        if call.started {
            channels.push(by_id(call.id));
        }
        Ok(Placed { channels, text })
    }

    /// A `finish_reason` ends every call of the first choice; an entry after it opens new ones.
    pub(super) fn finish(&mut self) {
        self.calls.clear();
    }

    /// An Anthropic `content_block_start` (`adapters/text.ts`, checked against `@tanstack/ai-anthropic` 1.2.1). The
    /// runtime adds arguments to the block opened last, whatever `index` they name, and drops them for any other type.
    fn open_block(&mut self, block: Option<&Value>) -> Result<(), IngestOutcome> {
        self.open = None;
        let Some(block) = block.filter(|block| kind(block) == Some("tool_use")) else {
            return Ok(());
        };
        let id = block.get("id").and_then(Value::as_str);
        self.open = Some(self.names.number(id.ok_or(IngestOutcome::Refused)?)?);
        Ok(())
    }

    /// An Anthropic `content_block_delta`: the text or arguments the runtime takes from it.
    fn block_delta<'a>(&self, delta: Option<&'a Value>) -> Result<Placed<'a>, IngestOutcome> {
        let Some(delta) = delta else {
            return Ok(Placed::default());
        };
        let (channel, field) = match (kind(delta), self.open) {
            (Some("text_delta"), _) => ("run:text".to_owned(), "text"),
            (Some("input_json_delta"), Some(id)) => (by_id(id), "partial_json"),
            _ => return Ok(Placed::default()),
        };
        let text = delta.get(field).and_then(Value::as_str);
        Ok(Placed {
            channels: vec![channel],
            text: text.ok_or(IngestOutcome::Refused)?,
        })
    }
}

fn kind(value: &Value) -> Option<&str> {
    value.get("type").and_then(Value::as_str)
}

impl ModelStreamGuard {
    /// Feeds what the runtime takes from an Anthropic content block event. Its client passes over an event that is
    /// not named, or that it does not know, so one is read only by its own name and refused under another.
    pub(super) fn feed_block_event(
        &mut self,
        event: Option<&str>,
        data: &Value,
        deps: &mut HashMap<String, usize>,
    ) -> IngestOutcome {
        let (Some(event), Some(kind)) = (event, kind(data)) else {
            return IngestOutcome::Ok;
        };
        if !matches!(
            kind,
            "content_block_start" | "content_block_delta" | "content_block_stop"
        ) {
            return IngestOutcome::Ok;
        }
        if event != kind {
            return IngestOutcome::Refused;
        }
        match kind {
            "content_block_start" => match self.calls.open_block(data.get("content_block")) {
                Ok(()) => IngestOutcome::Ok,
                Err(outcome) => outcome,
            },
            "content_block_delta" => {
                let placed = self.calls.block_delta(data.get("delta"));
                self.feed_placed(placed, deps)
            }
            _ => {
                self.calls.open = None;
                IngestOutcome::Ok
            }
        }
    }

    /// Feeds text or arguments to every channel that follows where they are joined.
    pub(super) fn feed_placed(
        &mut self,
        placed: Result<Placed<'_>, IngestOutcome>,
        deps: &mut HashMap<String, usize>,
    ) -> IngestOutcome {
        let Placed { channels, text } = match placed {
            Ok(placed) => placed,
            Err(outcome) => return outcome,
        };
        for channel in channels {
            let res = self.feed_pair(&channel, text, deps);
            if res != IngestOutcome::Ok {
                return res;
            }
        }
        IngestOutcome::Ok
    }
}

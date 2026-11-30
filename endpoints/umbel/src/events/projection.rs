//! The host's [`Projection`] (phase 6 specification, section 3.1): what a journal line and an
//! event line say, which the event log (`umbel-store-embedded`'s `FileEventLog`) never reads
//! itself. A journal entry is AFD's [`JournalEntry`]; its event is [`Event::from_entry`] in the
//! space [`candidate_space`] names; an event is readable by a token of its envelope's `access`,
//! or by everyone when it is version 0. A plugin event written before #3415's fix is read as its
//! writer's ([`legacy_lanes`](super::legacy_lanes), #3415): the line stays as written, and every
//! read of it, the log's visibility index included, sees the bounded set.

use super::event::{Event, candidate_space};
use crate::versions::EVENT_VERSION;
use crate::workspace::SpaceId;
use afd::JournalEntry;
use serde_json::Value;
use std::any::Any;
use umbel_store::state::{EventView, JournalEntryView, LineError, Projection};

/// Largest integer a JavaScript number represents exactly, matching `spec/journal.md`.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// AFD's journal entries and the host's events.
pub(crate) struct HostProjection;

/// A journal entry as the log hands it back.
pub(crate) struct HostEntry(pub(crate) JournalEntry);

/// An event as the log hands it back.
pub(crate) struct HostEvent(pub(crate) Event);

impl JournalEntryView for HostEntry {
    fn seq(&self) -> u64 {
        self.0.seq
    }

    fn timestamp_ms(&self) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(&self.0.timestamp)
            .ok()
            .map(|at| at.timestamp_millis())
    }

    fn trace_id(&self) -> Option<&str> {
        self.0.trace_id.as_deref()
    }

    fn space(&self) -> Option<String> {
        candidate_space(&self.0.result).map(|space| space.to_string())
    }

    fn event(&self, space: &str, seq: u64) -> Result<String, String> {
        let space = SpaceId::parse(space).map_err(|error| error.to_string())?;
        Ok(Event::from_entry(&self.0, &space, seq).to_line())
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

impl EventView for HostEvent {
    fn seq(&self) -> u64 {
        self.0.seq
    }

    fn journal_seq(&self) -> u64 {
        self.0.journal_seq
    }

    fn access(&self) -> Option<&[String]> {
        access_of(&self.0)
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

impl Projection for HostProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let entry: JournalEntry =
            serde_json::from_slice(line).map_err(|error| format!("is not valid JSON: {error}"))?;
        if entry.seq < 1
            || entry.seq > MAX_SAFE_INTEGER
            || !entry.duration_ms.is_finite()
            || entry
                .output_budget
                .is_some_and(|budget| !(1..=MAX_SAFE_INTEGER).contains(&budget))
        {
            return Err("is not a journal entry".to_owned());
        }
        Ok(Box::new(HostEntry(entry)))
    }

    fn timestamp_ms(&self, line: &[u8]) -> Option<i64> {
        #[derive(serde::Deserialize)]
        struct TimestampHeader {
            timestamp: String,
        }
        let header: TimestampHeader = serde_json::from_slice(line).ok()?;
        chrono::DateTime::parse_from_rfc3339(&header.timestamp)
            .ok()
            .map(|at| at.timestamp_millis())
    }

    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        let value: Value = serde_json::from_slice(line)
            .map_err(|error| LineError::Damaged(format!("is not JSON: {error}")))?;
        match value.get("version").and_then(Value::as_u64) {
            Some(version) if version <= u64::from(EVENT_VERSION) => {}
            other => {
                return Err(LineError::Unreadable(format!(
                    "is event version {}; this umbel reads event versions 0 to {EVENT_VERSION}. Upgrade umbel to read it.",
                    other.map_or_else(|| "unknown".to_owned(), |version| version.to_string())
                )));
            }
        }
        let mut event: Event = serde_json::from_value(value)
            .map_err(|error| LineError::Damaged(format!("is not an event: {error}")))?;
        super::legacy_lanes::bound(&mut event);
        Ok(Box::new(HostEvent(event)))
    }

    fn epoch(&self) -> &str {
        super::legacy_lanes::EPOCH
    }
}

/// Who may read `event`: its envelope's `access`, or `None` for a version 0 line, which carries
/// no access set and is read by every reader of the space.
pub(crate) fn access_of(event: &Event) -> Option<&[String]> {
    (event.version != 0).then_some(event.provenance.access.as_slice())
}

/// The host's entry back from the log's view of it.
pub(crate) fn entry_of(view: Box<dyn JournalEntryView>) -> Result<JournalEntry, String> {
    view.into_any()
        .downcast::<HostEntry>()
        .map(|entry| entry.0)
        .map_err(|_| "the journal was read by another projection".to_owned())
}

/// The host's event back from the log's view of it.
pub(crate) fn event_of(view: Box<dyn EventView>) -> Result<Event, String> {
    view.into_any()
        .downcast::<HostEvent>()
        .map(|event| event.0)
        .map_err(|_| "the event stream was read by another projection".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_of_another_version_is_refused_naming_the_upgrade() {
        let Err(LineError::Unreadable(problem)) =
            HostProjection.event(b"{\"version\":7,\"seq\":1,\"journalSeq\":1}")
        else {
            panic!("a newer event was read");
        };
        assert!(problem.starts_with("is event version 7;"), "{problem}");
        assert!(problem.contains("Upgrade umbel"), "{problem}");
    }

    #[test]
    fn a_line_that_is_not_an_event_is_damage_named_for_the_log() {
        let Err(LineError::Damaged(problem)) = HostProjection.event(b"{\"version\":1}") else {
            panic!("a line without an event was read");
        };
        assert!(problem.starts_with("is not an event: "), "{problem}");
        let Err(problem) = HostProjection.entry(b"{\"seq\":0}") else {
            panic!("a line without an entry was read");
        };
        assert!(problem.starts_with("is not valid JSON: "), "{problem}");
    }

    #[test]
    fn a_line_is_dated_by_its_timestamp_alone() {
        assert_eq!(
            HostProjection.timestamp_ms(b"{\"timestamp\":\"1970-01-01T00:00:01.500Z\"}"),
            Some(1_500)
        );
        assert_eq!(HostProjection.timestamp_ms(b"{\"seq\":1}"), None);
        assert_eq!(HostProjection.timestamp_ms(b"not json"), None);
    }
}

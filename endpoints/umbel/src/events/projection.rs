//! The host's [`Projection`] (phase 6 specification, section 3.1): what a journal line and an
//! event line say, which the event log (`umbel-store-embedded`'s `FileEventLog`) never reads
//! itself. A journal entry is AFD's [`JournalEntry`]; its event is [`Event::from_entry`] in the
//! space [`candidate_space`] names; an event is readable by a token of its envelope's `access`,
//! or by everyone when it is version 0, and a plugin event of version 3 that a host
//! before #3296's fix left readable by the space only by its writer ([`access_of`], #3415).

use super::event::{Event, candidate_space};
use crate::versions::EVENT_VERSION;
use crate::workspace::SpaceId;
use afd::JournalEntry;
use serde_json::Value;
use std::any::Any;
use std::borrow::Cow;
use umbel_store::state::{EventView, JournalEntryView, LineError, Projection};

/// Largest integer a JavaScript number represents exactly, matching `spec/journal.md`.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// AFD's journal entries and the host's events.
pub(crate) struct HostProjection;

/// A journal entry as the log hands it back.
pub(crate) struct HostEntry(pub(crate) JournalEntry);

/// An event as the log hands it back, with the access [`access_of`] reads in place of its
/// envelope's when they differ (an old plugin event's), held so the log's view can lend it.
pub(crate) struct HostEvent(pub(crate) Event, Option<Vec<String>>);

impl HostEvent {
    pub(crate) fn new(event: Event) -> Self {
        let read_as = match access_of(&event) {
            Some(Cow::Owned(access)) => Some(access),
            _ => None,
        };
        Self(event, read_as)
    }
}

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
        match &self.1 {
            Some(read_as) => Some(read_as),
            None => (self.0.version != 0).then_some(self.0.provenance.access.as_slice()),
        }
    }

    fn space(&self) -> Option<&str> {
        Some(self.0.space.as_str())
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
        serde_json::from_value(value)
            .map(|event| Box::new(HostEvent::new(event)) as Box<dyn EventView>)
            .map_err(|error| LineError::Damaged(format!("is not an event: {error}")))
    }
}

/// The event version a host wrote when declared records (records-lane plugins) arrived (#1048,
/// 2026-11-12): versions 1 and 2 predate them, so no event of theirs is a records-lane write.
pub(crate) const LANE_RECORDS_EVENT_VERSION: u32 = 3;
/// The first event version whose host sets a records-lane plugin's event access from the
/// records its call wrote (#3296); a plugin event of version 3 may carry `space` for private
/// records.
pub(crate) const LANE_ACCESS_EVENT_VERSION: u32 = 4;

/// Who may read `event`: its envelope's `access`, or `None` for a version 0 line, which carries
/// no access set and is read by every reader of the space.
///
/// A plugin's event of version 3 whose access is exactly `["space"]` is its writer's alone
/// (#3415): until #3296's fix the host left a records-lane plugin's event (ideas') at the
/// default `space` whatever its records' access, and the line cannot tell that default from a
/// space the plugin meant, nor a records-lane plugin from another. So every such old plugin event
/// loses its other readers, on the stored stream and on a rebuild from the journal alike, and
/// nothing stored is rewritten. A writer reads it through its own principal (and a legacy one
/// through `principal.equivalents`); an event with no principal is read by no caller, the
/// operator's and stdio's included.
pub(crate) fn access_of(event: &Event) -> Option<Cow<'_, [String]>> {
    if event.version == 0 {
        return None;
    }
    let access = event.provenance.access.as_slice();
    if (LANE_RECORDS_EVENT_VERSION..LANE_ACCESS_EVENT_VERSION).contains(&event.version)
        && event.provenance.plugin.is_some()
        && access == ["space"]
    {
        let writer = event
            .provenance
            .principal
            .as_ref()
            .map(|principal| format!("principal:{principal}"));
        return Some(Cow::Owned(writer.into_iter().collect()));
    }
    Some(Cow::Borrowed(access))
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

    /// A journal line of a successful mutation in `main` by ada, stamped with the event `version`
    /// a host journaled it at, from `plugin` when given, and with `access` as the envelope's
    /// supplied access when given.
    fn journal_line(version: u64, plugin: Option<&str>, access: Option<&[&str]>) -> Vec<u8> {
        let mut metadata = serde_json::json!({
            "dev.umbel/mutation": true,
            "dev.umbel/space": "main",
            "dev.umbel/event-version": version,
        });
        if let Some(plugin) = plugin {
            metadata["dev.umbel/plugin"] = serde_json::json!({ "id": plugin, "kind": "compiled" });
        }
        if let Some(access) = access {
            metadata["dev.umbel/provenance"] = serde_json::json!({ "access": access });
        }
        serde_json::json!({
            "seq": 1,
            "timestamp": "2026-11-29T10:15:00.000Z",
            "command": "ideas-capture",
            "input": {},
            "actor": { "kind": "human", "id": "ada" },
            "contextDigest": { "hash": "sha256:00", "interface": "agent" },
            "result": { "success": true, "data": {}, "metadata": metadata },
            "durationMs": 1
        })
        .to_string()
        .into_bytes()
    }

    /// Who may read the event `line` projects into, as the log's view reads it back, rebuilt
    /// from the journal as a rebuild projects it.
    fn read_access(line: &[u8]) -> Option<Vec<String>> {
        let entry = HostProjection.entry(line).expect("an entry");
        let event = entry.event("main", 1).expect("an event");
        let view = HostProjection
            .event(event.as_bytes())
            .expect("an event line");
        view.access().map(<[String]>::to_vec)
    }

    // #3415: a host before #3296's fix journaled a records-lane plugin's event with no access of
    // its own, so it projects as `space`, on the stored stream and again on a rebuild. Read back,
    // it is its writer's alone.
    #[test]
    fn an_old_plugin_event_readable_by_the_space_is_its_writers_alone() {
        let writer = Some(vec!["principal:human:ada".to_owned()]);
        assert_eq!(read_access(&journal_line(3, Some("ideas"), None)), writer);
        assert_eq!(
            read_access(&journal_line(3, Some("notes"), Some(&["space"]))),
            writer
        );
    }

    #[test]
    fn a_current_or_narrower_or_host_event_keeps_its_access() {
        let space = Some(vec!["space".to_owned()]);
        // Version 4 is written by a host that sets a lane writer's access itself.
        assert_eq!(
            read_access(&journal_line(4, Some("ideas"), Some(&["space"]))),
            space
        );
        // An old event the plugin narrowed, and an old host command's, are read as written.
        assert_eq!(
            read_access(&journal_line(
                3,
                Some("memory"),
                Some(&["principal:human:bo"])
            )),
            Some(vec!["principal:human:bo".to_owned()])
        );
        assert_eq!(read_access(&journal_line(3, None, None)), space);
        // Versions 1 and 2 predate declared records, so no plugin event of theirs is a
        // records-lane write: a space-wide one stays the space's.
        assert_eq!(
            read_access(&journal_line(1, Some("notes"), Some(&["space"]))),
            space
        );
        assert_eq!(
            read_access(&journal_line(2, Some("knowledge"), None)),
            space
        );
        // A version 0 line carries no access and is read by every reader of the space.
        assert_eq!(read_access(&journal_line(0, Some("ideas"), None)), None);
    }

    #[test]
    fn an_old_plugin_event_with_no_principal_is_read_by_no_sealed_caller() {
        let mut line: serde_json::Value =
            serde_json::from_slice(&journal_line(3, Some("ideas"), None)).unwrap();
        line.as_object_mut().unwrap().remove("actor");
        let line = line.to_string();
        assert_eq!(read_access(line.as_bytes()), Some(Vec::new()));
    }
}

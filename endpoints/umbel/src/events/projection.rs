//! The host's [`Projection`] (phase 6 specification, section 3.1): what a journal line and an
//! event line say, which the event log (`umbel-store-embedded`'s `FileEventLog`) never reads
//! itself. A journal entry is AFD's [`JournalEntry`]; its event is [`Event::from_entry`] in the
//! space [`candidate_space`] names; an event is readable by a token of its envelope's `access`
//! ([`access_of`]). D233's read rule for an old plugin event (#3415) is now a rewrite: `umbel
//! workspace migrate` gave each such event its writer's access when it moved it to version 5.

use super::event::{Event, candidate_space};
use crate::versions::{CURSOR_VERSION, EVENT_VERSION};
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

impl HostEvent {
    pub(crate) fn new(event: Event) -> Self {
        Self(event)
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

    fn event(&self, space: &str, seq: u64) -> Result<String, LineError> {
        let space = SpaceId::parse(space).map_err(|error| LineError::Damaged(error.to_string()))?;
        Event::from_entry(&self.0, &space, seq).map(|event| event.to_line())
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
        Some(access_of(&self.0))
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
            Some(version) if version == u64::from(EVENT_VERSION) => {}
            Some(version) if version < u64::from(EVENT_VERSION) => {
                return Err(LineError::MigrationRequired(format!(
                    "is event version {version}, which this umbel no longer reads; it reads event version {EVENT_VERSION}. Run `umbel workspace migrate backup=<dir>` to move it."
                )));
            }
            Some(version) => {
                return Err(LineError::UpgradeRequired(format!(
                    "is event version {version}; this umbel reads event version {EVENT_VERSION}; upgrade umbel to read it."
                )));
            }
            None => {
                return Err(LineError::Damaged(
                    "has no whole-number event version".to_owned(),
                ));
            }
        }
        // A version 5 line written before the cursor's collapse (D259) holds version 0's cursor:
        // the migrator moves it, as it moves an older line.
        // Any other cursor is refused too: a newer umbel's as unreadable, naming the upgrade, and
        // what is not a cursor at all as damaged.
        if let Some(cursor) = value.get("cursor").and_then(Value::as_str)
            && super::Cursor::parse(cursor).is_err()
        {
            let shown = cursor.chars().take(64).collect::<String>();
            return Err(if super::Cursor::parse_retired(cursor).is_ok() {
                LineError::MigrationRequired(format!(
                    "holds cursor `{shown}`, of a cursor version this umbel no longer reads; it reads cursor version {CURSOR_VERSION}. Run `umbel workspace migrate backup=<dir>` to move it."
                ))
            } else if let Some(version) = super::Cursor::newer_version(cursor) {
                LineError::UpgradeRequired(format!(
                    "holds a cursor of version {version}; this umbel reads cursor version {CURSOR_VERSION}; upgrade umbel to read it."
                ))
            } else {
                LineError::Damaged(format!("holds `{shown}`, which is not a cursor"))
            });
        }
        serde_json::from_value(value)
            .map(|event| Box::new(HostEvent::new(event)) as Box<dyn EventView>)
            .map_err(|error| LineError::Damaged(format!("is not an event: {error}")))
    }
}

/// Who may read `event`: its envelope's `access`. An empty one, D233's version 3 plugin event
/// that had no writer as the migrator moved it, is read by no caller, the operator's and stdio's
/// included.
pub(crate) fn access_of(event: &Event) -> &[String] {
    event.provenance.access.as_slice()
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
        let Err(LineError::UpgradeRequired(problem)) =
            HostProjection.event(b"{\"version\":7,\"seq\":1,\"journalSeq\":1}")
        else {
            panic!("a newer event was read");
        };
        assert!(problem.starts_with("is event version 7;"), "{problem}");
        assert!(problem.contains("upgrade umbel"), "{problem}");
    }

    #[test]
    fn a_version_5_line_reads_only_a_version_2_cursor() {
        let example: Value =
            serde_json::from_str(include_str!("../../schemas/examples/event.v5.json")).unwrap();
        let with = |cursor: &str| {
            let mut line = example.clone();
            line["cursor"] = Value::from(cursor);
            serde_json::to_vec(&line).unwrap()
        };
        assert!(HostProjection.event(&with("v2:main:88")).is_ok());
        assert!(matches!(
            HostProjection.event(&with("v0:main:88")),
            Err(LineError::MigrationRequired(problem)) if problem.contains("umbel workspace migrate")
        ));
        assert!(matches!(
            HostProjection.event(&with("v3:main:88")),
            Err(LineError::UpgradeRequired(problem)) if problem.contains("upgrade umbel")
        ));
        for damaged in ["v0:main:088", "v1.AAAA", "v2.AAAA", "main:88"] {
            let Err(LineError::Damaged(problem)) = HostProjection.event(&with(damaged)) else {
                panic!("{damaged} was read");
            };
            assert!(problem.contains("not a cursor"), "{problem}");
        }
    }

    #[test]
    fn a_line_that_is_not_an_event_is_damage_named_for_the_log() {
        let Err(LineError::Damaged(problem)) = HostProjection.event(b"{\"version\":5}") else {
            panic!("a line without an event was read");
        };
        assert!(problem.starts_with("is not an event: "), "{problem}");
        // A version that is missing or not a whole number says nothing of a newer umbel (#6280).
        for line in [
            "{}",
            r#"{"version":"bad"}"#,
            r#"{"version":null}"#,
            r#"{"version":-1}"#,
            r#"{"version":7.5}"#,
            "[]",
        ] {
            match HostProjection.event(line.as_bytes()) {
                Err(LineError::Damaged(problem)) => {
                    assert_eq!(problem, "has no whole-number event version", "{line}");
                }
                Err(other) => panic!("{line} is not reported as damage: {other:?}"),
                Ok(_) => panic!("{line} was read"),
            }
        }
        assert!(matches!(
            HostProjection.event(br#"{"version":7}"#),
            Err(LineError::UpgradeRequired(_))
        ));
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

    #[test]
    fn a_version_5_event_is_read_by_its_access() {
        let space = Some(vec!["space".to_owned()]);
        assert_eq!(
            read_access(&journal_line(5, Some("ideas"), Some(&["space"]))),
            space
        );
        assert_eq!(read_access(&journal_line(5, None, None)), space);
        assert_eq!(
            read_access(&journal_line(
                5,
                Some("memory"),
                Some(&["principal:human:bo"])
            )),
            Some(vec!["principal:human:bo".to_owned()])
        );
    }

    // D233's version 3 plugin event with no writer, as the migrator moves it: an empty access,
    // which no command can supply, is read by no caller.
    #[test]
    fn an_explicitly_empty_access_is_read_by_no_caller() {
        assert_eq!(
            read_access(&journal_line(5, Some("ideas"), Some(&[]))),
            Some(Vec::new())
        );
    }

    #[test]
    fn an_entry_of_a_retired_event_version_is_refused_naming_the_migrator() {
        for version in [0, 1, 3, 4] {
            let entry = HostProjection
                .entry(&journal_line(version, Some("ideas"), None))
                .expect("an entry");
            let problem = entry.event("main", 1).expect_err("a retired event");
            assert!(
                matches!(&problem, LineError::MigrationRequired(text) if text.contains("umbel workspace migrate")),
                "{version}: {problem:?}"
            );
        }
        let entry = HostProjection
            .entry(&journal_line(6, None, None))
            .expect("an entry");
        assert!(matches!(
            entry.event("main", 1),
            Err(LineError::UpgradeRequired(problem)) if problem.contains("upgrade umbel")
        ));
        let Err(LineError::MigrationRequired(problem)) =
            HostProjection.event(b"{\"version\":4,\"seq\":1,\"journalSeq\":1}")
        else {
            panic!("a retired event line was read");
        };
        assert!(problem.contains("umbel workspace migrate"), "{problem}");
    }
}

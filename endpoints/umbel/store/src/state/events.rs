//! Host event log and journal trait (phase 6 specification, sections 3.1 and 5.3; D29, D133).
//!
//! Appends a journal entry and any projected space event(s) in one atomic unit, assigning dense,
//! commit-ordered sequence numbers for the journal and for each space's event stream.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::access::ReaderFilter;

use super::StateResult;

/// A journal entry to append to the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalAppend {
    /// Timestamp (UTC RFC 3339 or epoch ms string).
    pub at: String,
    /// Writing call's trace id, if any.
    pub trace_id: Option<String>,
    /// Whole serialized journal record JSON (everything except `seq`, which the log assigns).
    pub payload: Value,
}

/// One projected space event to append atomically alongside its journal entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventAppend {
    /// Target space id.
    pub space: String,
    /// Access tokens that may read this event (for SQL / reader filtering).
    pub access: Vec<String>,
    /// Whole serialized event JSON (`seq` and `journalSeq` are filled by the log).
    pub payload: Value,
}

/// A stored journal entry with its assigned sequence number.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntryRecord {
    /// Dense journal sequence number, starting at 1.
    pub seq: u64,
    /// Timestamp.
    pub at: String,
    /// Trace id, if any.
    pub trace_id: Option<String>,
    /// Serialized entry payload.
    pub payload: Value,
}

/// A stored space event with its assigned sequence numbers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventRecord {
    /// Dense per-space event sequence number, starting at 1.
    pub seq: u64,
    /// Originating journal sequence number.
    pub journal_seq: u64,
    /// Space id.
    pub space: String,
    /// Access tokens controlling visibility.
    pub access: Vec<String>,
    /// Serialized event payload.
    pub payload: Value,
}

/// Head of one space's event stream (0, 0 when empty).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventTail {
    /// Highest event sequence number in the space.
    pub seq: u64,
    /// Highest journal sequence number projected into the space.
    pub journal_seq: u64,
}

/// One page of readable events returned by [`EventLog::read_events`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EventPage {
    /// Events after the requested position, ascending by `seq`.
    pub events: Vec<EventRecord>,
    /// Whether more readable events follow this page.
    pub has_more: bool,
}

/// Journal and per-space event log trait (section 3.1, 5.3).
pub trait EventLog: Send + Sync {
    /// Atomically append one journal entry and zero or more projected space events.
    ///
    /// Assigns the next dense journal `seq` and, for each event, the next dense per-space `seq`.
    /// Returns the stored journal entry with its assigned `seq`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn append(
        &self,
        entry: JournalAppend,
        events: Vec<EventAppend>,
    ) -> StateResult<JournalEntryRecord>;

    /// Read journal entries with `seq > after`, ascending, at most `limit`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn read_journal(&self, after: u64, limit: u32) -> StateResult<Vec<JournalEntryRecord>>;

    /// Highest journal sequence number (0 when empty).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn journal_head(&self) -> StateResult<u64>;

    /// Read up to `limit` events of `space` with `seq > after` that `reader` may read, ascending.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn read_events(
        &self,
        space: &str,
        after: u64,
        limit: u32,
        reader: &ReaderFilter,
    ) -> StateResult<EventPage>;

    /// Highest event sequence number in `space` at or below `at` that `reader` may read (0 when
    /// none).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn last_readable_at(&self, space: &str, at: u64, reader: &ReaderFilter) -> StateResult<u64>;

    /// Count all events in `space` that `reader` may read.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn count_readable(&self, space: &str, reader: &ReaderFilter) -> StateResult<u64>;

    /// Unfiltered tail of `space`'s event stream (operator/internal use).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn space_tail(&self, space: &str) -> StateResult<EventTail>;

    /// Atomically replace `space`'s event stream with `events` (for `event-rebuild`), **only if**
    /// the journal's head is still `expected_journal_head`.
    ///
    /// The backend checks `journal_head == expected_journal_head` inside the same lock or
    /// transaction as the replacement; if a concurrent [`Self::append`] advanced the journal after
    /// the caller read it, the replacement fails with [`super::StateError::Conflict`] and writes
    /// nothing so no concurrently appended event can be lost.
    ///
    /// # Errors
    /// [`super::StateError::Conflict`] if the journal head moved past `expected_journal_head`;
    /// other [`super::StateError`] variants on lock/I/O failure.
    fn replace_space_events(
        &self,
        space: &str,
        expected_journal_head: u64,
        events: Vec<EventRecord>,
    ) -> StateResult<u64>;
}

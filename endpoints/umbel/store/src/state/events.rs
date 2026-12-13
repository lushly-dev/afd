//! The journal and its event streams (phase 6 specification, sections 3.1, 5.2 and 5.3; D29,
//! D66, D209, D230).
//!
//! The host journals its commands (D29). A successful mutation in a space also becomes that
//! space's next event: a projection of its journal entry, numbered densely per space. The journal
//! is the source of truth; every stream can be rebuilt from it.
//!
//! The trait says what every backend keeps, and leaves when a stream catches up to the backend:
//! - **On one machine** (`umbel-store-embedded`), [`EventLog::append`] writes the entry with a
//!   pending mark for its space, committing concurrent appends together under the workspace lock,
//!   and [`EventLog::catch_up`] projects the space later under that space's own lock, so a slow
//!   space never holds the journal or another space (D230).
//! - **In a shared deployment** (section 5.3), `append` writes the entry and its event in one
//!   transaction; nothing is ever pending, and `catch_up` only reads the stream's head.
//!
//! Either way an entry's event is written once, in journal order, and a crash between the two
//! loses neither: the pending mark (or the transaction) outlives it. D66 holds: a failure to
//! project never changes a command's result, and the next catch-up finishes it.
//!
//! The log does not know what an entry or an event says. The host does, and opens every log with
//! its [`Projection`]: how a stored line reads, which space an entry's event belongs to, the
//! event's line for a given number, and who may read an event. A backend stores, numbers and
//! filters lines; it never builds or interprets their content.

use std::any::Any;
use std::fmt;

use crate::access::ReaderFilter;
use crate::error::StoreError;

use super::{StateError, StateResult};

/// A journal entry for the log to number and keep.
pub struct JournalAppend {
    /// The entry's stored line for the `seq` the log gives it: JSON, without a newline. The log
    /// calls it once, while it holds whatever makes `seq` the next one.
    pub line: Box<dyn FnOnce(u64) -> String + Send>,
    /// The space whose stream the entry's event joins: the projection's answer for this line
    /// ([`JournalEntryView::space`]) when that space is one of the workspace's, `None` otherwise.
    /// The log writes the event (a shared deployment) or marks the space pending (one machine)
    /// in the same commit from it, without reading the line. A catch-up or rebuild of a space
    /// projects every entry whose projection names it, so the caller must give this answer for
    /// every append, or a shared log would keep the entry without its event.
    pub space: Option<String>,
}

impl JournalAppend {
    /// An entry whose line `line` writes, projecting into `space` when it is `Some`.
    pub fn new(line: impl FnOnce(u64) -> String + Send + 'static, space: Option<String>) -> Self {
        Self {
            line: Box::new(line),
            space,
        }
    }
}

impl fmt::Debug for JournalAppend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JournalAppend")
            .field("space", &self.space)
            .finish_non_exhaustive()
    }
}

/// One stored journal entry as the host's [`Projection`] read it.
pub trait JournalEntryView: Send {
    /// The entry's `seq`: from 1, increasing.
    fn seq(&self) -> u64;
    /// The entry's time in milliseconds since the Unix epoch, when it parses.
    fn timestamp_ms(&self) -> Option<i64>;
    /// The call's trace id, when it had one.
    fn trace_id(&self) -> Option<&str>;
    /// The space whose stream this entry's event joins, or `None` (a read, a failure, or a
    /// result naming no space).
    fn space(&self) -> Option<String>;
    /// This entry as event `seq` of `space`: the event's line, JSON without a newline.
    ///
    /// # Errors
    /// Why it cannot be one: [`LineError::Damaged`] (a space that is not a space id), or an entry
    /// of a newer ([`LineError::UpgradeRequired`]) or retired ([`LineError::MigrationRequired`]) event
    /// version.
    fn event(&self, space: &str, seq: u64) -> Result<String, LineError>;
    /// The host's own value, for the host to take back.
    fn into_any(self: Box<Self>) -> Box<dyn Any + Send>;
}

/// One stored event as the host's [`Projection`] read it.
pub trait EventView: Send {
    /// The event's number in its space: from 1, increasing by 1.
    fn seq(&self) -> u64;
    /// The `seq` of the journal entry it projects.
    fn journal_seq(&self) -> u64;
    /// The tokens that may read it, or `None` for an event that carries no access set (event
    /// version 0, written before access sets), which every reader of the space reads.
    fn access(&self) -> Option<&[String]>;
    /// The space recorded in the event body, when the host's event type carries one.
    fn space(&self) -> Option<&str> {
        None
    }
    /// The host's own value, for the host to take back.
    fn into_any(self: Box<Self>) -> Box<dyn Any + Send>;
}

/// Why a stored event line does not read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LineError {
    /// It is not an event: the problem, as `is not JSON: …`, which the log puts after the line's
    /// place ("line 3 is not JSON: …") in a damage report.
    Damaged(String),
    /// It is an event this host cannot read (a newer version): the whole sentence after the
    /// line's place, naming what to do, reported as it is. The operator upgrades the host.
    UpgradeRequired(String),
    /// It is an event of a version this host no longer reads (a retired one): the whole sentence
    /// after the line's place, naming what to do, reported as it is. The operator migrates it.
    MigrationRequired(String),
}

impl fmt::Display for LineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.problem())
    }
}

impl LineError {
    /// The problem as the log reports it, after the line's place.
    #[must_use]
    pub fn problem(&self) -> &str {
        match self {
            Self::Damaged(problem)
            | Self::UpgradeRequired(problem)
            | Self::MigrationRequired(problem) => problem,
        }
    }

    /// The same problem, reported as `message`, as the state error of `store`: damage is
    /// [`StateError::Corrupt`], a newer event [`StateError::UpgradeRequired`] and a retired one
    /// [`StateError::MigrationRequired`], so a host tells them apart without reading the message.
    #[must_use]
    pub fn into_state(self, store: &'static str, message: String) -> StateError {
        match self {
            Self::Damaged(_) => StateError::Corrupt { store, message },
            Self::UpgradeRequired(_) => StateError::UpgradeRequired { store, message },
            Self::MigrationRequired(_) => StateError::MigrationRequired { store, message },
        }
    }

    /// The same, as a store error: [`StoreError::Corrupt`], [`StoreError::UpgradeRequired`] or
    /// [`StoreError::MigrationRequired`].
    #[must_use]
    pub fn into_store(self, message: String) -> StoreError {
        match self {
            Self::Damaged(_) => StoreError::Corrupt(message),
            Self::UpgradeRequired(_) => StoreError::UpgradeRequired(message),
            Self::MigrationRequired(_) => StoreError::MigrationRequired(message),
        }
    }
}

/// What the host knows about its journal entries and events, which a log does not (D29): an
/// entry is AFD's journal entry, and its event is the host's projection of it. A log calls it
/// to read each line it streams, to build each event it writes, and to filter each event it
/// returns.
pub trait Projection: Send + Sync {
    /// Read one stored journal line.
    ///
    /// # Errors
    /// The problem, as `is not valid JSON: …` or `is not a journal entry`; the log names the
    /// line before it.
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String>;

    /// The time of one stored journal line in milliseconds since the Unix epoch, read from its
    /// time alone, so a line that is not a whole entry still dates its segment for retention by
    /// age. By default the time of [`Self::entry`]'s entry.
    fn timestamp_ms(&self, line: &[u8]) -> Option<i64> {
        self.entry(line).ok().and_then(|entry| entry.timestamp_ms())
    }

    /// Read one stored event line.
    ///
    /// # Errors
    /// [`LineError`].
    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError>;
}

/// The last event of a space's stream: its `seq` and its `journalSeq` (both 0 when empty).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EventTail {
    /// The last event's number.
    pub seq: u64,
    /// The `seq` of the journal entry it projects.
    pub journal_seq: u64,
}

/// What a catch-up did for one space.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CaughtUp {
    /// Events in the stream afterwards.
    pub events: u64,
    /// Events this call wrote.
    pub projected: u64,
}

/// What a pass over the journal saw. With `after = 0` every entry the log holds is read; a
/// larger `after` lets a log skip, unread, what it knows lies at or before it (whole closed
/// segments on one machine), so `entries` and `earliest_ms` count only what was read.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct JournalScan {
    /// Entries read, any at or before `after` that were read included.
    pub entries: u64,
    /// The smallest `seq` the log still holds, when it holds any entry (more than 1 once old
    /// entries are pruned).
    pub first_seq: Option<u64>,
    /// The largest `seq` it holds (0 when empty).
    pub last_seq: u64,
    /// The earliest time among the entries read, in milliseconds since the Unix epoch.
    pub earliest_ms: Option<i64>,
}

/// Where a readable scan starts and stops, in a space's own event numbers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReadableRange {
    /// Return events after this one.
    pub start: u64,
    /// Also find the reader's last event at or before this one (its acknowledged position).
    pub mark: u64,
    /// Return at most this many events.
    pub limit: usize,
    /// Read nothing past this event (the stream's head when the read began).
    pub head: u64,
}

/// What one reader can see of a stream (phase 5 section 9.3): every position is one of an event
/// it can read, so none moves with an event it cannot.
#[derive(Default)]
pub struct ReadableScan {
    /// Up to `limit` events it can read after `start`, in order.
    pub events: Vec<Box<dyn EventView>>,
    /// The `seq` of the last of them, or, when there are none, of its last event at or before
    /// `start` (0 when there is none).
    pub cursor: u64,
    /// The `seq` of its last event at or before `head` (0 when there is none).
    pub head: u64,
    /// The `seq` of its last event at or before `mark` (0 when there is none).
    pub marked: u64,
}

impl ReadableScan {
    /// Whether it can read an event after the cursor.
    #[must_use]
    pub fn more(&self) -> bool {
        self.head > self.cursor
    }
}

impl fmt::Debug for ReadableScan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadableScan")
            .field(
                "events",
                &self
                    .events
                    .iter()
                    .map(|event| event.seq())
                    .collect::<Vec<_>>(),
            )
            .field("cursor", &self.cursor)
            .field("head", &self.head)
            .field("marked", &self.marked)
            .finish()
    }
}

/// How much of a stream one reader can read, up to an event.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReadableCount {
    /// How many events it can read at or before `head`.
    pub count: u64,
    /// The `seq` of the last of them (0 when there is none).
    pub head: u64,
}

/// Whether `reader` may read an event with `access`: one without an access set always (event
/// version 0); otherwise when the reader holds one of its tokens. The derivation filter holds no
/// token, so it reads only events without an access set: events are read by callers, never by a
/// store's derivation.
#[must_use]
pub fn event_readable(reader: &ReaderFilter, access: Option<&[String]>) -> bool {
    match access {
        None => true,
        Some(access) => {
            let tokens = reader.token_list().unwrap_or_default();
            access.iter().any(|token| tokens.contains(token))
        }
    }
}

/// The journal and each space's event stream (sections 3.1 and 5.3). Opened with the host's
/// [`Projection`]. Every call blocks; call it from a blocking thread (D51).
///
/// A `space` is a space id (`^[a-z][a-z0-9-]{0,62}$`); a log refuses any other with
/// [`super::StateError::Invalid`]. Lists of spaces are the workspace's declared spaces.
pub trait EventLog: Send + Sync {
    /// Append `entry` with the next journal `seq`, and return it once the entry is as durable as
    /// the deployment's journal setting asks. Concurrent appends may commit together; each
    /// returns only after its own entry is written. When `entry.space` is set, the entry's event
    /// is written in the same commit (a shared deployment) or the space is marked pending in it,
    /// before the entry (one machine), so no crash leaves the entry without either.
    ///
    /// # Errors
    /// [`super::StateError`]; nothing was appended, or the `seq` it took is never reused.
    fn append(&self, entry: JournalAppend) -> StateResult<u64>;

    /// Visit every entry the log holds with `seq > after`, in order, without holding the
    /// journal; entries appended during the pass may or may not be visited. A last entry still
    /// being written is skipped.
    ///
    /// # Errors
    /// [`super::StateError`], or the first error `visit` returns, which stops the pass.
    fn read_journal(
        &self,
        after: u64,
        visit: &mut dyn FnMut(Box<dyn JournalEntryView>) -> StateResult<()>,
    ) -> StateResult<JournalScan>;

    /// Write every journal entry of `space` not yet in its stream, in order, under the space's
    /// own lock (never the journal's), and clear what was pending for it.
    ///
    /// # Errors
    /// [`super::StateError`]; what was written stays, and what was pending stays pending.
    fn catch_up(&self, space: &str) -> StateResult<CaughtUp>;

    /// [`Self::catch_up`] for `space` only if something is pending for it: what a read of its
    /// events does first.
    ///
    /// # Errors
    /// As [`Self::catch_up`].
    fn catch_up_if_pending(&self, space: &str) -> StateResult<()>;

    /// [`Self::catch_up`] for each of `spaces` that has something pending.
    ///
    /// # Errors
    /// As [`Self::catch_up`], at the first space that fails.
    fn catch_up_pending(&self, spaces: &[String]) -> StateResult<()>;

    /// [`Self::catch_up`] for every one of `spaces`, pending or not: the repair a host runs when
    /// it opens. A log may catch them up in any order (the embedded one sorts them, as it takes
    /// their locks); the answers are in `spaces`' order. What a whole-workspace mark of an older
    /// host asked for is then done.
    ///
    /// # Errors
    /// As [`Self::catch_up`], at the first space that fails.
    fn repair(&self, spaces: &[String]) -> StateResult<Vec<CaughtUp>>;

    /// Rewrite the streams of `spaces` from the journal (`event-rebuild`, D209), each replacing
    /// the old one whole, under those spaces' locks only. When old journal entries were pruned,
    /// each stream keeps its events from before the oldest entry held, unchanged, and refuses
    /// the rebuild if that part is damaged. `declared` is every space of the workspace, for a
    /// whole-workspace mark that only a rebuild of every space settles. Returns each space's
    /// event count, in `spaces`' order.
    ///
    /// # Errors
    /// [`super::StateError`]; a space not yet replaced keeps its old stream.
    fn rebuild(&self, spaces: &[String], declared: &[String]) -> StateResult<Vec<u64>>;

    /// The last event of `space`'s stream, unfiltered (the operator's head, and every position's
    /// upper bound).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn tail(&self, space: &str) -> StateResult<EventTail>;

    /// Up to `limit` events of `space` after event `after`, none past `head`, in order,
    /// unfiltered: the caller filters, for callers whose positions may count events they cannot
    /// read (phase 2 section 6).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn read_events(
        &self,
        space: &str,
        after: u64,
        limit: usize,
        head: u64,
    ) -> StateResult<Vec<Box<dyn EventView>>>;

    /// What `reader` can read of `space` within `range` ([`event_readable`]): the answer depends
    /// only on the events it may read.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn scan_readable(
        &self,
        space: &str,
        range: ReadableRange,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableScan>;

    /// The `seq` of `reader`'s last event of `space` at or before `upto` (0 when none).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn last_readable_at(&self, space: &str, upto: u64, reader: &ReaderFilter) -> StateResult<u64>;

    /// How many events of `space` `reader` can read at or before `head`, and the last of them.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn count_readable(
        &self,
        space: &str,
        head: u64,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableCount>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_without_access_is_read_by_all_and_one_with_access_by_its_tokens_only() {
        let alice = ReaderFilter::tokens(["principal:human:alice"]).unwrap();
        let nobody = ReaderFilter::tokens(Vec::<String>::new()).unwrap();
        let derivation = ReaderFilter::derivation();
        let shared = [
            "principal:human:alice".to_owned(),
            "principal:human:bob".to_owned(),
        ];
        let bobs = ["principal:human:bob".to_owned()];
        for reader in [&alice, &nobody, &derivation] {
            assert!(
                event_readable(reader, None),
                "a version 0 event is read by every reader"
            );
            assert!(!event_readable(reader, Some(&bobs)), "bob's event is bob's");
            assert!(
                !event_readable(reader, Some(&[])),
                "an empty access set is read by no one"
            );
        }
        assert!(event_readable(&alice, Some(&shared)));
        assert!(!event_readable(&nobody, Some(&shared)));
        assert!(
            !event_readable(&derivation, Some(&shared)),
            "the derivation filter holds no token"
        );
    }
}

#[cfg(test)]
mod line_error_tests {
    use super::*;

    /// Each class of line keeps its class as a state and a store error, whatever its message
    /// says (#4872): the host reads the variant, never the words.
    #[test]
    fn a_line_error_keeps_its_class() {
        let message = || "/srv/upgrade umbel/umbel workspace migrate".to_owned();
        let cases = [
            (LineError::Damaged(message()), "corrupt"),
            (LineError::UpgradeRequired(message()), "upgrade"),
            (LineError::MigrationRequired(message()), "migrate"),
        ];
        for (error, class) in cases {
            let state = match error.clone().into_state("events", message()) {
                StateError::Corrupt { .. } => "corrupt",
                StateError::UpgradeRequired { .. } => "upgrade",
                StateError::MigrationRequired { .. } => "migrate",
                other => panic!("{other}"),
            };
            let store = match error.into_store(message()) {
                StoreError::Corrupt(_) => "corrupt",
                StoreError::UpgradeRequired(_) => "upgrade",
                StoreError::MigrationRequired(_) => "migrate",
                other => panic!("{other}"),
            };
            assert_eq!((state, store), (class, class));
        }
    }
}

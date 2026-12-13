//! Embedded [`EventLog`] over the host's journal and event streams (phase 0 specification,
//! section 6; phase 6, sections 3.1 and 5.2; D29, D209, D230), in the files and formats the host
//! has always kept under `state/`:
//!
//! - `state/journal.jsonl`, the active journal segment, and `state/journal/seg-<first>-<last>.jsonl`,
//!   the closed ones (JSON Lines, one AFD journal entry per line);
//! - `state/lock`, the workspace lock, held only to append, rotate and prune the journal;
//! - `state/spaces/<space>/pending/<seq:020>`, an empty file per journal entry awaiting its
//!   space's projection, written before the entry; and the older whole-workspace
//!   `state/projection.pending`;
//! - `state/spaces/<space>/events.jsonl`, the stream, with its sparse index `events.idx` (D209)
//!   and its own lock `projection.lock`.
//!
//! [`FileEventLog::append`](EventLog::append) commits concurrent appends together (`journal.sync =
//! "group"`); catching a space up streams the journal after the stream's tail under that space's
//! lock only. The host's [`Projection`] reads every line and builds every event: this module
//! keeps the files and their order, never what an entry or an event says.

mod check;
mod index;
mod journal;
mod project;
mod stream;
mod vis;

use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use umbel_store::ReaderFilter;
use umbel_store::state::{
    CaughtUp, EventLog, EventTail, EventView, JournalAppend, JournalEntryView, JournalScan,
    LineError, Projection, ReadableCount, ReadableRange, ReadableScan, StateError, StateResult,
    event_readable,
};

pub use check::StreamsCheck;
pub use journal::{JournalStats, SegmentInfo, parse_pending_name, parse_segment_name};

use super::{check_blocking, valid_space};
use journal::SegmentedJournal;

/// The store name in this module's errors.
const STORE: &str = "events";
/// The store name in the journal's errors.
const JOURNAL: &str = "journal";

/// When an append is durable (`[journal] sync`, D230).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum JournalSync {
    /// Concurrent appends share one write and one `sync_data` (the default).
    #[default]
    Group,
    /// One `sync_data` per append, without sharing.
    Always,
    /// No `sync_data`: the operating system's buffered writes only.
    None,
}

/// The journal's settings, from the workspace's `[journal]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalOptions {
    /// How long an append, a rotation or a space's projection waits for its lock.
    pub lock_timeout_ms: u64,
    /// The active segment's size, in bytes, at which it is closed.
    pub segment_bytes: u64,
    /// How many closed segments are kept (0: all).
    pub max_segments: u64,
    /// How many days a closed segment is kept (0: forever).
    pub max_age_days: u64,
    /// When an append is durable.
    pub sync: JournalSync,
}

/// The time in milliseconds since the Unix epoch, for retention by age (the host's clock).
pub type NowMs = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Why a file of the log failed, worded as the host has always reported it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LogError {
    /// A lock was not taken within the timeout.
    Lock,
    /// A stream or the journal holds something it should not.
    Damaged(String),
    /// A file cannot be read or written.
    Io(String),
    /// A stream line or journal entry of a version this umbel no longer reads (the migrator's).
    MigrationRequired(String),
    /// A stream line or journal entry a newer umbel wrote (an upgrade's).
    UpgradeRequired(String),
}

impl LogError {
    pub(crate) fn io(path: &Path, error: impl std::fmt::Display) -> Self {
        Self::Io(format!(
            "{} cannot be read or written: {error}",
            path.display()
        ))
    }

    pub(crate) fn damaged(path: &Path, problem: impl std::fmt::Display) -> Self {
        Self::Damaged(format!("{} is damaged: {problem}", path.display()))
    }

    /// `error` as the log's, reported as `message`, keeping whether it is damage or the
    /// operator's to migrate or upgrade.
    pub(crate) fn of_line(error: &LineError, message: String) -> Self {
        match error {
            LineError::Damaged(_) => Self::Damaged(message),
            LineError::UpgradeRequired(_) => Self::UpgradeRequired(message),
            LineError::MigrationRequired(_) => Self::MigrationRequired(message),
        }
    }
}

impl std::fmt::Display for LogError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Lock => f.write_str("a lock was not taken in time"),
            Self::Damaged(message)
            | Self::Io(message)
            | Self::MigrationRequired(message)
            | Self::UpgradeRequired(message) => f.write_str(message),
        }
    }
}

impl From<LogError> for StateError {
    fn from(error: LogError) -> Self {
        match error {
            LogError::Lock => Self::Timeout { store: STORE },
            LogError::Damaged(message) => Self::Corrupt {
                store: STORE,
                message,
            },
            LogError::Io(message) => Self::Failed {
                store: STORE,
                message,
            },
            LogError::MigrationRequired(message) => Self::MigrationRequired {
                store: STORE,
                message,
            },
            LogError::UpgradeRequired(message) => Self::UpgradeRequired {
                store: STORE,
                message,
            },
        }
    }
}

/// The files of one workspace's log, under its `state/` directory.
#[derive(Debug, Clone)]
pub struct EventPaths {
    state: PathBuf,
}

impl EventPaths {
    /// The log under `state_dir` (`<workspace>/state`).
    #[must_use]
    pub fn new(state_dir: &Path) -> Self {
        Self {
            state: state_dir.to_path_buf(),
        }
    }

    /// `state/`.
    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.state
    }

    /// `state/lock`, the workspace lock.
    #[must_use]
    pub fn lock_file(&self) -> PathBuf {
        self.state.join("lock")
    }

    /// `state/journal.jsonl`, the active segment.
    #[must_use]
    pub fn journal_file(&self) -> PathBuf {
        self.state.join("journal.jsonl")
    }

    /// `state/journal/`, the closed segments.
    #[must_use]
    pub fn segments_dir(&self) -> PathBuf {
        self.state.join("journal")
    }

    /// `state/projection.pending`, an older host's whole-workspace mark.
    #[must_use]
    pub fn legacy_marker(&self) -> PathBuf {
        self.state.join("projection.pending")
    }

    /// `state/spaces/`.
    #[must_use]
    pub fn spaces_dir(&self) -> PathBuf {
        self.state.join("spaces")
    }

    /// `state/spaces/<space>/events.jsonl`, for a space id already checked.
    pub(crate) fn events_file(&self, space: &str) -> PathBuf {
        self.spaces_dir().join(space).join("events.jsonl")
    }

    /// `state/spaces/<space>/pending/`.
    pub(crate) fn pending_dir(&self, space: &str) -> PathBuf {
        self.spaces_dir().join(space).join("pending")
    }

    /// `state/spaces/<space>/projection.lock`.
    pub(crate) fn projection_lock(&self, space: &str) -> PathBuf {
        self.spaces_dir().join(space).join("projection.lock")
    }
}

/// An exclusive lock on one space's projection (`state/spaces/<space>/projection.lock`),
/// released on drop.
#[derive(Debug)]
pub struct SpaceLock {
    _file: File,
}

/// An exclusive lock on `path`, waited for with backoff up to `timeout_ms`; `io` words a file
/// that cannot be opened or locked.
fn lock_file(
    path: &Path,
    timeout_ms: u64,
    backoff: bool,
    io: impl Fn(&Path, std::io::Error) -> LogError,
) -> Result<File, LogError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| io(parent, error))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|error| io(path, error))?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut wait_ms = if backoff { 1u64 } else { 10 };
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(LogError::Lock);
                }
                let sleep =
                    Duration::from_millis(wait_ms).min(deadline.saturating_duration_since(now));
                std::thread::sleep(sleep);
                if backoff {
                    wait_ms = (wait_ms * 2).min(10);
                }
            }
            Err(TryLockError::Error(error)) => return Err(io(path, error)),
        }
    }
}

/// A fresh suffix for a temporary file's name.
pub(crate) fn temporary_suffix() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        bytes = (nanos as u64).to_le_bytes();
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The journal and the event streams of one workspace, as files under its `state/`.
pub struct FileEventLog {
    journal: SegmentedJournal,
    lines_read: AtomicU64,
}

impl std::fmt::Debug for FileEventLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileEventLog")
            .field("state", &self.paths().state_dir())
            .finish_non_exhaustive()
    }
}

impl FileEventLog {
    /// The log under `state_dir`, read and projected by `projection`, pruning closed segments by
    /// age with `clock` (the system clock when `None`). Nothing is read or created until a call.
    #[must_use]
    pub fn new(
        state_dir: &Path,
        options: JournalOptions,
        projection: Arc<dyn Projection>,
        clock: Option<NowMs>,
    ) -> Self {
        Self {
            journal: SegmentedJournal::new(EventPaths::new(state_dir), options, projection, clock),
            lines_read: AtomicU64::new(0),
        }
    }

    /// How many event lines `scan_readable`, `last_readable_at`, and `count_readable` have read
    /// from `events.jsonl` since creation or the last [`reset_lines_read`](Self::reset_lines_read),
    /// for work-done tests of `events.vis.sqlite3` (#3298).
    #[must_use]
    pub fn lines_read(&self) -> u64 {
        self.lines_read.load(Ordering::Relaxed)
    }

    /// Zero the [`lines_read`](Self::lines_read) counter.
    pub fn reset_lines_read(&self) {
        self.lines_read.store(0, Ordering::Relaxed);
    }

    /// Its files.
    #[must_use]
    pub fn paths(&self) -> &EventPaths {
        self.journal.paths()
    }

    pub(crate) fn options(&self) -> &JournalOptions {
        self.journal.options()
    }

    pub(crate) fn projection(&self) -> &dyn Projection {
        self.journal.projection()
    }

    /// `state/spaces/<space>/events.jsonl`.
    ///
    /// # Errors
    /// [`StateError::Invalid`] for a space id that is not one.
    pub fn events_file(&self, space: &str) -> StateResult<PathBuf> {
        valid_space(space)?;
        Ok(self.paths().events_file(space))
    }

    /// How many `sync_data` calls its appends made, for tests of the group commit.
    #[must_use]
    pub fn sync_count(&self) -> u64 {
        self.journal.sync_count()
    }

    /// Take `space`'s projection lock, waiting at most the journal's lock timeout: what a
    /// workspace backup holds while it copies the space's stream and pending marks.
    ///
    /// # Errors
    /// [`StateError::Timeout`] when it is not taken in time, [`StateError::Failed`] when the
    /// lock file cannot be opened, [`StateError::Invalid`] for a space id that is not one.
    pub fn lock_space(&self, space: &str) -> StateResult<SpaceLock> {
        check_blocking(STORE)?;
        valid_space(space)?;
        self.space_lock(space).map_err(StateError::from)
    }

    pub(crate) fn space_lock(&self, space: &str) -> Result<SpaceLock, LogError> {
        lock_file(
            &self.paths().projection_lock(space),
            self.options().lock_timeout_ms,
            true,
            LogError::io,
        )
        .map(|file| SpaceLock { _file: file })
    }

    /// The closed journal segments, oldest first.
    ///
    /// # Errors
    /// The error listing `state/journal/`.
    pub fn closed_segments(&self) -> std::io::Result<Vec<SegmentInfo>> {
        umbel_store::blocking::check().map_err(|error| std::io::Error::other(error.to_string()))?;
        journal::closed_segments(self.paths())
    }

    /// Stream every journal entry with `seq > after`, across the closed segments and the active
    /// one, in O(1) memory, with the caller's own wording for a file that cannot be read
    /// (`map_io`) and a line that is not an entry (`map_parse`, given `Journal line <n> …`). A
    /// torn last line of the active segment is skipped and counted in the stats.
    ///
    /// # Errors
    /// The first error of `on_entry`, `map_io` or `map_parse`; `map_io` of the active segment
    /// when it is called from an async task (the blocking guard, section 3.1).
    pub fn stream_journal<E>(
        &self,
        after: u64,
        on_entry: impl FnMut(Box<dyn JournalEntryView>) -> Result<(), E>,
        map_io: impl Fn(&Path, std::io::Error) -> E,
        map_parse: impl Fn(&Path, String) -> E,
    ) -> Result<JournalStats, E> {
        if let Err(error) = umbel_store::blocking::check() {
            return Err(map_io(
                &self.paths().journal_file(),
                std::io::Error::other(error.to_string()),
            ));
        }
        journal::stream_entries_after(
            self.paths(),
            self.projection(),
            after,
            on_entry,
            map_io,
            map_parse,
        )
    }

    /// Check every stream of `spaces` against itself, its index and (when `journal_readable`)
    /// the journal: `workspace doctor`'s `events.consistent`. A space that is not a space id, or
    /// a call from an async task, is the check's failure and nothing is read.
    #[must_use]
    pub fn check_streams(&self, spaces: &[String], journal_readable: bool) -> StreamsCheck {
        check::check_streams(self, spaces, journal_readable)
    }

    /// Catch up pending space projections while the caller already holds the exclusive
    /// `store-move --state` workspace and move locks (`state/state-move.json` present).
    ///
    /// # Errors
    /// [`StateError`] on invalid space name or projection I/O / corruption error.
    pub fn catch_up_pending_for_state_move(&self, spaces: &[String]) -> StateResult<()> {
        check_blocking(STORE)?;
        for space in spaces {
            valid_space(space)?;
        }
        Ok(self.catch_up_all_pending_inner(spaces, true)?)
    }

    fn checked(space: &str) -> StateResult<()> {
        check_blocking(STORE)?;
        valid_space(space)
    }
}

impl EventLog for FileEventLog {
    fn append(&self, entry: JournalAppend) -> StateResult<u64> {
        check_blocking(JOURNAL)?;
        if let Some(space) = &entry.space {
            valid_space(space)?;
        }
        self.journal.append_blocking(entry)
    }

    fn read_journal(
        &self,
        after: u64,
        visit: &mut dyn FnMut(Box<dyn JournalEntryView>) -> StateResult<()>,
    ) -> StateResult<JournalScan> {
        check_blocking(JOURNAL)?;
        let failed = |message: String| StateError::Failed {
            store: JOURNAL,
            message,
        };
        let stats = self.stream_journal(
            after,
            visit,
            |path, error| failed(format!("{}: {error}", path.display())),
            |path, message| StateError::Corrupt {
                store: JOURNAL,
                message: format!("{}: {message}", path.display()),
            },
        )?;
        Ok(JournalScan {
            entries: stats.entries,
            first_seq: stats.first_seq,
            last_seq: stats.last_seq,
            earliest_ms: stats.earliest_timestamp_ms,
        })
    }

    fn catch_up(&self, space: &str) -> StateResult<CaughtUp> {
        Self::checked(space)?;
        Ok(self.catch_up_space(space)?)
    }

    fn catch_up_if_pending(&self, space: &str) -> StateResult<()> {
        Self::checked(space)?;
        Ok(self.catch_up_if_pending_space(space)?)
    }

    fn catch_up_pending(&self, spaces: &[String]) -> StateResult<()> {
        check_blocking(STORE)?;
        for space in spaces {
            valid_space(space)?;
        }
        Ok(self.catch_up_all_pending(spaces)?)
    }

    fn repair(&self, spaces: &[String]) -> StateResult<Vec<CaughtUp>> {
        check_blocking(STORE)?;
        for space in spaces {
            valid_space(space)?;
        }
        Ok(self.repair_spaces(spaces)?)
    }

    fn rebuild(&self, spaces: &[String], declared: &[String]) -> StateResult<Vec<u64>> {
        check_blocking(STORE)?;
        for space in spaces.iter().chain(declared) {
            valid_space(space)?;
        }
        Ok(self.rebuild_spaces(spaces, declared)?)
    }

    fn tail(&self, space: &str) -> StateResult<EventTail> {
        Self::checked(space)?;
        Ok(stream::tail(&self.paths().events_file(space))?)
    }

    fn read_events(
        &self,
        space: &str,
        after: u64,
        limit: usize,
        head: u64,
    ) -> StateResult<Vec<Box<dyn EventView>>> {
        Self::checked(space)?;
        Ok(stream::read_after(
            self.projection(),
            &self.paths().events_file(space),
            after,
            limit,
            head,
        )?)
    }

    fn scan_readable(
        &self,
        space: &str,
        range: ReadableRange,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableScan> {
        Self::checked(space)?;
        let path = self.paths().events_file(space);
        if let Some(scan) = vis::try_scan_readable(
            self.projection(),
            &path,
            range,
            reader,
            Some(&self.lines_read),
        )? {
            return Ok(scan);
        }
        Ok(stream::scan_readable_counted(
            self.projection(),
            &path,
            range,
            &|event: &dyn EventView| event_readable(reader, event.access()),
            Some(&self.lines_read),
        )?)
    }

    fn last_readable_at(&self, space: &str, upto: u64, reader: &ReaderFilter) -> StateResult<u64> {
        Self::checked(space)?;
        let path = self.paths().events_file(space);
        if let Some(seq) = vis::try_last_readable_at(&path, upto, reader)? {
            return Ok(seq);
        }
        Ok(stream::last_readable_at_counted(
            self.projection(),
            &path,
            upto,
            &|event: &dyn EventView| event_readable(reader, event.access()),
            Some(&self.lines_read),
        )?)
    }

    fn count_readable(
        &self,
        space: &str,
        head: u64,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableCount> {
        Self::checked(space)?;
        let path = self.paths().events_file(space);
        if let Some(count) = vis::try_count_readable(&path, head, reader)? {
            return Ok(count);
        }
        Ok(stream::count_readable_counted(
            self.projection(),
            &path,
            head,
            &|event: &dyn EventView| event_readable(reader, event.access()),
            Some(&self.lines_read),
        )?)
    }
}

/// Take the workspace lock (`state/lock`), retrying every 10 ms up to `timeout_ms`, as AFD's
/// shared journal sink does, so the two exclude each other.
pub(crate) fn workspace_lock(paths: &EventPaths, timeout_ms: u64) -> Result<File, LogError> {
    // Worded as the host's lock over AFD's always was: the workspace's unwritable state, naming
    // the lock file twice (the host's sentence around AFD's).
    let lock = paths.lock_file();
    lock_file(&lock, timeout_ms, false, |_, error| {
        LogError::Io(format!(
            "{lock} cannot be created or written: Journal lock file {lock}: {error}",
            lock = lock.display()
        ))
    })
}

#[cfg(test)]
pub(crate) mod test_projection;

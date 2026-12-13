//! The workspace journal (D29, D230). Its files (`state/journal.jsonl`, the closed segments in
//! `state/journal/`, `state/lock` and each space's pending marks) are kept by
//! `umbel-store-embedded`'s [`FileEventLog`], the embedded [`EventLog`] (phase 6 specification,
//! section 3.1): this module opens it with the workspace's `[journal]` settings and the host's
//! [`HostProjection`], and is AFD's [`JournalSink`] over it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use afd::{
    Clock, JournalEntry, JournalError, JournalFileLock, JournalLockError, JournalRange,
    JournalRecord, JournalSink, serialize_journal_entry,
};
use async_trait::async_trait;
use umbel_store::state::{EventLog, JournalAppend, StateError};
use umbel_store_embedded::state::{FileEventLog, JournalOptions, JournalSync as LogSync};

use crate::events::{HostProjection, candidate_space, entry_of};
use crate::workspace::{JournalConfig, JournalSync, Layout, SpaceId, WorkspaceError, shared_sink};

#[cfg(feature = "store-embedded")]
pub(crate) use umbel_store_embedded::state::events::parse_segment_name;

/// The log's settings from `[journal]`.
fn options(config: &JournalConfig) -> JournalOptions {
    JournalOptions {
        lock_timeout_ms: config.lock_timeout_ms,
        segment_bytes: config.segment_bytes,
        max_segments: config.max_segments,
        max_age_days: config.max_age_days,
        sync: match config.sync {
            JournalSync::Group => LogSync::Group,
            JournalSync::Always => LogSync::Always,
            JournalSync::None => LogSync::None,
        },
    }
}

/// The workspace's log, appending and projecting with `config`, pruning by age with `clock`
/// (the system clock when `None`).
pub(crate) fn file_log(
    layout: &Layout,
    config: &JournalConfig,
    clock: Option<Arc<dyn Clock>>,
) -> FileEventLog {
    let now = clock
        .map(|clock| Arc::new(move || clock.now()) as umbel_store_embedded::state::events::NowMs);
    FileEventLog::new(
        &layout.state_dir(),
        options(config),
        Arc::new(HostProjection),
        now,
    )
}

/// The workspace's log for reading only (the doctor, `store-check`, a workspace backup): what it
/// reads does not depend on `[journal]`, which may not load.
pub(crate) fn reader(layout: &Layout) -> FileEventLog {
    FileEventLog::new(
        &layout.state_dir(),
        JournalOptions {
            lock_timeout_ms: 0,
            segment_bytes: u64::MAX,
            max_segments: 0,
            max_age_days: 0,
            sync: LogSync::None,
        },
        Arc::new(HostProjection),
        None,
    )
}

/// The message of a journal failure, as the host has always logged it.
pub(crate) fn failure(error: &StateError, lock_timeout_ms: u64) -> String {
    match error {
        StateError::Timeout { .. } => WorkspaceError::lock_timeout(lock_timeout_ms).to_string(),
        StateError::Failed { message, .. }
        | StateError::Corrupt { message, .. }
        | StateError::MigrationRequired { message, .. }
        | StateError::UpgradeRequired { message, .. }
        | StateError::Unavailable { message, .. } => message.clone(),
        other => other.to_string(),
    }
}

/// Append `record` to `log`, marking `space`'s stream pending when it names one, and return the
/// entry as numbered. Call it from a blocking thread.
pub(crate) fn append(
    log: &dyn EventLog,
    record: JournalRecord,
    space: Option<&SpaceId>,
    lock_timeout_ms: u64,
) -> Result<JournalEntry, String> {
    // The log numbers the entry while it holds the journal; the entry built for the line is
    // handed back here, so nothing is cloned.
    let built = Arc::new(std::sync::Mutex::new(None::<JournalEntry>));
    let slot = Arc::clone(&built);
    let entry = JournalAppend::new(
        move |seq| {
            let entry = record.into_entry(seq);
            let line = serialize_journal_entry(&entry);
            *slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(entry);
            line
        },
        space.map(ToString::to_string),
    );
    log.append(entry)
        .map_err(|error| failure(&error, lock_timeout_ms))?;
    built
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
        .ok_or_else(|| "the journal appended an entry it did not write".to_owned())
}

/// The entries of `log` within `range`, across closed and active segments: those between `from`
/// and `to`, then at most the `last` of them, in `seq` order, as [`JournalRange::select`] reads
/// them (#4123). With `last`, only that many entries are kept while the segments stream past.
/// Call it from a blocking thread.
pub(crate) fn read_range(
    log: &dyn EventLog,
    range: JournalRange,
    lock_timeout_ms: u64,
) -> Result<Vec<JournalEntry>, String> {
    let after = range.from.map_or(0, |from| from.saturating_sub(1));
    let keep = range
        .last
        .map(|last| usize::try_from(last).unwrap_or(usize::MAX));
    let mut entries = std::collections::VecDeque::new();
    log.read_journal(after, &mut |view| {
        if !range.contains(view.seq()) || keep == Some(0) {
            return Ok(());
        }
        entries.push_back(entry_of(view).map_err(StateError::Invalid)?);
        if keep.is_some_and(|keep| entries.len() > keep) {
            entries.pop_front();
        }
        Ok(())
    })
    .map_err(|error| failure(&error, lock_timeout_ms))?;
    Ok(entries.into())
}

/// A segmented [`JournalSink`] bound to a workspace's `state/` layout and `[journal]`
/// configuration (D230). Appends share `state/lock`, continue monotonic sequences across closed
/// segments, rotate/prune per `[journal]`, and reads stream across closed segments plus the active
/// `state/journal.jsonl`. An entry that becomes an event of a declared space marks that space
/// pending, as the host's projecting sink does, so the log's `space` is always the projection's.
#[derive(Clone)]
pub struct WorkspaceJournalSink {
    path: PathBuf,
    layout: Layout,
    lock_timeout_ms: u64,
    spaces: Arc<[SpaceId]>,
    log: Option<Arc<dyn EventLog>>,
    shared_mode: bool,
}

impl WorkspaceJournalSink {
    pub(crate) fn new(layout: Layout, config: JournalConfig, spaces: Vec<SpaceId>) -> Self {
        Self {
            path: layout.journal_file(),
            log: Some(Arc::new(file_log(&layout, &config, None))),
            lock_timeout_ms: config.lock_timeout_ms,
            spaces: spaces.into(),
            layout,
            shared_mode: false,
        }
    }

    /// Construct a journal sink for a `shared` deployment, routing writes/reads to the selected
    /// shared [`EventLog`] when sealed, or refusing local file I/O when unsealed.
    pub(crate) fn new_shared(
        layout: Layout,
        config: JournalConfig,
        spaces: Vec<SpaceId>,
        shared_log: Option<Arc<dyn EventLog>>,
    ) -> Self {
        Self {
            path: layout.journal_file(),
            log: shared_log,
            lock_timeout_ms: config.lock_timeout_ms,
            spaces: spaces.into(),
            layout,
            shared_mode: true,
        }
    }

    /// Path of the active journal file (`state/journal.jsonl`).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Acquire the workspace journal lock (`state/lock`), waiting up to `journal.lock_timeout_ms`.
    ///
    /// # Errors
    /// Returns [`JournalLockError`] if the lock times out, cannot be opened, or the workspace is a
    /// shared deployment (which does not use a local file lock).
    pub fn lock(&self) -> Result<JournalFileLock, JournalLockError> {
        if self.shared_mode {
            return Err(JournalLockError::Io(
                "shared deployment keeps the journal in PostgreSQL @state, not local state/lock"
                    .to_owned(),
            ));
        }
        shared_sink(&self.layout, self.lock_timeout_ms).lock()
    }
}

#[async_trait]
impl JournalSink for WorkspaceJournalSink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError> {
        let Some(log) = self.log.as_ref().map(Arc::clone) else {
            return Err(JournalError::io(
                "shared deployment does not use a local file journal sink; open a sealed Host to append to PostgreSQL @state",
            ));
        };
        let timeout = self.lock_timeout_ms;
        let space = candidate_space(&record.result).filter(|space| self.spaces.contains(space));
        crate::store::store_blocking(move || append(log.as_ref(), record, space.as_ref(), timeout))
            .await
            .map_err(|error| {
                JournalError::other(format!("The journal append did not finish: {error}"))
            })?
            .map_err(JournalError::io)
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        let Some(log) = self.log.as_ref().map(Arc::clone) else {
            return Err(JournalError::io(
                "shared deployment does not use a local file journal sink; open a sealed Host to read from PostgreSQL @state",
            ));
        };
        let timeout = self.lock_timeout_ms;
        crate::store::store_blocking(move || read_range(log.as_ref(), range, timeout))
            .await
            .map_err(|error| {
                JournalError::other(format!("The journal read did not finish: {error}"))
            })?
            .map_err(JournalError::io)
    }
}

//! The projection of the journal into event streams (specification section 6, D230), through
//! the workspace's [`EventLog`] (phase 6 specification, section 3.1). On one machine the log is
//! `umbel-store-embedded`'s `FileEventLog`, which keeps the journal, the streams, their indexes,
//! locks and pending marks; this module says which commands become events, opens the log with
//! the host's projection and turns the log's answers into the host's events and errors.
//!
//! An append marks its space pending with the entry (under `state/lock`); the projecting sink
//! then catches that space up under its own lock. A failure there logs, leaves the mark, and
//! still returns the journal entry: the command's result never changes (D66). The next append,
//! `seal`, `event-list` or `space-list` repairs the stream.
//!
//! The log is called where the host always did this work, inline, holding the blocking guard
//! (phase 6 specification, follow-ups): every caller is a blocking thread or a CLI one already.

use super::error::EventsError;
use super::event::{Event, candidate_space};
use super::projection::event_of;
use crate::workspace::{SpaceId, Workspace};
use afd::{Clock, JournalEntry, JournalError, JournalRange, JournalRecord, JournalSink};
use async_trait::async_trait;
use std::sync::Arc;
use umbel_store::ReaderFilter;
use umbel_store::state::{
    CursorStore, EventLog, EventTail, EventView, ReadableCount, ReadableRange, StateError,
};
use umbel_store_embedded::state::FileCursors;

/// What a catch-up or a repair did for one space.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct RepairedSpace {
    /// The space.
    pub space: SpaceId,
    /// Events in the stream afterwards.
    pub events: u64,
    /// Events the run appended.
    pub projected: u64,
}

/// What [`Host::repair_events`](crate::Host::repair_events) did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct RepairReport {
    /// One entry per space, in configuration order.
    pub spaces: Vec<RepairedSpace>,
}

impl RepairReport {
    /// How many events the repair appended, in every space.
    pub fn projected(&self) -> u64 {
        self.spaces.iter().map(|space| space.projected).sum()
    }
}

/// What `event-rebuild` wrote for one space.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Rebuilt {
    pub space: SpaceId,
    pub events: u64,
}

/// What one reader can see of a stream (phase 5 section 9.3), as the host's events.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct ReadableScan {
    /// Up to `limit` events it can read after `start`, in order.
    pub(crate) events: Vec<Event>,
    /// The `seq` of the last of them, or, when there are none, of the last event it can read at
    /// or before `start` (0 when there is none).
    pub(crate) cursor: u64,
    /// The `seq` of the last event it can read at or before `head` (0 when there is none).
    pub(crate) head: u64,
    /// The `seq` of the last event it can read at or before `mark` (0 when there is none).
    pub(crate) marked: u64,
}

impl ReadableScan {
    /// Whether it can read an event after the cursor.
    pub(crate) fn more(&self) -> bool {
        self.head > self.cursor
    }
}

/// The host's events back from the log's views of them.
fn events_of(views: Vec<Box<dyn EventView>>) -> Result<Vec<Event>, EventsError> {
    views
        .into_iter()
        .map(|view| event_of(view).map_err(EventsError::Damaged))
        .collect()
}

/// The workspace's event log and cursor store, and the spaces they project.
pub(crate) struct Projector {
    workspace: Arc<Workspace>,
    log: Arc<dyn EventLog>,
    cursors: Arc<dyn CursorStore>,
}

impl Projector {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(workspace: Arc<Workspace>) -> Self {
        Self::with_clock(workspace, None)
    }

    pub(crate) fn with_clock(workspace: Arc<Workspace>, clock: Option<Arc<dyn Clock>>) -> Self {
        let log = Arc::new(crate::journal::file_log(
            workspace.layout(),
            &workspace.config().journal,
            clock,
        ));
        let cursors: Arc<dyn CursorStore> =
            Arc::new(FileCursors::new(&workspace.layout().space_states_dir()));
        Self {
            workspace,
            log,
            cursors,
        }
    }

    #[cfg(feature = "store-postgres")]
    pub(crate) fn with_stores(
        workspace: Arc<Workspace>,
        log: Arc<dyn EventLog>,
        cursors: Arc<dyn CursorStore>,
    ) -> Self {
        Self {
            workspace,
            log,
            cursors,
        }
    }

    /// The workspace's cursor store (`FileCursors` in `single` mode, `PgCursorStore` in `shared`
    /// mode).
    pub(crate) fn cursors(&self) -> &dyn CursorStore {
        self.cursors.as_ref()
    }

    fn lock_timeout_ms(&self) -> u64 {
        self.workspace.config().journal.lock_timeout_ms
    }

    /// The log's failure as the host's.
    fn error(&self, error: StateError) -> EventsError {
        EventsError::from_state(error, self.lock_timeout_ms())
    }

    /// Call the log off any active Tokio worker thread with the blocking guard set, so a
    /// PostgreSQL `EventLog` never blocks a Tokio worker and an embedded `FileEventLog` passes
    /// `umbel_store::blocking::check()`.
    fn call<T: Send>(
        &self,
        work: impl FnOnce(&dyn EventLog) -> Result<T, StateError> + Send,
    ) -> Result<T, EventsError> {
        let log = self.log.as_ref();
        crate::store::run_off_runtime(|| work(log)).map_err(|e| self.error(e))
    }

    /// The declared spaces, in configuration order.
    fn declared(&self) -> Vec<String> {
        self.workspace
            .spaces()
            .iter()
            .map(|space| space.id.to_string())
            .collect()
    }

    /// Catch up one space under its own projection lock (never `state/lock`).
    pub(crate) fn catch_up_space(&self, space: &SpaceId) -> Result<RepairedSpace, EventsError> {
        let caught = self.call(|log| log.catch_up(space.as_str()))?;
        Ok(RepairedSpace {
            space: space.clone(),
            events: caught.events,
            projected: caught.projected,
        })
    }

    /// Catch up `space` only if something is pending for it.
    pub(crate) fn catch_up_if_pending_space(&self, space: &SpaceId) -> Result<(), EventsError> {
        self.call(|log| log.catch_up_if_pending(space.as_str()))
    }

    /// Catch up every declared space, returning results in workspace configuration order:
    /// [`Host::repair_events`](crate::Host::repair_events).
    pub(crate) fn repair(&self) -> Result<RepairReport, EventsError> {
        let declared = self.declared();
        let caught = self.call(|log| log.repair(&declared))?;
        let spaces = self
            .workspace
            .spaces()
            .iter()
            .zip(caught)
            .map(|(space, caught)| RepairedSpace {
                space: space.id.clone(),
                events: caught.events,
                projected: caught.projected,
            })
            .collect();
        Ok(RepairReport { spaces })
    }

    /// Catch up any declared space that has something pending; what `seal` and `space-list` do.
    pub(crate) fn catch_up_if_pending(&self) -> Result<(), EventsError> {
        let declared = self.declared();
        self.call(|log| log.catch_up_pending(&declared))
    }

    /// The last event of `space`'s stream.
    pub(crate) fn tail(&self, space: &SpaceId) -> Result<EventTail, EventsError> {
        self.call(|log| log.tail(space.as_str()))
    }

    /// Rewrite the streams of `spaces` from the journal (D209, D230), under their projection
    /// locks only.
    pub(crate) fn rebuild(&self, spaces: &[SpaceId]) -> Result<Vec<Rebuilt>, EventsError> {
        let names: Vec<String> = spaces.iter().map(ToString::to_string).collect();
        let declared = self.declared();
        let counts = self.call(|log| log.rebuild(&names, &declared))?;
        Ok(spaces
            .iter()
            .zip(counts)
            .map(|(space, events)| Rebuilt {
                space: space.clone(),
                events,
            })
            .collect())
    }

    /// Up to `limit` events of `space` after event `after`, none past `head`, unfiltered.
    pub(crate) fn read_after(
        &self,
        space: &SpaceId,
        after: u64,
        limit: usize,
        head: u64,
    ) -> Result<Vec<Event>, EventsError> {
        let log = self.log.as_ref();
        let timeout = self.lock_timeout_ms();
        crate::store::run_off_runtime(|| {
            let views = log
                .read_events(space.as_str(), after, limit, head)
                .map_err(|e| EventsError::from_state(e, timeout))?;
            events_of(views)
        })
    }

    /// What `reader` can read of `space`: up to `limit` events after `start`, and its last
    /// events at or before `mark` and `head`.
    pub(crate) fn scan_readable(
        &self,
        space: &SpaceId,
        range: ReadableRange,
        reader: &ReaderFilter,
    ) -> Result<ReadableScan, EventsError> {
        let log = self.log.as_ref();
        let timeout = self.lock_timeout_ms();
        crate::store::run_off_runtime(|| {
            let scan = log
                .scan_readable(space.as_str(), range, reader)
                .map_err(|e| EventsError::from_state(e, timeout))?;
            Ok(ReadableScan {
                events: events_of(scan.events)?,
                cursor: scan.cursor,
                head: scan.head,
                marked: scan.marked,
            })
        })
    }

    /// The `seq` of `reader`'s last event of `space` at or before `upto` (0 when none).
    pub(crate) fn last_readable_at(
        &self,
        space: &SpaceId,
        upto: u64,
        reader: &ReaderFilter,
    ) -> Result<u64, EventsError> {
        self.call(|log| log.last_readable_at(space.as_str(), upto, reader))
    }

    /// How many events of `space` `reader` can read at or before `head`, and the last of them.
    pub(crate) fn count_readable(
        &self,
        space: &SpaceId,
        head: u64,
        reader: &ReaderFilter,
    ) -> Result<ReadableCount, EventsError> {
        self.call(|log| log.count_readable(space.as_str(), head, reader))
    }

    /// Journal-only sink that writes pending markers and appends to the segmented journal without
    /// running event projection. Placed inside `PolicySink` so `PolicySink`'s queue mutex is never
    /// held across per-space event projection.
    pub(crate) fn journal_only_sink(self: &Arc<Self>) -> Arc<dyn JournalSink> {
        Arc::new(JournalOnlySink {
            projector: Arc::clone(self),
        })
    }

    async fn append_journal_only(
        self: &Arc<Self>,
        record: JournalRecord,
    ) -> Result<JournalEntry, String> {
        let command = record.command.clone();
        let trace = record.trace_id.clone().unwrap_or_default();
        let space = candidate_space(&record.result)
            .filter(|space| self.workspace.has_space(space.as_str()));
        let log = Arc::clone(&self.log);
        let timeout = self.lock_timeout_ms();
        crate::store::store_blocking(move || {
            crate::journal::append(log.as_ref(), record, space.as_ref(), timeout)
        })
        .await
        .unwrap_or_else(|error| Err(format!("The journal append did not finish: {error}")))
        .map_err(|message| format!("{message} (command {command}, trace {trace})"))
    }

    async fn read_journal(
        self: &Arc<Self>,
        range: JournalRange,
    ) -> Result<Vec<JournalEntry>, String> {
        let log = Arc::clone(&self.log);
        let timeout = self.lock_timeout_ms();
        crate::store::store_blocking(move || {
            crate::journal::read_range(log.as_ref(), range, timeout)
        })
        .await
        .map_err(|error| format!("The journal read did not finish: {error}"))?
    }

    async fn project_space_best_effort(
        self: &Arc<Self>,
        space: SpaceId,
        command: &str,
        trace: &str,
    ) {
        let this = Arc::clone(self);
        let space_for_task = space.clone();
        let projected =
            crate::store::store_blocking(move || this.catch_up_space(&space_for_task)).await;
        match projected {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => {
                tracing::error!(
                    command = %command,
                    trace_id = %trace,
                    space = %space,
                    "{error}; pending marker stays, and the next append repairs the stream"
                );
            }
            Err(error) => {
                tracing::error!(
                    command = %command,
                    trace_id = %trace,
                    space = %space,
                    "projection task did not finish: {error}; pending marker stays"
                );
            }
        }
    }
}

struct JournalOnlySink {
    projector: Arc<Projector>,
}

#[async_trait]
impl JournalSink for JournalOnlySink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError> {
        self.projector
            .append_journal_only(record)
            .await
            .map_err(JournalError::io)
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        self.projector
            .read_journal(range)
            .await
            .map_err(JournalError::io)
    }
}

/// A [`JournalSink`] that delegates journal persistence to `inner` (either the segmented journal
/// directly or [`PolicySink`](crate::journal_policy::PolicySink)) and then projects each mutation
/// into its space's event stream under that space's own projection lock.
pub(crate) struct ProjectingSink {
    projector: Arc<Projector>,
    inner: Arc<dyn JournalSink>,
}

impl ProjectingSink {
    pub(crate) fn new(projector: Arc<Projector>, inner: Arc<dyn JournalSink>) -> Self {
        Self { projector, inner }
    }
}

#[async_trait]
impl JournalSink for ProjectingSink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError> {
        let command = record.command.clone();
        let trace = record.trace_id.clone().unwrap_or_default();
        let space = candidate_space(&record.result)
            .filter(|space| self.projector.workspace.has_space(space.as_str()));
        let entry = self.inner.append(record).await?;
        if let Some(space) = space {
            self.projector
                .project_space_best_effort(space, &command, &trace)
                .await;
        }
        Ok(entry)
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        self.inner.read(range).await
    }
}

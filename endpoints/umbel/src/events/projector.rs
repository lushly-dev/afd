//! The projection of the journal into event streams (specification section 6, D230).
//!
//! Journal appends and event projection use separate locks so that slow projection on one space
//! never blocks journal appends or projection on another space:
//!
//! 1. `SegmentedJournal::append_with_marker` takes `state/lock`, creates a per-space pending
//!    marker `state/spaces/<space>/pending/<seq:020>` for event candidates, writes the batch to
//!    `state/journal.jsonl`, syncs per `journal.sync`, rotates/prunes if needed, and releases
//!    `state/lock`.
//! 2. Projection takes ONLY `state/spaces/<space>/projection.lock`, streams entries with
//!    `seq > tail.journal_seq` from the journal in O(1) memory, appends events in strict
//!    `journal_seq` order, and removes pending markers with `seq <= max_seen_seq`.
//!
//! A failure in step 2 logs, leaves the pending marker (which also holds the journal retention
//! floor so the unprojected segment cannot be pruned), and still returns the journal entry: the
//! command's result never changes (D66). The next append, `seal`, `event-list`, or `space-list`
//! repairs the stream.

use super::error::EventsError;
use super::event::{Event, candidate_space};
use super::index::{IndexBuilder, remove_index};
use super::stream::{self, StreamWriter};
use crate::journal::{
    SegmentedJournal, clear_pending_through, earliest_retained_seq, has_space_pending,
    stream_entries_after,
};
use crate::workspace::{JournalSync, Layout, SpaceId, Workspace, WorkspaceError};
use afd::{Clock, JournalEntry, JournalRange, JournalRecord, JournalSink};
use async_trait::async_trait;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{BufRead, BufReader, BufWriter, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Streaming write buffer size for `event-rebuild` (64 KiB).
const REBUILD_BUF_BYTES: usize = 64 * 1024;
/// Maximum attempts for `event-rebuild` when a concurrent journal prune advances the cutoff.
const REBUILD_RETRIES: usize = 3;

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

/// Exclusive OS file lock over one space's event projection (`state/spaces/<space>/projection.lock`).
pub(crate) struct SpaceProjectionLock {
    _file: File,
}

/// Acquire the per-space projection lock with bounded exponential backoff up to `timeout_ms`.
pub(crate) fn lock_space(
    layout: &Layout,
    space: &SpaceId,
    timeout_ms: u64,
) -> Result<SpaceProjectionLock, EventsError> {
    let path = layout.space_projection_lock(space);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| EventsError::io(parent, error))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| EventsError::io(&path, error))?;

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut backoff_ms = 1u64;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(SpaceProjectionLock { _file: file }),
            Err(TryLockError::WouldBlock) => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(EventsError::Lock(WorkspaceError::lock_timeout(timeout_ms)));
                }
                let remaining = deadline.saturating_duration_since(now);
                let sleep = Duration::from_millis(backoff_ms).min(remaining);
                std::thread::sleep(sleep);
                backoff_ms = (backoff_ms * 2).min(10);
            }
            Err(TryLockError::Error(error)) => return Err(EventsError::io(&path, error)),
        }
    }
}

/// The segmented journal and the per-space event projectors of one workspace.
pub(crate) struct Projector {
    workspace: Arc<Workspace>,
    journal: Arc<SegmentedJournal>,
}

impl Projector {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(workspace: Arc<Workspace>) -> Self {
        Self::with_clock(workspace, None)
    }

    pub(crate) fn with_clock(workspace: Arc<Workspace>, clock: Option<Arc<dyn Clock>>) -> Self {
        let journal = Arc::new(SegmentedJournal::new(
            workspace.layout().clone(),
            workspace.config().journal.clone(),
            clock,
        ));
        Self { workspace, journal }
    }

    fn layout(&self) -> &Layout {
        self.workspace.layout()
    }

    fn lock_timeout_ms(&self) -> u64 {
        self.workspace.config().journal.lock_timeout_ms
    }

    fn legacy_marker_present(&self) -> bool {
        self.layout().pending_marker().exists()
    }

    fn remove_legacy_marker(&self) -> Result<(), EventsError> {
        let path = self.layout().pending_marker();
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(EventsError::io(&path, error)),
        }
    }

    /// Catch up one space under its own per-space projection lock (never taking `state/lock`).
    /// Streams journal entries after the stream's tail in O(1) memory, skipping closed segments
    /// whose `last_seq <= tail.journal_seq`.
    pub(crate) fn catch_up_space(&self, space: &SpaceId) -> Result<RepairedSpace, EventsError> {
        let _space_lock = lock_space(self.layout(), space, self.lock_timeout_ms())?;
        let mut writer = StreamWriter::open(&self.layout().events_file(space))?;
        let after = writer.tail().journal_seq;
        let mut projected = 0u64;
        let stats = stream_entries_after(
            self.layout(),
            after,
            |entry| {
                if candidate_space(&entry.result).as_ref() != Some(space) {
                    return Ok(());
                }
                if entry.seq <= writer.tail().journal_seq {
                    return Ok(());
                }
                let event = Event::from_entry(&entry, space, writer.tail().seq + 1);
                writer.append(&event)?;
                projected += 1;
                Ok(())
            },
            EventsError::io,
            EventsError::damaged,
        )?;
        let seen_through = stats.last_seq.max(writer.tail().journal_seq);
        let has_pending = seen_through > 0 && has_space_pending(self.layout(), space);
        if self.workspace.config().journal.sync != JournalSync::None
            && (projected > 0 || has_pending)
        {
            writer.sync_data()?;
        }
        if seen_through > 0 {
            clear_pending_through(self.layout(), space, seen_through)
                .map_err(|error| EventsError::io(&self.layout().space_pending_dir(space), error))?;
        }
        Ok(RepairedSpace {
            space: space.clone(),
            events: writer.tail().seq,
            projected,
        })
    }

    /// Catch up `space` only if it has per-space pending markers or the legacy workspace marker
    /// exists. Never locks any other space or `state/lock`.
    pub(crate) fn catch_up_if_pending_space(&self, space: &SpaceId) -> Result<(), EventsError> {
        if !has_space_pending(self.layout(), space) && !self.legacy_marker_present() {
            return Ok(());
        }
        self.catch_up_space(space)?;
        Ok(())
    }

    /// Catch up every declared space, returning results in workspace configuration order:
    /// [`Host::repair_events`](crate::Host::repair_events).
    pub(crate) fn repair(&self) -> Result<RepairReport, EventsError> {
        let mut sorted: Vec<SpaceId> = self
            .workspace
            .spaces()
            .iter()
            .map(|space| space.id.clone())
            .collect();
        sorted.sort();
        let mut by_space: BTreeMap<SpaceId, RepairedSpace> = BTreeMap::new();
        for space in &sorted {
            let repaired = self.catch_up_space(space)?;
            by_space.insert(space.clone(), repaired);
        }
        self.remove_legacy_marker()?;
        let spaces = self
            .workspace
            .spaces()
            .iter()
            .filter_map(|space| by_space.remove(&space.id))
            .collect();
        Ok(RepairReport { spaces })
    }

    /// Catch up any space that has pending markers (or every space when the legacy
    /// `state/projection.pending` marker is present); what `seal` and `space-list` do.
    pub(crate) fn catch_up_if_pending(&self) -> Result<(), EventsError> {
        let legacy = self.legacy_marker_present();
        let mut sorted: Vec<SpaceId> = self
            .workspace
            .spaces()
            .iter()
            .map(|space| space.id.clone())
            .collect();
        sorted.sort();
        for space in &sorted {
            if legacy || has_space_pending(self.layout(), space) {
                self.catch_up_space(space)?;
            }
        }
        if legacy {
            self.remove_legacy_marker()?;
        }
        Ok(())
    }

    /// The last event of `space`'s stream, without a lock.
    pub(crate) fn tail(&self, space: &SpaceId) -> Result<stream::Tail, EventsError> {
        stream::tail(&self.layout().events_file(space))
    }

    /// Rewrite the streams of `spaces` from the journal in a single O(1)-memory streaming pass,
    /// each into a temporary file renamed over the old one, and its index with it (D209, D230).
    /// Acquires only per-space projection locks (in sorted `SpaceId` order) — never blocks
    /// journal appends.
    pub(crate) fn rebuild(&self, spaces: &[SpaceId]) -> Result<Vec<Rebuilt>, EventsError> {
        let mut sorted: Vec<SpaceId> = spaces.to_vec();
        sorted.sort();
        sorted.dedup();
        let mut _locks = Vec::with_capacity(sorted.len());
        for space in &sorted {
            _locks.push(lock_space(self.layout(), space, self.lock_timeout_ms())?);
        }

        struct Target {
            temp_path: PathBuf,
            final_path: PathBuf,
            writer: BufWriter<File>,
            offset: u64,
            seq: u64,
            last_journal_seq: u64,
            index: Option<IndexBuilder>,
        }

        let cleanup = |targets: BTreeMap<SpaceId, Target>| {
            for (_, target) in targets {
                drop(target.writer);
                drop(target.index);
                let _ = fs::remove_file(&target.temp_path);
            }
        };

        let mut finished: Option<(BTreeMap<SpaceId, Target>, crate::journal::StreamStats)> = None;
        for attempt in 0..REBUILD_RETRIES {
            let prefix_cutoff = earliest_retained_seq(self.layout())
                .map_err(|message| EventsError::damaged(&self.layout().journal_file(), message))?
                .unwrap_or(1);

            let mut targets: BTreeMap<SpaceId, Target> = BTreeMap::new();
            for space in &sorted {
                let final_path = self.layout().events_file(space);
                let dir = final_path
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_default();
                fs::create_dir_all(&dir).map_err(|error| EventsError::io(&dir, error))?;
                let temp_path = dir.join(format!(
                    ".events.{}.{}.tmp",
                    std::process::id(),
                    crate::host::new_trace_id()
                ));
                let file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp_path)
                    .map_err(|error| EventsError::io(&temp_path, error))?;
                let index = IndexBuilder::create(&final_path)
                    .inspect_err(|error| {
                        tracing::warn!(
                            "{}: the event index could not be opened ({error}); the next append builds it",
                            final_path.display()
                        );
                    })
                    .ok();
                targets.insert(
                    space.clone(),
                    Target {
                        temp_path,
                        final_path,
                        writer: BufWriter::with_capacity(REBUILD_BUF_BYTES, file),
                        offset: 0,
                        seq: 0,
                        last_journal_seq: 0,
                        index,
                    },
                );
            }

            // When retention has pruned segments before `prefix_cutoff`, preserve each space's
            // already-projected pre-retention prefix (and its exact event `seq` cursors) in O(1)
            // memory, refusing the rebuild before replacing anything if that prefix is damaged.
            if prefix_cutoff > 1 {
                for target in targets.values_mut() {
                    if let Err(error) = copy_preserved_prefix(
                        &target.final_path,
                        &target.temp_path,
                        prefix_cutoff,
                        &mut target.writer,
                        &mut target.offset,
                        &mut target.seq,
                        &mut target.last_journal_seq,
                        target.index.as_mut(),
                    ) {
                        cleanup(targets);
                        return Err(error);
                    }
                }
            }

            let stream_result = stream_entries_after(
                self.layout(),
                0,
                |entry| {
                    if entry.seq < prefix_cutoff {
                        return Ok(());
                    }
                    let Some(space) = candidate_space(&entry.result) else {
                        return Ok(());
                    };
                    let Some(target) = targets.get_mut(&space) else {
                        return Ok(());
                    };
                    if entry.seq <= target.last_journal_seq {
                        return Ok(());
                    }
                    target.seq += 1;
                    target.last_journal_seq = entry.seq;
                    if let Some(index) = target.index.as_mut() {
                        index.line(target.seq, target.offset);
                    }
                    let line = Event::from_entry(&entry, &space, target.seq).to_line();
                    target
                        .writer
                        .write_all(line.as_bytes())
                        .and_then(|()| target.writer.write_all(b"\n"))
                        .map_err(|error| EventsError::io(&target.temp_path, error))?;
                    target.offset += line.len() as u64 + 1;
                    Ok(())
                },
                EventsError::io,
                EventsError::damaged,
            );

            match stream_result {
                Ok(stats) => {
                    let pruned_mid_pass = stats.skipped_missing_segment
                        || stats
                            .first_seq
                            .is_some_and(|first_seen| first_seen > prefix_cutoff);
                    if pruned_mid_pass {
                        cleanup(targets);
                        if attempt + 1 < REBUILD_RETRIES {
                            continue;
                        }
                        return Err(EventsError::damaged(
                            &self.layout().journal_file(),
                            format!(
                                "journal segments advanced past seq {prefix_cutoff} while rebuilding; retry event-rebuild"
                            ),
                        ));
                    }
                    finished = Some((targets, stats));
                    break;
                }
                Err(error) => {
                    cleanup(targets);
                    return Err(error);
                }
            }
        }

        let Some((targets, stats)) = finished else {
            return Err(EventsError::damaged(
                &self.layout().journal_file(),
                "journal segments kept advancing while rebuilding; retry event-rebuild".to_owned(),
            ));
        };

        let mut counts: BTreeMap<SpaceId, u64> = BTreeMap::new();
        for (space, target) in targets {
            let Target {
                temp_path,
                final_path,
                mut writer,
                seq,
                index,
                ..
            } = target;
            let commit = (|| -> Result<(), EventsError> {
                writer
                    .flush()
                    .map_err(|error| EventsError::io(&temp_path, error))?;
                let file = writer
                    .into_inner()
                    .map_err(|error| EventsError::io(&temp_path, error.into_error()))?;
                file.sync_all()
                    .map_err(|error| EventsError::io(&temp_path, error))?;
                // Drop handle before renaming over the destination (required on Windows).
                drop(file);
                fs::rename(&temp_path, &final_path)
                    .map_err(|error| EventsError::io(&final_path, error))?;
                if let Some(parent) = final_path.parent() {
                    crate::journal::sync_dir(parent)
                        .map_err(|error| EventsError::io(parent, error))?;
                }
                Ok(())
            })();
            if let Err(error) = commit {
                drop(index);
                let _ = fs::remove_file(&temp_path);
                return Err(error);
            }
            match index {
                Some(index) => {
                    if let Err(error) = index.finish() {
                        let _ = remove_index(&final_path);
                        tracing::warn!(
                            "{}: the event index was not written ({error}); the next append builds it",
                            final_path.display()
                        );
                    }
                }
                None => {
                    let _ = remove_index(&final_path);
                }
            }
            if stats.last_seq > 0 {
                clear_pending_through(self.layout(), &space, stats.last_seq).map_err(|error| {
                    EventsError::io(&self.layout().space_pending_dir(&space), error)
                })?;
            }
            counts.insert(space, seq);
        }

        // Release space locks before catching up any other spaces if the legacy marker is present.
        drop(_locks);

        if self.legacy_marker_present() {
            let rebuilt_set: BTreeSet<&SpaceId> = sorted.iter().collect();
            let all_rebuilt = self
                .workspace
                .spaces()
                .iter()
                .all(|space| rebuilt_set.contains(&space.id));
            if all_rebuilt {
                self.remove_legacy_marker()?;
            } else {
                for space in self.workspace.spaces() {
                    if !rebuilt_set.contains(&space.id) {
                        self.catch_up_space(&space.id)?;
                    }
                }
                self.remove_legacy_marker()?;
            }
        }

        Ok(spaces
            .iter()
            .map(|space| Rebuilt {
                space: space.clone(),
                events: counts.get(space).copied().unwrap_or(0),
            })
            .collect())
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
        self.journal
            .append_with_marker(record, space)
            .await
            .map_err(|message| format!("{message} (command {command}, trace {trace})"))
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

/// Stream the existing event stream's pre-retention prefix (`journalSeq < prefix_cutoff`) into
/// `writer`, validating every copied line with [`stream::parse_line`], strict `seq` and
/// `journalSeq` monotonicity, and sequence continuity at the first retained event boundary.
/// Refuses cleanly when any pre-retention line is damaged or missing at the boundary so
/// `event-rebuild` never destroys history after pruning.
#[allow(clippy::too_many_arguments)]
fn copy_preserved_prefix(
    final_path: &Path,
    temp_path: &Path,
    prefix_cutoff: u64,
    writer: &mut BufWriter<File>,
    offset: &mut u64,
    seq: &mut u64,
    last_journal_seq: &mut u64,
    mut index: Option<&mut IndexBuilder>,
) -> Result<(), EventsError> {
    let file = match File::open(final_path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(EventsError::io(final_path, error)),
    };
    let mut reader = BufReader::with_capacity(REBUILD_BUF_BYTES, file);
    let mut buf = Vec::with_capacity(4_096);
    let mut line_no = 0u64;
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| EventsError::io(final_path, error))?;
        if read == 0 {
            break;
        }
        line_no += 1;
        let mut trimmed: &[u8] = &buf;
        if trimmed.ends_with(b"\n") {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        if trimmed.ends_with(b"\r") {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        if trimmed.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let event = stream::parse_line(final_path, line_no, trimmed)?;
        let expected_seq = *seq + 1;
        if event.journal_seq >= prefix_cutoff {
            // Check sequence continuity at the boundary: if a pre-retention event right before
            // `prefix_cutoff` was deleted, `event.seq` will jump past `expected_seq`.
            if event.seq != expected_seq {
                return Err(EventsError::damaged(
                    final_path,
                    format!(
                        "line {line_no} at the retention boundary has seq {} (expected {expected_seq}); cannot rebuild without shifting cursors",
                        event.seq
                    ),
                ));
            }
            // Everything from `prefix_cutoff` onward is rebuilt from the retained journal.
            break;
        }
        if event.seq != expected_seq || event.journal_seq <= *last_journal_seq {
            return Err(EventsError::damaged(
                final_path,
                format!(
                    "line {line_no} in the pre-retention prefix has out-of-order seq {} / journalSeq {} (expected seq {expected_seq} after journalSeq {}); cannot rebuild without losing pruned history",
                    event.seq, event.journal_seq, *last_journal_seq
                ),
            ));
        }
        *seq = event.seq;
        *last_journal_seq = event.journal_seq;
        if let Some(builder) = index.as_deref_mut() {
            builder.line(*seq, *offset);
        }
        writer
            .write_all(trimmed)
            .and_then(|()| writer.write_all(b"\n"))
            .map_err(|error| EventsError::io(temp_path, error))?;
        *offset += trimmed.len() as u64 + 1;
    }
    Ok(())
}

struct JournalOnlySink {
    projector: Arc<Projector>,
}

#[async_trait]
impl JournalSink for JournalOnlySink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, String> {
        self.projector.append_journal_only(record).await
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, String> {
        self.projector.journal.read(range).await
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
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, String> {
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

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, String> {
        self.inner.read(range).await
    }
}

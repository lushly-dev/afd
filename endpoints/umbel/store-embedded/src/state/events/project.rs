//! The projection of the journal into event streams (phase 0 specification, section 6; D230),
//! moved from the host's `src/events/projector.rs`.
//!
//! Journal appends and event projection use separate locks so that slow projection on one space
//! never blocks journal appends or projection on another space:
//!
//! 1. An append takes `state/lock`, creates a per-space pending marker
//!    `state/spaces/<space>/pending/<seq:020>` for an entry with a space, writes the batch to
//!    `state/journal.jsonl`, syncs per `journal.sync`, rotates/prunes if needed, and releases
//!    `state/lock`.
//! 2. Projection takes ONLY `state/spaces/<space>/projection.lock`, streams entries with
//!    `seq > tail.journal_seq` from the journal in O(1) memory, appends events in strict
//!    `journal_seq` order, and removes pending markers with `seq <= max_seen_seq`.
//!
//! A failure in step 2 leaves the pending marker (which also holds the journal retention floor
//! so the unprojected segment cannot be pruned); the host logs it and still returns the journal
//! entry: the command's result never changes (D66). The next append, `seal`, `event-list`, or
//! `space-list` repairs the stream.

use super::index::{IndexBuilder, remove_index};
use super::journal::{
    JournalStats, clear_pending_through, earliest_retained_seq, has_space_pending,
    stream_entries_after, sync_dir,
};
use super::stream::{self, StreamWriter};
use super::vis::{VisBuilder, remove_vis};
use super::{FileEventLog, JournalSync, LogError as EventsError, temporary_suffix};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, ErrorKind, Write};
use std::path::{Path, PathBuf};
use umbel_store::state::{CaughtUp, JournalEntryView};

/// Streaming write buffer size for `event-rebuild` (64 KiB).
const REBUILD_BUF_BYTES: usize = 64 * 1024;
/// Maximum attempts for `event-rebuild` when a concurrent journal prune advances the cutoff.
const REBUILD_RETRIES: usize = 3;

/// `entry` as event `seq` of `space`: its line, or the damage it is.
fn event_line(
    path: &Path,
    entry: &dyn JournalEntryView,
    space: &str,
    seq: u64,
) -> Result<String, EventsError> {
    entry.event(space, seq).map_err(|error| {
        let message = format!(
            "{} is damaged: journal entry {} cannot be event {seq}: {}",
            path.display(),
            entry.seq(),
            error.problem()
        );
        EventsError::of_line(&error, message)
    })
}

impl FileEventLog {
    fn legacy_marker_present(&self) -> bool {
        self.paths().legacy_marker().exists()
    }

    fn remove_legacy_marker(&self) -> Result<(), EventsError> {
        let path = self.paths().legacy_marker();
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(EventsError::io(&path, error)),
        }
    }

    /// Catch up one space under its own per-space projection lock (never taking `state/lock`).
    /// Streams journal entries after the stream's tail in O(1) memory, skipping closed segments
    /// whose `last_seq <= tail.journal_seq`.
    pub(crate) fn catch_up_space(&self, space: &str) -> Result<CaughtUp, EventsError> {
        self.catch_up_space_inner(space, false)
    }

    pub(crate) fn catch_up_space_inner(
        &self,
        space: &str,
        allow_during_state_move: bool,
    ) -> Result<CaughtUp, EventsError> {
        let _move_guard = if allow_during_state_move {
            None
        } else {
            Some(
                crate::state::acquire_state_write_guard(self.paths().state_dir(), super::STORE)
                    .map_err(|error| match error {
                        umbel_store::state::StateError::Timeout { .. } => EventsError::Lock,
                        other => EventsError::Io(other.to_string()),
                    })?,
            )
        };
        let _space_lock = self.space_lock(space)?;
        let events_path = self.paths().events_file(space);
        let mut writer = StreamWriter::open_with(&events_path, Some(self.projection()))?;
        let after = writer.tail().journal_seq;
        let mut projected = 0u64;
        let stats = stream_entries_after(
            self.paths(),
            self.projection(),
            after,
            |entry| {
                if entry.space().as_deref() != Some(space) {
                    return Ok(());
                }
                if entry.seq() <= writer.tail().journal_seq {
                    return Ok(());
                }
                let seq = writer.tail().seq + 1;
                let line = event_line(&events_path, entry.as_ref(), space, seq)?;
                let event =
                    stream::parse_line(self.projection(), &events_path, seq, line.as_bytes())?;
                writer.append_with(seq, entry.seq(), &line, event.access())?;
                projected += 1;
                Ok(())
            },
            EventsError::io,
            EventsError::damaged,
        )?;
        let seen_through = stats.last_seq.max(writer.tail().journal_seq);
        let has_pending = seen_through > 0 && has_space_pending(self.paths(), space);
        if self.options().sync != JournalSync::None && (projected > 0 || has_pending) {
            writer.sync_data()?;
        }
        writer.flush_vis();
        if seen_through > 0 {
            clear_pending_through(self.paths(), space, seen_through)
                .map_err(|error| EventsError::io(&self.paths().pending_dir(space), error))?;
        }
        Ok(CaughtUp {
            events: writer.tail().seq,
            projected,
        })
    }

    /// Catch up `space` only if it has per-space pending markers or the legacy workspace marker
    /// exists. Never locks any other space or `state/lock`.
    pub(crate) fn catch_up_if_pending_space(&self, space: &str) -> Result<(), EventsError> {
        if !has_space_pending(self.paths(), space) && !self.legacy_marker_present() {
            return Ok(());
        }
        self.catch_up_space(space)?;
        Ok(())
    }

    /// Catch up every one of `spaces` in sorted order, returning results in `spaces`' order,
    /// then remove the legacy marker.
    pub(crate) fn repair_spaces(&self, spaces: &[String]) -> Result<Vec<CaughtUp>, EventsError> {
        let mut sorted: Vec<&String> = spaces.iter().collect();
        sorted.sort();
        sorted.dedup();
        let mut by_space: BTreeMap<&String, CaughtUp> = BTreeMap::new();
        for space in sorted {
            let repaired = self.catch_up_space(space)?;
            by_space.insert(space, repaired);
        }
        self.remove_legacy_marker()?;
        Ok(spaces
            .iter()
            .map(|space| by_space.get(space).copied().unwrap_or_default())
            .collect())
    }

    /// Catch up any of `spaces` that has pending markers (or every one when the legacy
    /// `state/projection.pending` marker is present); what `seal` and `space-list` do.
    pub(crate) fn catch_up_all_pending(&self, spaces: &[String]) -> Result<(), EventsError> {
        self.catch_up_all_pending_inner(spaces, false)
    }

    pub(crate) fn catch_up_all_pending_inner(
        &self,
        spaces: &[String],
        allow_during_state_move: bool,
    ) -> Result<(), EventsError> {
        let legacy = self.legacy_marker_present();
        let mut sorted: Vec<&String> = spaces.iter().collect();
        sorted.sort();
        sorted.dedup();
        for space in sorted {
            if legacy || has_space_pending(self.paths(), space) {
                self.catch_up_space_inner(space, allow_during_state_move)?;
            }
        }
        if legacy {
            self.remove_legacy_marker()?;
        }
        Ok(())
    }

    /// Rewrite the streams of `spaces` from the journal in a single O(1)-memory streaming pass,
    /// each into a temporary file renamed over the old one, and its index with it (D209, D230).
    /// Acquires only per-space projection locks (in sorted space order) — never blocks journal
    /// appends.
    #[allow(clippy::too_many_lines)]
    pub(crate) fn rebuild_spaces(
        &self,
        spaces: &[String],
        declared: &[String],
    ) -> Result<Vec<u64>, EventsError> {
        let _move_guard =
            crate::state::acquire_state_write_guard(self.paths().state_dir(), super::STORE)
                .map_err(|error| match error {
                    umbel_store::state::StateError::Timeout { .. } => EventsError::Lock,
                    other => EventsError::Io(other.to_string()),
                })?;
        let mut sorted: Vec<String> = spaces.to_vec();
        sorted.sort();
        sorted.dedup();
        let mut _locks = Vec::with_capacity(sorted.len());
        for space in &sorted {
            _locks.push(self.space_lock(space)?);
        }

        struct Target {
            temp_path: PathBuf,
            final_path: PathBuf,
            writer: BufWriter<File>,
            offset: u64,
            seq: u64,
            last_journal_seq: u64,
            index: Option<IndexBuilder>,
            vis: Option<VisBuilder>,
        }

        let cleanup = |targets: BTreeMap<String, Target>| {
            for (_, target) in targets {
                drop(target.writer);
                drop(target.index);
                if let Some(vis) = target.vis {
                    vis.abort();
                }
                let _ = fs::remove_file(&target.temp_path);
            }
        };

        let mut finished: Option<(BTreeMap<String, Target>, JournalStats)> = None;
        for attempt in 0..REBUILD_RETRIES {
            let prefix_cutoff = earliest_retained_seq(self.paths(), self.projection())
                .map_err(|message| EventsError::damaged(&self.paths().journal_file(), message))?
                .unwrap_or(1);

            let mut targets: BTreeMap<String, Target> = BTreeMap::new();
            for space in &sorted {
                let final_path = self.paths().events_file(space);
                let dir = final_path
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_default();
                fs::create_dir_all(&dir).map_err(|error| EventsError::io(&dir, error))?;
                let temp_path = dir.join(format!(
                    ".events.{}.{}.tmp",
                    std::process::id(),
                    temporary_suffix()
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
                let vis = VisBuilder::create(&final_path)
                    .inspect_err(|error| {
                        tracing::warn!(
                            "{}: the event visibility index could not be opened ({error}); the next append builds it",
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
                        vis,
                    },
                );
            }

            // When retention has pruned segments before `prefix_cutoff`, preserve each space's
            // already-projected pre-retention prefix (and its exact event `seq` cursors) in O(1)
            // memory, refusing the rebuild before replacing anything if that prefix is damaged.
            if prefix_cutoff > 1 {
                for target in targets.values_mut() {
                    if let Err(error) = copy_preserved_prefix(
                        self,
                        &target.final_path,
                        &target.temp_path,
                        prefix_cutoff,
                        &mut target.writer,
                        &mut target.offset,
                        &mut target.seq,
                        &mut target.last_journal_seq,
                        target.index.as_mut(),
                        target.vis.as_mut(),
                    ) {
                        cleanup(targets);
                        return Err(error);
                    }
                }
            }

            let stream_result = stream_entries_after(
                self.paths(),
                self.projection(),
                0,
                |entry| {
                    if entry.seq() < prefix_cutoff {
                        return Ok(());
                    }
                    let Some(space) = entry.space() else {
                        return Ok(());
                    };
                    let Some(target) = targets.get_mut(&space) else {
                        return Ok(());
                    };
                    if entry.seq() <= target.last_journal_seq {
                        return Ok(());
                    }
                    let line =
                        event_line(&target.final_path, entry.as_ref(), &space, target.seq + 1)?;
                    if line.contains('\n') {
                        return Err(EventsError::damaged(
                            &target.final_path,
                            format!("event {}'s line holds a newline", target.seq + 1),
                        ));
                    }
                    let event = if target.vis.is_some() {
                        Some(stream::parse_line(
                            self.projection(),
                            &target.final_path,
                            target.seq + 1,
                            line.as_bytes(),
                        )?)
                    } else {
                        None
                    };
                    target.seq += 1;
                    target.last_journal_seq = entry.seq();
                    if let Some(index) = target.index.as_mut() {
                        index.line(target.seq, target.offset);
                    }
                    let line_offset = target.offset;
                    target
                        .writer
                        .write_all(line.as_bytes())
                        .and_then(|()| target.writer.write_all(b"\n"))
                        .map_err(|error| EventsError::io(&target.temp_path, error))?;
                    target.offset += line.len() as u64 + 1;
                    if let (Some(vis), Some(event)) = (target.vis.as_mut(), event.as_deref()) {
                        vis.line(target.seq, line_offset, target.offset, event.access());
                    }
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
                            &self.paths().journal_file(),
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
                &self.paths().journal_file(),
                "journal segments kept advancing while rebuilding; retry event-rebuild".to_owned(),
            ));
        };

        let mut counts: BTreeMap<String, u64> = BTreeMap::new();
        for (space, target) in targets {
            let Target {
                temp_path,
                final_path,
                mut writer,
                seq,
                index,
                vis,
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
                    sync_dir(parent).map_err(|error| EventsError::io(parent, error))?;
                }
                Ok(())
            })();
            if let Err(error) = commit {
                drop(index);
                if let Some(vis) = vis {
                    vis.abort();
                }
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
            match vis {
                Some(vis) => {
                    if let Err(error) = vis.finish(&final_path) {
                        remove_vis(&final_path);
                        tracing::warn!(
                            "{}: the event visibility index was not written ({error}); the next append builds it",
                            final_path.display()
                        );
                    }
                }
                None => remove_vis(&final_path),
            }
            if stats.last_seq > 0 {
                clear_pending_through(self.paths(), &space, stats.last_seq)
                    .map_err(|error| EventsError::io(&self.paths().pending_dir(&space), error))?;
            }
            counts.insert(space, seq);
        }

        // Release space locks before catching up any other spaces if the legacy marker is present.
        drop(_locks);

        if self.legacy_marker_present() {
            let rebuilt_set: BTreeSet<&String> = sorted.iter().collect();
            if !declared.iter().all(|space| rebuilt_set.contains(space)) {
                for space in declared {
                    if !rebuilt_set.contains(space) {
                        self.catch_up_space(space)?;
                    }
                }
            }
            self.remove_legacy_marker()?;
        }

        Ok(spaces
            .iter()
            .map(|space| counts.get(space).copied().unwrap_or(0))
            .collect())
    }
}

/// Stream the existing event stream's pre-retention prefix (`journalSeq < prefix_cutoff`) into
/// `writer`, validating every copied line with [`stream::parse_line`], strict `seq` and
/// `journalSeq` monotonicity, and sequence continuity at the first retained event boundary.
/// Refuses cleanly when any pre-retention line is damaged or missing at the boundary so
/// `event-rebuild` never destroys history after pruning.
#[allow(clippy::too_many_arguments)]
fn copy_preserved_prefix(
    log: &FileEventLog,
    final_path: &Path,
    temp_path: &Path,
    prefix_cutoff: u64,
    writer: &mut BufWriter<File>,
    offset: &mut u64,
    seq: &mut u64,
    last_journal_seq: &mut u64,
    mut index: Option<&mut IndexBuilder>,
    mut vis: Option<&mut VisBuilder>,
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
        let event = stream::parse_line(log.projection(), final_path, line_no, trimmed)?;
        let (event_seq, event_journal_seq) = (event.seq(), event.journal_seq());
        let expected_seq = *seq + 1;
        if event_journal_seq >= prefix_cutoff {
            // Check sequence continuity at the boundary: if a pre-retention event right before
            // `prefix_cutoff` was deleted, `event.seq` will jump past `expected_seq`.
            if event_seq != expected_seq {
                return Err(EventsError::damaged(
                    final_path,
                    format!(
                        "line {line_no} at the retention boundary has seq {event_seq} (expected {expected_seq}); cannot rebuild without shifting cursors"
                    ),
                ));
            }
            // Everything from `prefix_cutoff` onward is rebuilt from the retained journal.
            break;
        }
        if event_seq != expected_seq || event_journal_seq <= *last_journal_seq {
            return Err(EventsError::damaged(
                final_path,
                format!(
                    "line {line_no} in the pre-retention prefix has out-of-order seq {event_seq} / journalSeq {event_journal_seq} (expected seq {expected_seq} after journalSeq {}); cannot rebuild without losing pruned history",
                    *last_journal_seq
                ),
            ));
        }
        *seq = event_seq;
        *last_journal_seq = event_journal_seq;
        let line_offset = *offset;
        if let Some(builder) = index.as_deref_mut() {
            builder.line(*seq, line_offset);
        }
        writer
            .write_all(trimmed)
            .and_then(|()| writer.write_all(b"\n"))
            .map_err(|error| EventsError::io(temp_path, error))?;
        *offset += trimmed.len() as u64 + 1;
        if let Some(builder) = vis.as_deref_mut() {
            builder.line(*seq, line_offset, *offset, event.access());
        }
    }
    Ok(())
}

//! Segmented, retention-bounded, group-committed journal storage (D230, #1770).
//!
//! Layout under `state/`:
//! - `state/journal.jsonl`: the active segment (same path as before, so existing tooling and
//!   tests continue to work without migration).
//! - `state/journal/seg-<first_seq:020>-<last_seq:020>.jsonl`: closed rotated segments,
//!   ordered by sequence range.
//! - `state/lock`: the workspace lock, held ONLY for journal writes, rotation, and pruning —
//!   never during event projection.
//! - `state/spaces/<space>/pending/<seq:020>`: per-space pending markers written before the
//!   journal entry lands and removed once that space's projection catches up through `seq`.
//!   Retention never deletes a closed segment whose `last_seq` is at or above the lowest
//!   unprojected pending marker across all spaces (or while legacy `state/projection.pending`
//!   exists).

use std::collections::{BTreeSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use afd::{
    Clock, JournalEntry, JournalFileLock, JournalLockError, JournalRange, JournalRecord,
    JournalSink, serialize_journal_entry,
};
use async_trait::async_trait;
use serde::Deserialize;

use crate::workspace::{JournalConfig, JournalSync, Layout, SpaceId, shared_sink, take_lock};

/// Largest integer a JavaScript number represents exactly, matching `spec/journal.md`.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// Backward scan chunk size for reading a segment's tail in O(1) I/O.
const TAIL_CHUNK: u64 = 8_192;
/// Streaming read buffer size (64 KiB).
const STREAM_BUF_BYTES: usize = 64 * 1024;
/// Maximum number of concurrent writers coalesced into a single group-commit batch.
const MAX_GROUP_BATCH: usize = 256;
/// Maximum number of closed segment filenames held in memory per traversal batch (O(1) memory
/// even when `max_segments = 0` allows unbounded closed segments).
const SEGMENT_BATCH: usize = 256;

/// Metadata for one closed segment file `state/journal/seg-<first>-<last>.jsonl`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SegmentInfo {
    pub(crate) path: PathBuf,
    pub(crate) first_seq: u64,
    pub(crate) last_seq: u64,
}

/// Summary of streaming through the retained journal segments.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StreamStats {
    /// Complete entries parsed across all scanned segments (before `after_seq` filtering).
    pub(crate) entries: u64,
    /// Total bytes across all scanned segments (active + closed).
    pub(crate) bytes: u64,
    /// Smallest `seq` observed across retained segments, if any entry exists.
    pub(crate) first_seq: Option<u64>,
    /// Largest `seq` observed across retained segments (`0` when empty).
    pub(crate) last_seq: u64,
    /// Earliest entry timestamp observed (epoch ms), if parseable.
    pub(crate) earliest_timestamp_ms: Option<i64>,
    /// Whether the active segment ended with a torn (unterminated) trailing line.
    pub(crate) torn: bool,
    /// Number of closed segments present on disk.
    pub(crate) closed_segments: usize,
    /// Whether a listed closed segment vanished (`NotFound`) before it could be opened (e.g., due
    /// to concurrent retention pruning). Callers that require a gap-free pass (like
    /// `event-rebuild`) must retry when this is true.
    pub(crate) skipped_missing_segment: bool,
}

/// Parse a closed segment filename `seg-<20 digits>-<20 digits>.jsonl` into `(first_seq, last_seq)`.
pub(crate) fn parse_segment_name(name: &str) -> Option<(u64, u64)> {
    let body = name.strip_prefix("seg-")?.strip_suffix(".jsonl")?;
    let (first, last) = body.split_once('-')?;
    if first.len() != 20
        || last.len() != 20
        || !first.bytes().all(|b| b.is_ascii_digit())
        || !last.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let first_seq: u64 = first.parse().ok()?;
    let last_seq: u64 = last.parse().ok()?;
    (first_seq >= 1 && first_seq <= last_seq && last_seq <= MAX_SAFE_INTEGER)
        .then_some((first_seq, last_seq))
}

/// Format a closed segment filename for `[first_seq, last_seq]`.
pub(crate) fn segment_filename(first_seq: u64, last_seq: u64) -> String {
    format!("seg-{first_seq:020}-{last_seq:020}.jsonl")
}

/// Return the next up to [`SEGMENT_BATCH`] closed segments strictly greater than `after_key`,
/// ordered by `(first_seq, last_seq)`, using O(1) memory regardless of total segment count.
fn closed_segment_batch(
    layout: &Layout,
    after_key: Option<(u64, u64)>,
) -> io::Result<Vec<SegmentInfo>> {
    let dir = layout.journal_segments_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut batch: Vec<SegmentInfo> = Vec::with_capacity(SEGMENT_BATCH + 1);
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some((first_seq, last_seq)) = parse_segment_name(name) else {
            continue;
        };
        let key = (first_seq, last_seq);
        if after_key.is_some_and(|after| key <= after) {
            continue;
        }
        if batch.len() == SEGMENT_BATCH
            && batch
                .last()
                .is_some_and(|max| key >= (max.first_seq, max.last_seq))
        {
            continue;
        }
        let pos = batch.partition_point(|s| (s.first_seq, s.last_seq) < key);
        batch.insert(
            pos,
            SegmentInfo {
                path: entry.path(),
                first_seq,
                last_seq,
            },
        );
        if batch.len() > SEGMENT_BATCH {
            batch.pop();
        }
    }
    Ok(batch)
}

/// Return the earliest closed segment in `state/journal/` in O(1) memory.
fn earliest_closed_segment(layout: &Layout) -> io::Result<Option<SegmentInfo>> {
    let dir = layout.journal_segments_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut best: Option<SegmentInfo> = None;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some((first_seq, last_seq)) = parse_segment_name(name) else {
            continue;
        };
        if best
            .as_ref()
            .is_none_or(|cur| (first_seq, last_seq) < (cur.first_seq, cur.last_seq))
        {
            best = Some(SegmentInfo {
                path: entry.path(),
                first_seq,
                last_seq,
            });
        }
    }
    Ok(best)
}

/// Return the newest closed segment in `state/journal/` in O(1) memory.
fn latest_closed_segment(layout: &Layout) -> io::Result<Option<SegmentInfo>> {
    let dir = layout.journal_segments_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut best: Option<SegmentInfo> = None;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some((first_seq, last_seq)) = parse_segment_name(name) else {
            continue;
        };
        if best
            .as_ref()
            .is_none_or(|cur| (first_seq, last_seq) > (cur.first_seq, cur.last_seq))
        {
            best = Some(SegmentInfo {
                path: entry.path(),
                first_seq,
                last_seq,
            });
        }
    }
    Ok(best)
}

/// List closed journal segments in `state/journal/`, ordered by `(first_seq, last_seq)`.
pub(crate) fn closed_segments(layout: &Layout) -> io::Result<Vec<SegmentInfo>> {
    let dir = layout.journal_segments_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut segments = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if let Some((first_seq, last_seq)) = parse_segment_name(name) {
            segments.push(SegmentInfo {
                path: entry.path(),
                first_seq,
                last_seq,
            });
        }
    }
    segments.sort_by_key(|seg| (seg.first_seq, seg.last_seq));
    Ok(segments)
}

#[derive(Deserialize)]
struct SeqHeader {
    seq: u64,
}

#[derive(Deserialize)]
struct TimestampHeader {
    timestamp: String,
}

fn rfind_newline(file: &mut File, before: u64) -> io::Result<Option<u64>> {
    let mut position = before;
    let mut chunk = Vec::new();
    while position > 0 {
        let from = position.saturating_sub(TAIL_CHUNK);
        let len = usize::try_from(position - from).unwrap_or(TAIL_CHUNK as usize);
        chunk.resize(len, 0);
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(&mut chunk)?;
        if let Some(index) = chunk.iter().rposition(|byte| *byte == b'\n') {
            return Ok(Some(from + index as u64));
        }
        position = from;
    }
    Ok(None)
}

/// Read the last complete non-blank line of `file` and return `(complete_len, last_line)`.
fn scan_last_complete_line(file: &mut File) -> io::Result<(u64, Option<Vec<u8>>)> {
    let length = file.metadata()?.len();
    let Some(last_newline) = rfind_newline(file, length)? else {
        return Ok((0, None));
    };
    let complete_len = last_newline + 1;
    let mut end = last_newline;
    loop {
        let start = rfind_newline(file, end)?.map_or(0, |newline| newline + 1);
        let len = usize::try_from(end - start).unwrap_or(0);
        let mut line = vec![0u8; len];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut line)?;
        if !line.iter().all(u8::is_ascii_whitespace) {
            return Ok((complete_len, Some(line)));
        }
        if start == 0 {
            return Ok((complete_len, None));
        }
        end = start - 1;
    }
}

/// Result of inspecting the tail of `state/journal.jsonl` before appending.
struct TailScan {
    write_offset: u64,
    last_seq: Option<u64>,
    needs_leading_newline: bool,
    truncate_to: Option<u64>,
}

/// Scan the tail of `file` in O(1) I/O.
///
/// If trailing bytes exist after the last `\n` and parse as a complete [`JournalEntry`], preserve
/// that entry and request a leading `\n` before the next write (matching [`stream_file`]). Only
/// genuinely incomplete/torn trailing bytes are scheduled for truncation.
fn scan_active_tail(file: &mut File, file_len: u64) -> Result<TailScan, String> {
    let (complete_len, last_line) = scan_last_complete_line(file)
        .map_err(|error| format!("the journal tail cannot be read: {error}"))?;
    if complete_len < file_len {
        let trailing_len = usize::try_from(file_len - complete_len).unwrap_or(0);
        let mut trailing = vec![0u8; trailing_len];
        file.seek(SeekFrom::Start(complete_len))
            .and_then(|_| file.read_exact(&mut trailing))
            .map_err(|error| format!("the journal tail cannot be read: {error}"))?;
        let trimmed = trim_line(&trailing);
        if !trimmed.is_empty()
            && let Ok(entry) = parse_entry_line(trimmed, 1)
        {
            return Ok(TailScan {
                write_offset: file_len,
                last_seq: Some(entry.seq),
                needs_leading_newline: true,
                truncate_to: None,
            });
        }
    }
    let last_seq = match last_line {
        Some(line) => {
            let header: SeqHeader = serde_json::from_slice(&line).map_err(|error| {
                format!("the journal's last line is not a valid entry: {error}")
            })?;
            if header.seq < 1 || header.seq > MAX_SAFE_INTEGER {
                return Err(format!(
                    "the journal's last seq ({}) is out of range",
                    header.seq
                ));
            }
            Some(header.seq)
        }
        None => None,
    };
    Ok(TailScan {
        write_offset: complete_len,
        last_seq,
        needs_leading_newline: false,
        truncate_to: (complete_len < file_len).then_some(complete_len),
    })
}

/// Read the first complete non-blank line's `seq` from an open file.
fn scan_first_seq(file: &mut File) -> Result<Option<u64>, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| format!("the journal start cannot be read: {error}"))?;
    let mut reader = BufReader::with_capacity(8_192, file);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| format!("the journal start cannot be read: {error}"))?;
        if read == 0 {
            return Ok(None);
        }
        let terminated = buf.last() == Some(&b'\n');
        let trimmed = trim_line(&buf);
        if trimmed.is_empty() {
            continue;
        }
        if !terminated {
            return Ok(parse_entry_line(trimmed, 1).ok().map(|entry| entry.seq));
        }
        let header: SeqHeader = serde_json::from_slice(trimmed)
            .map_err(|error| format!("the journal's first line is not a valid entry: {error}"))?;
        return Ok(Some(header.seq));
    }
}

/// Return the smallest `seq` currently retained in the journal (closed segments + active file),
/// or `None` when the journal holds no entries.
pub(crate) fn earliest_retained_seq(layout: &Layout) -> Result<Option<u64>, String> {
    let active_path = layout.journal_file();
    let mut active_file = match File::open(&active_path) {
        Ok(file) => Some(file),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(format!("{}: {error}", active_path.display())),
    };
    if let Some(first) = earliest_closed_segment(layout)
        .map_err(|error| format!("{}: {error}", layout.journal_segments_dir().display()))?
    {
        return Ok(Some(first.first_seq));
    }
    match active_file.as_mut() {
        Some(file) => scan_first_seq(file),
        None => Ok(None),
    }
}

/// Read the last entry's RFC 3339 timestamp (in epoch ms) from a segment, falling back to mtime.
fn segment_last_timestamp_ms(path: &Path) -> Option<i64> {
    if let Ok(mut file) = File::open(path)
        && let Ok((_, Some(line))) = scan_last_complete_line(&mut file)
        && let Ok(header) = serde_json::from_slice::<TimestampHeader>(&line)
        && let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&header.timestamp)
    {
        return Some(dt.timestamp_millis());
    }
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|mtime| mtime.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|dur| i64::try_from(dur.as_millis()).ok())
}

fn trim_line(mut bytes: &[u8]) -> &[u8] {
    if bytes.ends_with(b"\n") {
        bytes = &bytes[..bytes.len() - 1];
    }
    if bytes.ends_with(b"\r") {
        bytes = &bytes[..bytes.len() - 1];
    }
    if bytes.iter().all(u8::is_ascii_whitespace) {
        &[]
    } else {
        bytes
    }
}

fn parse_entry_line(line: &[u8], line_no: usize) -> Result<JournalEntry, String> {
    let entry: JournalEntry = serde_json::from_slice(line)
        .map_err(|error| format!("Journal line {line_no} is not valid JSON: {error}"))?;
    if entry.seq < 1
        || entry.seq > MAX_SAFE_INTEGER
        || !entry.duration_ms.is_finite()
        || entry
            .output_budget
            .is_some_and(|budget| !(1..=MAX_SAFE_INTEGER).contains(&budget))
    {
        return Err(format!("Journal line {line_no} is not a journal entry"));
    }
    Ok(entry)
}

/// Stream every journal entry with `entry.seq > after_seq` across closed segments and the active
/// `state/journal.jsonl`, using O(1) memory (one reused line buffer and 64 KiB `BufReader`).
///
/// The active file is opened BEFORE listing closed segments so a concurrent rotation cannot move
/// an entry from the active file into a new closed segment unseen by the reader: any entry already
/// present in a closed segment is skipped when streaming the pre-opened active handle.
///
/// Closed segments whose filename `last_seq <= after_seq` are skipped without opening.
/// A torn (unterminated) trailing line in the active segment sets `stats.torn = true` and is
/// skipped, matching the existing doctor and projector contract.
pub(crate) fn stream_entries_after<E>(
    layout: &Layout,
    after_seq: u64,
    mut on_entry: impl FnMut(JournalEntry) -> Result<(), E>,
    map_io: impl Fn(&Path, io::Error) -> E,
    map_parse: impl Fn(&Path, String) -> E,
) -> Result<StreamStats, E> {
    let active_path = layout.journal_file();
    let active_file = match File::open(&active_path) {
        Ok(file) => Some(file),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(map_io(&active_path, error)),
    };
    let mut stats = StreamStats::default();
    let mut line_buf = Vec::with_capacity(4_096);
    let mut max_closed_seq = 0u64;
    let mut prev_closed_last_seq: Option<u64> = None;
    let mut after_key: Option<(u64, u64)> = None;

    // Traverse closed segments in bounded O(1)-memory batches of `SEGMENT_BATCH`.
    loop {
        let batch = closed_segment_batch(layout, after_key)
            .map_err(|error| map_io(&layout.journal_segments_dir(), error))?;
        if batch.is_empty() {
            break;
        }
        stats.closed_segments += batch.len();
        for seg in &batch {
            after_key = Some((seg.first_seq, seg.last_seq));
            if prev_closed_last_seq.is_some_and(|prev| seg.first_seq > prev + 1) {
                stats.skipped_missing_segment = true;
            }
            if seg.last_seq <= after_seq {
                stats.first_seq = Some(
                    stats
                        .first_seq
                        .map_or(seg.first_seq, |f| f.min(seg.first_seq)),
                );
                stats.last_seq = stats.last_seq.max(seg.last_seq);
                max_closed_seq = max_closed_seq.max(seg.last_seq);
                prev_closed_last_seq = Some(seg.last_seq);
                if let Ok(meta) = fs::metadata(&seg.path) {
                    stats.bytes = stats.bytes.saturating_add(meta.len());
                }
                continue;
            }
            let file = match File::open(&seg.path) {
                Ok(file) => file,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    stats.skipped_missing_segment = true;
                    continue;
                }
                Err(error) => return Err(map_io(&seg.path, error)),
            };
            stats.first_seq = Some(
                stats
                    .first_seq
                    .map_or(seg.first_seq, |f| f.min(seg.first_seq)),
            );
            stats.last_seq = stats.last_seq.max(seg.last_seq);
            max_closed_seq = max_closed_seq.max(seg.last_seq);
            prev_closed_last_seq = Some(seg.last_seq);
            stream_open_file(
                file,
                &seg.path,
                false,
                after_seq,
                0,
                None,
                &mut line_buf,
                &mut stats,
                &mut on_entry,
                &map_io,
                &map_parse,
            )?;
        }
        if batch.len() < SEGMENT_BATCH {
            break;
        }
    }

    if let Some(file) = active_file {
        stream_open_file(
            file,
            &active_path,
            true,
            after_seq,
            max_closed_seq,
            prev_closed_last_seq,
            &mut line_buf,
            &mut stats,
            &mut on_entry,
            &map_io,
            &map_parse,
        )?;
    }
    Ok(stats)
}

#[allow(clippy::too_many_arguments)]
fn stream_open_file<E>(
    file: File,
    path: &Path,
    allow_torn_tail: bool,
    after_seq: u64,
    dedup_through_seq: u64,
    prev_closed_last_seq: Option<u64>,
    line_buf: &mut Vec<u8>,
    stats: &mut StreamStats,
    on_entry: &mut impl FnMut(JournalEntry) -> Result<(), E>,
    map_io: &impl Fn(&Path, io::Error) -> E,
    map_parse: &impl Fn(&Path, String) -> E,
) -> Result<(), E> {
    let file_bytes = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut counted_bytes = false;
    let mut reader = BufReader::with_capacity(STREAM_BUF_BYTES, file);
    let mut line_no = 0usize;
    loop {
        line_buf.clear();
        let read = reader
            .read_until(b'\n', line_buf)
            .map_err(|error| map_io(path, error))?;
        if read == 0 {
            break;
        }
        line_no += 1;
        let terminated = line_buf.last() == Some(&b'\n');
        let trimmed = trim_line(line_buf);
        if trimmed.is_empty() {
            continue;
        }
        if !terminated && allow_torn_tail {
            // If an active file lacks a trailing newline, accept it if it is a complete entry
            // (matches `afd::parse_journal` for manually written test files) and only mark torn
            // if parsing fails.
            match parse_entry_line(trimmed, line_no) {
                Ok(entry) => {
                    if entry.seq > dedup_through_seq {
                        if !counted_bytes {
                            if prev_closed_last_seq.is_some_and(|prev| entry.seq > prev + 1) {
                                stats.skipped_missing_segment = true;
                            }
                            stats.bytes = stats.bytes.saturating_add(file_bytes);
                            counted_bytes = true;
                        }
                        record_stats(stats, &entry);
                        if entry.seq > after_seq {
                            on_entry(entry)?;
                        }
                    }
                }
                Err(_) => {
                    if !counted_bytes {
                        stats.bytes = stats.bytes.saturating_add(file_bytes);
                        counted_bytes = true;
                    }
                    stats.torn = true;
                }
            }
            break;
        }
        let entry = parse_entry_line(trimmed, line_no).map_err(|msg| map_parse(path, msg))?;
        if entry.seq <= dedup_through_seq {
            continue;
        }
        if !counted_bytes {
            if prev_closed_last_seq.is_some_and(|prev| entry.seq > prev + 1) {
                stats.skipped_missing_segment = true;
            }
            stats.bytes = stats.bytes.saturating_add(file_bytes);
            counted_bytes = true;
        }
        record_stats(stats, &entry);
        if entry.seq > after_seq {
            on_entry(entry)?;
        }
    }
    if !counted_bytes && dedup_through_seq == 0 {
        stats.bytes = stats.bytes.saturating_add(file_bytes);
    }
    Ok(())
}

fn record_stats(stats: &mut StreamStats, entry: &JournalEntry) {
    stats.entries += 1;
    stats.first_seq = Some(stats.first_seq.map_or(entry.seq, |f| f.min(entry.seq)));
    stats.last_seq = stats.last_seq.max(entry.seq);
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&entry.timestamp) {
        let ts = dt.timestamp_millis();
        stats.earliest_timestamp_ms =
            Some(stats.earliest_timestamp_ms.map_or(ts, |cur| cur.min(ts)));
    }
}

/// Read journal entries within `range` across closed and active segments.
pub(crate) fn read_range(
    layout: &Layout,
    range: JournalRange,
) -> Result<Vec<JournalEntry>, String> {
    let after = range.from.map_or(0, |from| from.saturating_sub(1));
    let mut entries = Vec::new();
    stream_entries_after(
        layout,
        after,
        |entry| {
            if range.contains(entry.seq) {
                entries.push(entry);
            }
            Ok::<(), String>(())
        },
        |path, error| format!("{}: {error}", path.display()),
        |path, msg| format!("{}: {msg}", path.display()),
    )?;
    Ok(entries)
}

/// Collect the full ancestor directory chain from `dir` up through `stop_at` (inclusive) so a
/// first sync (or retry after a prior parent-sync failure) syncs every directory entry along the
/// path.
fn ancestor_dirs_up_to(dir: &Path, stop_at: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut cur = dir;
    loop {
        dirs.push(cur.to_path_buf());
        if cur == stop_at {
            break;
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        cur = parent;
    }
    dirs
}

/// Write a per-space pending marker `state/spaces/<space>/pending/<seq:020>`, returning the
/// marker path and its parent `pending/` directory.
pub(crate) fn write_pending_marker(
    layout: &Layout,
    space: &SpaceId,
    seq: u64,
) -> io::Result<(PathBuf, PathBuf)> {
    let dir = layout.space_pending_dir(space);
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{seq:020}"));
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)?;
    Ok((path, dir))
}

/// Parse a pending marker filename `<20 digits>` into its journal `seq`.
pub(crate) fn parse_pending_name(name: &str) -> Option<u64> {
    if name.len() != 20 || !name.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    name.parse::<u64>().ok().filter(|seq| *seq >= 1)
}

/// Whether `space` has any per-space pending marker file on disk.
pub(crate) fn has_space_pending(layout: &Layout, space: &SpaceId) -> bool {
    let dir = layout.space_pending_dir(space);
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .and_then(parse_pending_name)
            .is_some()
    })
}

/// Whether ANY space under `state/spaces/` has a pending marker file.
pub(crate) fn any_space_pending(layout: &Layout) -> bool {
    let Ok(spaces) = fs::read_dir(layout.space_states_dir()) else {
        return false;
    };
    for entry in spaces.flatten() {
        let dir = entry.path().join("pending");
        let Ok(markers) = fs::read_dir(dir) else {
            continue;
        };
        if markers.flatten().any(|m| {
            m.file_name()
                .to_str()
                .and_then(parse_pending_name)
                .is_some()
        }) {
            return true;
        }
    }
    false
}

/// Remove every pending marker for `space` with `seq <= through_seq`.
pub(crate) fn clear_pending_through(
    layout: &Layout,
    space: &SpaceId,
    through_seq: u64,
) -> io::Result<()> {
    let dir = layout.space_pending_dir(space);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        if let Some(seq) = entry.file_name().to_str().and_then(parse_pending_name)
            && seq <= through_seq
        {
            match fs::remove_file(entry.path()) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(())
}

/// Minimum journal `seq` that still has an unprojected pending marker across all spaces on disk.
/// Returns `Ok(Some(0))` if the legacy `state/projection.pending` file exists (blocking all
/// pruning). Propagates non-`NotFound` I/O errors so callers suspend pruning rather than assuming
/// no markers exist.
pub(crate) fn min_unprojected_seq(layout: &Layout) -> io::Result<Option<u64>> {
    match fs::metadata(layout.pending_marker()) {
        Ok(_) => return Ok(Some(0)),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let spaces = match fs::read_dir(layout.space_states_dir()) {
        Ok(spaces) => spaces,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut min_seq: Option<u64> = None;
    for entry in spaces {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let dir = entry.path().join("pending");
        let markers = match fs::read_dir(dir) {
            Ok(markers) => markers,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for marker in markers {
            let marker = marker?;
            if let Some(seq) = marker.file_name().to_str().and_then(parse_pending_name) {
                min_seq = Some(min_seq.map_or(seq, |cur| cur.min(seq)));
            }
        }
    }
    Ok(min_seq)
}

#[cfg(test)]
type SyncDirHook = Box<dyn FnMut(&Path) -> Option<io::Result<()>>>;

#[cfg(test)]
std::thread_local! {
    static SYNC_DIR_HOOK: std::cell::RefCell<Option<SyncDirHook>> =
        const { std::cell::RefCell::new(None) };
}

pub(crate) fn sync_dir(path: &Path) -> io::Result<()> {
    #[cfg(test)]
    {
        let injected = SYNC_DIR_HOOK.with(|cell| {
            let mut slot = cell.borrow_mut();
            slot.as_mut().and_then(|hook| hook(path))
        });
        if let Some(result) = injected {
            return result;
        }
    }
    #[cfg(unix)]
    {
        File::open(path)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

struct PendingWrite {
    record: JournalRecord,
    pending_space: Option<SpaceId>,
    done: Arc<Mutex<Option<Result<JournalEntry, String>>>>,
}

#[derive(Default)]
struct GroupState {
    queue: VecDeque<PendingWrite>,
    flushing: bool,
}

/// Ensures `flushing` is cleared and waiting followers are notified even if a leader panics.
struct LeaderGuard<'a> {
    journal: &'a SegmentedJournal,
    batch: Option<Vec<PendingWrite>>,
}

impl Drop for LeaderGuard<'_> {
    fn drop(&mut self) {
        if let Some(batch) = self.batch.take() {
            for item in batch {
                let mut slot = item
                    .done
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if slot.is_none() {
                    *slot = Some(Err("journal group-commit leader panicked".to_owned()));
                }
            }
        }
        let mut guard = self
            .journal
            .group
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.flushing = false;
        self.journal.cv.notify_all();
    }
}

/// Segmented, retention-bounded, group-committed journal writer and reader.
pub(crate) struct SegmentedJournal {
    layout: Layout,
    config: JournalConfig,
    clock: Option<Arc<dyn Clock>>,
    group: Mutex<GroupState>,
    cv: Condvar,
    sync_count: AtomicU64,
    /// Pending directories whose full ancestor chain up to `state/` has been synced at least once
    /// in this process; any directory absent from this set syncs its full ancestor chain so a
    /// failed parent sync is always retried before acknowledging an append.
    synced_pending_ancestors: Mutex<BTreeSet<PathBuf>>,
}

impl SegmentedJournal {
    pub(crate) fn new(
        layout: Layout,
        config: JournalConfig,
        clock: Option<Arc<dyn Clock>>,
    ) -> Self {
        Self {
            layout,
            config,
            clock,
            group: Mutex::new(GroupState::default()),
            cv: Condvar::new(),
            sync_count: AtomicU64::new(0),
            synced_pending_ancestors: Mutex::new(BTreeSet::new()),
        }
    }

    /// Number of `sync_data` calls performed by this journal instance (for tests).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn sync_count(&self) -> u64 {
        self.sync_count.load(Ordering::Relaxed)
    }

    /// Append `record`, creating a per-space pending marker before writing if `pending_space` is
    /// `Some`. Holds `state/lock` only for the journal write/sync/rotation — never for projection.
    pub(crate) fn append_blocking(
        &self,
        record: JournalRecord,
        pending_space: Option<SpaceId>,
    ) -> Result<JournalEntry, String> {
        let done: Arc<Mutex<Option<Result<JournalEntry, String>>>> = Arc::new(Mutex::new(None));
        let item = PendingWrite {
            record,
            pending_space,
            done: Arc::clone(&done),
        };
        if self.config.sync != JournalSync::Group {
            self.flush_batch(std::slice::from_ref(&item));
            return done
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
                .unwrap_or_else(|| Err("journal write completed without result".to_owned()));
        }

        // Leader-follower group commit: coalesce concurrent writers into one lock acquisition,
        // one write_all, and one sync_data per batch.
        let mut guard = self
            .group
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.queue.push_back(item);
        loop {
            if let Some(result) = done
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                return result;
            }
            if !guard.flushing {
                guard.flushing = true;
                let mut batch = Vec::with_capacity(guard.queue.len().min(MAX_GROUP_BATCH));
                while batch.len() < MAX_GROUP_BATCH {
                    match guard.queue.pop_front() {
                        Some(next) => batch.push(next),
                        None => break,
                    }
                }
                drop(guard);
                let mut leader = LeaderGuard {
                    journal: self,
                    batch: Some(batch),
                };
                if let Some(items) = leader.batch.as_deref()
                    && !items.is_empty()
                {
                    self.flush_batch(items);
                }
                leader.batch = None;
                drop(leader);
                guard = self
                    .group
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            } else {
                guard = self
                    .cv
                    .wait(guard)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
    }

    /// Async wrapper around [`Self::append_blocking`] running on `store_blocking`.
    pub(crate) async fn append_with_marker(
        self: &Arc<Self>,
        record: JournalRecord,
        pending_space: Option<SpaceId>,
    ) -> Result<JournalEntry, String> {
        let this = Arc::clone(self);
        crate::store::store_blocking(move || this.append_blocking(record, pending_space))
            .await
            .map_err(|error| format!("The journal append did not finish: {error}"))?
    }

    fn flush_batch(&self, batch: &[PendingWrite]) {
        let outcome = self.flush_batch_locked(batch);
        match outcome {
            Ok(entries) => {
                for (item, entry) in batch.iter().zip(entries) {
                    *item
                        .done
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Ok(entry));
                }
            }
            Err(error) => {
                for item in batch {
                    *item
                        .done
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(Err(error.clone()));
                }
            }
        }
    }

    fn flush_batch_locked(&self, batch: &[PendingWrite]) -> Result<Vec<JournalEntry>, String> {
        let _lock = take_lock(&self.layout, self.config.lock_timeout_ms)
            .map_err(|error| error.to_string())?;

        let active_path = self.layout.journal_file();
        if let Some(parent) = active_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("the journal directory cannot be created: {error}"))?;
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options
            .open(&active_path)
            .map_err(|error| format!("the journal cannot be opened: {error}"))?;

        let file_len = file
            .metadata()
            .map_err(|error| format!("the journal metadata cannot be read: {error}"))?
            .len();
        let tail = scan_active_tail(&mut file, file_len)?;
        if let Some(truncate_to) = tail.truncate_to {
            file.set_len(truncate_to)
                .map_err(|error| format!("the journal's torn line cannot be trimmed: {error}"))?;
        }

        let mut next_seq = match tail.last_seq {
            Some(seq) => seq,
            None => latest_closed_segment(&self.layout)
                .map_err(|error| format!("the journal segments cannot be read: {error}"))?
                .map_or(0, |seg| seg.last_seq),
        };

        let mut entries = Vec::with_capacity(batch.len());
        let mut created_markers: Vec<(u64, PathBuf)> = Vec::new();
        let mut touched_pending_dirs: BTreeSet<PathBuf> = BTreeSet::new();
        let mut buf = Vec::new();
        if tail.needs_leading_newline {
            buf.push(b'\n');
        }

        for item in batch {
            next_seq = next_seq
                .checked_add(1)
                .filter(|seq| *seq <= MAX_SAFE_INTEGER)
                .ok_or_else(|| "journal sequence overflow".to_owned())?;
            if let Some(space) = &item.pending_space {
                match write_pending_marker(&self.layout, space, next_seq) {
                    Ok((marker, pending_dir)) => {
                        touched_pending_dirs.insert(pending_dir);
                        created_markers.push((next_seq, marker));
                    }
                    Err(error) => {
                        for (_, path) in &created_markers {
                            let _ = fs::remove_file(path);
                        }
                        return Err(format!(
                            "the pending projection marker cannot be written: {error}"
                        ));
                    }
                }
            }
            let entry = item.record.clone().into_entry(next_seq);
            let line = serialize_journal_entry(&entry);
            buf.extend_from_slice(line.as_bytes());
            buf.push(b'\n');
            entries.push(entry);
        }

        if self.config.sync != JournalSync::None {
            let state_dir = self.layout.state_dir();
            for pending_dir in &touched_pending_dirs {
                let ancestors_synced = self
                    .synced_pending_ancestors
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .contains(pending_dir);
                let to_sync = if ancestors_synced {
                    vec![pending_dir.clone()]
                } else {
                    ancestor_dirs_up_to(pending_dir, &state_dir)
                };
                for dir in &to_sync {
                    if let Err(error) = sync_dir(dir) {
                        for (_, path) in &created_markers {
                            let _ = fs::remove_file(path);
                        }
                        return Err(format!(
                            "the pending projection directory {} cannot be synced: {error}",
                            dir.display()
                        ));
                    }
                }
                if !ancestors_synced {
                    self.synced_pending_ancestors
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .insert(pending_dir.clone());
                }
            }
        }

        let write_res = (|| -> io::Result<()> {
            file.seek(SeekFrom::Start(tail.write_offset))?;
            file.write_all(&buf)?;
            if self.config.sync != JournalSync::None {
                file.sync_data()?;
                self.sync_count.fetch_add(1, Ordering::Relaxed);
                if let Some(parent) = active_path.parent() {
                    sync_dir(parent)?;
                }
            }
            Ok(())
        })();

        if let Err(error) = write_res {
            // Never truncate complete lines that already reached the file (a lock-free projector
            // could already have observed them, and D224 permits at-least-once retries): trim only
            // an incomplete torn tail and remove pending markers strictly above the highest
            // complete entry left on disk so `seq` is never reused.
            let persisted_last_seq = file
                .metadata()
                .ok()
                .and_then(|meta| scan_active_tail(&mut file, meta.len()).ok())
                .map(|after_scan| {
                    if let Some(truncate_to) = after_scan.truncate_to {
                        let _ = file.set_len(truncate_to);
                    }
                    after_scan.last_seq.unwrap_or(0)
                });
            if let Some(persisted) = persisted_last_seq {
                for (seq, path) in &created_markers {
                    if *seq > persisted {
                        let _ = fs::remove_file(path);
                    }
                }
            }
            return Err(format!("the journal cannot be written: {error}"));
        }

        let new_len = tail.write_offset.saturating_add(buf.len() as u64);
        if new_len >= self.config.segment_bytes {
            let first_seq = if tail.write_offset == 0 {
                entries.first().map(|e| e.seq)
            } else {
                scan_first_seq(&mut file).ok().flatten()
            };
            let last_seq = entries.last().map(|e| e.seq);
            // Close the active file handle before renaming (required on Windows).
            drop(file);
            if let (Some(first_seq), Some(last_seq)) = (first_seq, last_seq) {
                self.rotate_active(&active_path, first_seq, last_seq);
            }
        }

        Ok(entries)
    }

    fn rotate_active(&self, active_path: &Path, first_seq: u64, last_seq: u64) {
        let dir = self.layout.journal_segments_dir();
        if let Err(error) = fs::create_dir_all(&dir) {
            tracing::warn!(
                "journal: could not create segment directory {}: {error}",
                dir.display()
            );
            return;
        }
        let target = dir.join(segment_filename(first_seq, last_seq));
        if let Err(error) = fs::rename(active_path, &target) {
            tracing::warn!(
                "journal: could not rotate {} to {}: {error}",
                active_path.display(),
                target.display()
            );
            return;
        }
        let _ = sync_dir(&dir);
        if let Some(parent) = active_path.parent() {
            let _ = sync_dir(parent);
        }
        self.prune_closed_segments();
    }

    fn prune_closed_segments(&self) {
        let Ok(segments) = closed_segments(&self.layout) else {
            return;
        };
        // Always retain the newest closed segment as the sequence anchor when the active file is
        // empty right after rotation, so `next_seq` never resets to 1.
        if segments.len() <= 1 {
            return;
        }
        let newest_last_seq = segments.last().map_or(0, |seg| seg.last_seq);
        let floor = match min_unprojected_seq(&self.layout) {
            Ok(floor) => floor,
            Err(error) => {
                tracing::warn!(
                    "journal: could not inspect pending markers; suspending pruning: {error}"
                );
                return;
            }
        };
        if floor == Some(0) {
            // Legacy state/projection.pending exists: preserve every closed segment until caught up.
            return;
        }
        let is_protected = |seg: &SegmentInfo| {
            seg.last_seq >= newest_last_seq || floor.is_some_and(|min_seq| seg.last_seq >= min_seq)
        };

        // Prune only a contiguous oldest prefix for both count and age retention so the retained
        // journal never develops a middle gap.
        let mut remaining: Vec<SegmentInfo> = Vec::with_capacity(segments.len());
        let max_segments = usize::try_from(self.config.max_segments).unwrap_or(usize::MAX);
        let excess = if max_segments > 0 {
            segments.len().saturating_sub(max_segments)
        } else {
            0
        };
        let mut removed_for_count = 0usize;
        let mut stopped_count = false;
        for seg in segments {
            if !stopped_count && removed_for_count < excess {
                if is_protected(&seg) {
                    stopped_count = true;
                } else {
                    match fs::remove_file(&seg.path) {
                        Ok(()) => {
                            removed_for_count += 1;
                            continue;
                        }
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            removed_for_count += 1;
                            continue;
                        }
                        Err(error) => {
                            tracing::warn!(
                                "journal: could not prune segment {}: {error}",
                                seg.path.display()
                            );
                            stopped_count = true;
                        }
                    }
                }
            }
            remaining.push(seg);
        }

        if self.config.max_age_days > 0 {
            let now_ms = self.clock.as_ref().map_or_else(
                || chrono::Utc::now().timestamp_millis(),
                |clock| clock.now(),
            );
            let cutoff_ms = now_ms.saturating_sub(
                i64::try_from(self.config.max_age_days)
                    .unwrap_or(i64::MAX)
                    .saturating_mul(86_400_000),
            );
            for seg in remaining {
                if is_protected(&seg)
                    || !segment_last_timestamp_ms(&seg.path).is_some_and(|ts| ts < cutoff_ms)
                {
                    break;
                }
                if let Err(error) = fs::remove_file(&seg.path)
                    && error.kind() != ErrorKind::NotFound
                {
                    tracing::warn!(
                        "journal: could not prune expired segment {}: {error}",
                        seg.path.display()
                    );
                    break;
                }
            }
        }
        let _ = sync_dir(&self.layout.journal_segments_dir());
    }
}

/// A segmented [`JournalSink`] bound to a workspace's `state/` layout and `[journal]`
/// configuration (D230). Appends share `state/lock`, continue monotonic sequences across closed
/// segments, rotate/prune per `[journal]`, and reads stream across closed segments plus the active
/// `state/journal.jsonl`.
#[derive(Clone)]
pub struct WorkspaceJournalSink {
    path: PathBuf,
    inner: Arc<SegmentedJournal>,
}

impl WorkspaceJournalSink {
    pub(crate) fn new(layout: Layout, config: JournalConfig) -> Self {
        let path = layout.journal_file();
        Self {
            path,
            inner: Arc::new(SegmentedJournal::new(layout, config, None)),
        }
    }

    /// Path of the active journal file (`state/journal.jsonl`).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Acquire the workspace journal lock (`state/lock`), waiting up to `journal.lock_timeout_ms`.
    ///
    /// # Errors
    /// Returns [`JournalLockError`] if the lock times out or cannot be opened.
    pub fn lock(&self) -> Result<JournalFileLock, JournalLockError> {
        shared_sink(&self.inner.layout, self.inner.config.lock_timeout_ms).lock()
    }
}

#[async_trait]
impl JournalSink for WorkspaceJournalSink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, String> {
        self.inner.append_with_marker(record, None).await
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, String> {
        self.inner.read(range).await
    }
}

#[async_trait]
impl JournalSink for SegmentedJournal {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, String> {
        let layout = self.layout.clone();
        let config = self.config.clone();
        let clock = self.clock.clone();
        // Direct trait callers without Arc<Self> go through a synchronous single flush; Host
        // always routes through `ProjectingSink` -> `Arc<SegmentedJournal>::append_with_marker`.
        tokio::task::spawn_blocking(move || {
            let sink = SegmentedJournal::new(layout, config, clock);
            sink.append_blocking(record, None)
        })
        .await
        .map_err(|error| format!("The journal append did not finish: {error}"))?
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, String> {
        let layout = self.layout.clone();
        tokio::task::spawn_blocking(move || read_range(&layout, range))
            .await
            .map_err(|error| format!("The journal read did not finish: {error}"))?
    }
}

#[cfg(test)]
#[path = "journal_tests.rs"]
mod tests;

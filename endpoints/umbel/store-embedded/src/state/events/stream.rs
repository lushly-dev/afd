//! One space's event stream, `state/spaces/<space>/events.jsonl`: JSON Lines, appended under the
//! space's projection lock, read without it (moved from the host's `src/events/stream.rs`). The
//! host's [`Projection`] reads every event line; this module keeps the lines, their order and
//! their index.
//!
//! A line counts only when its newline is there. A reader skips a last line without one (an
//! append in flight, or a crash mid-append); the next locked append cuts it off.
//!
//! Beside it, `events.idx` is a sparse index of the stream (D209, the `index` module): a record
//! for every `STRIDE`th event, naming the byte offset of its line. Writers keep it under the
//! lock: opening for append checks its last record against the stream, cuts a torn record, drops
//! records past the stream and fills a gap by reading forward from the last good record (a
//! missing index is built there, once); an append writes a record after its event's line, so no
//! record points at a line that is not there yet; and a failed index write never fails the
//! append. Readers never write it: each record they use is checked against the stream they opened
//! (the line at that offset is that event), and a missing, short or disagreeing index means the
//! linear scan.

use super::LogError as EventsError;
use super::index::{
    HEADER_LEN, IndexWriter, RECORD_LEN, STRIDE, header, index_path, line_is, read_record,
    record_bytes,
};
use super::journal::sync_dir;
use super::vis::{VisWriter, vis_path};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use umbel_store::state::{
    EventTail as Tail, EventView, LineError, Projection, ReadableCount, ReadableRange, ReadableScan,
};

/// How many bytes each step of the backward scan reads.
const CHUNK: u64 = 8192;

/// Whether a reader may read an event.
pub(crate) type Admits<'a> = &'a dyn Fn(&dyn EventView) -> bool;

struct Scan {
    /// The length of the file up to and including its last newline.
    complete_len: u64,
    /// The last non-blank complete line.
    last_line: Option<Vec<u8>>,
}

fn rfind_newline(file: &mut File, before: u64) -> std::io::Result<Option<u64>> {
    let mut position = before;
    while position > 0 {
        let from = position.saturating_sub(CHUNK);
        let mut chunk = vec![0u8; usize::try_from(position - from).unwrap_or(CHUNK as usize)];
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(&mut chunk)?;
        if let Some(index) = chunk.iter().rposition(|byte| *byte == b'\n') {
            return Ok(Some(from + index as u64));
        }
        position = from;
    }
    Ok(None)
}

fn scan(file: &mut File) -> std::io::Result<Scan> {
    let length = file.metadata()?.len();
    let Some(last_newline) = rfind_newline(file, length)? else {
        return Ok(Scan {
            complete_len: 0,
            last_line: None,
        });
    };
    let complete_len = last_newline + 1;
    let mut end = last_newline;
    loop {
        let start = rfind_newline(file, end)?.map_or(0, |newline| newline + 1);
        let mut line = vec![0u8; usize::try_from(end - start).unwrap_or(0)];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut line)?;
        if !line.iter().all(u8::is_ascii_whitespace) {
            return Ok(Scan {
                complete_len,
                last_line: Some(line),
            });
        }
        if start == 0 {
            return Ok(Scan {
                complete_len,
                last_line: None,
            });
        }
        end = start - 1;
    }
}

fn tail_of(path: &Path, scan: &Scan) -> Result<Tail, EventsError> {
    let Some(line) = &scan.last_line else {
        return Ok(Tail::default());
    };
    let value: Value = serde_json::from_slice(line).map_err(|error| {
        EventsError::damaged(path, format!("its last line is not JSON: {error}"))
    })?;
    let number = |name: &str| value.get(name).and_then(Value::as_u64);
    match (number("seq"), number("journalSeq")) {
        (Some(seq), Some(journal_seq)) => Ok(Tail { seq, journal_seq }),
        _ => Err(EventsError::damaged(
            path,
            "its last line is not an event (no seq and journalSeq)",
        )),
    }
}

/// The last complete event of the stream at `path`, without changing the file. A missing stream
/// is empty.
pub(crate) fn tail(path: &Path) -> Result<Tail, EventsError> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Tail::default()),
        Err(error) => return Err(EventsError::io(path, error)),
    };
    let scan = scan(&mut file).map_err(|error| EventsError::io(path, error))?;
    tail_of(path, &scan)
}

// ── Appending ───────────────────────────────────────────────────────────────────────────────────

/// An open stream, ready to append: its torn tail cut off, its last event read, its index brought
/// up to date. Take the space's projection lock first.
pub(crate) struct StreamWriter {
    path: PathBuf,
    file: File,
    tail: Tail,
    /// The file's length: where the next line starts.
    len: u64,
    /// `None` when the index could not be opened or written; the next open repairs it.
    index: Option<IndexWriter>,
    /// `None` when the visibility index is disabled or failed; the next open repairs it.
    vis: Option<VisWriter>,
}

impl StreamWriter {
    /// Open (creating when missing) the stream at `path`, cutting off a torn last line.
    #[cfg(test)]
    pub(crate) fn open(path: &Path) -> Result<Self, EventsError> {
        Self::open_with(path, None)
    }

    /// Open (creating when missing) the stream at `path`, cutting off a torn last line and
    /// bringing both `events.idx` and (when `projection` is given) `events.vis.sqlite3` up to date.
    pub(crate) fn open_with(
        path: &Path,
        projection: Option<&dyn Projection>,
    ) -> Result<Self, EventsError> {
        let io = |error: std::io::Error| EventsError::io(path, error);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path)
            .map_err(io)?;
        let scan = scan(&mut file).map_err(io)?;
        let tail = tail_of(path, &scan)?;
        if file.metadata().map_err(io)?.len() > scan.complete_len {
            file.set_len(scan.complete_len).map_err(io)?;
        }
        let index = IndexWriter::open(path, &mut file, scan.complete_len, tail.seq)
            .inspect_err(|error| {
                tracing::warn!(
                    "{}: the event index cannot be kept ({error}); reads scan the stream until the next append repairs it",
                    index_path(path).display()
                );
            })
            .ok();
        let vis = projection.and_then(|proj| {
            VisWriter::open(path, &mut file, scan.complete_len, tail.seq, proj)
                .inspect_err(|error| {
                    tracing::warn!(
                        "{}: the event visibility index cannot be kept ({error}); reads fall back to the stream until the next append repairs it",
                        vis_path(path).display()
                    );
                })
                .ok()
        });
        file.seek(SeekFrom::End(0)).map_err(io)?;
        Ok(Self {
            path: path.to_path_buf(),
            file,
            tail,
            len: scan.complete_len,
            index,
            vis,
        })
    }

    /// The last event in the stream.
    pub(crate) fn tail(&self) -> Tail {
        self.tail
    }

    /// Flush buffered event writes (and on Unix, the parent directory entry) to disk before
    /// clearing pending markers.
    pub(crate) fn sync_data(&self) -> Result<(), EventsError> {
        self.file
            .sync_data()
            .map_err(|error| EventsError::io(&self.path, error))?;
        if let Some(parent) = self.path.parent() {
            sync_dir(parent).map_err(|error| EventsError::io(parent, error))?;
        }
        Ok(())
    }

    /// Commit any buffered visibility-index entries for lines appended through this writer.
    /// Failures are logged and never fail the append (matching `events.idx`, D209).
    pub(crate) fn flush_vis(&mut self) {
        if let Some(vis) = &mut self.vis
            && let Err(error) = vis.flush()
        {
            tracing::warn!(
                "{}: the event visibility index cannot be kept ({error}); reads fall back to the stream until the next append repairs it",
                vis_path(&self.path).display()
            );
            self.vis = None;
        }
    }

    /// Append event `seq` (which must be `tail().seq + 1`), projecting journal entry
    /// `journal_seq`, as `line`.
    #[cfg(test)]
    pub(crate) fn append(
        &mut self,
        seq: u64,
        journal_seq: u64,
        line: &str,
    ) -> Result<(), EventsError> {
        self.append_with(seq, journal_seq, line, None)
    }

    /// Append event `seq`, recording its `access` tokens in the derived visibility index when open.
    pub(crate) fn append_with(
        &mut self,
        seq: u64,
        journal_seq: u64,
        line: &str,
        access: Option<&[String]>,
    ) -> Result<(), EventsError> {
        if line.contains('\n') {
            return Err(EventsError::damaged(
                &self.path,
                format!("event {seq}'s line holds a newline"),
            ));
        }
        let mut line = line.to_owned();
        line.push('\n');
        self.file
            .write_all(line.as_bytes())
            .map_err(|error| EventsError::io(&self.path, error))?;
        let offset = self.len;
        self.len += line.len() as u64;
        self.tail = Tail { seq, journal_seq };
        if seq.is_multiple_of(STRIDE)
            && let Some(index) = &mut self.index
            && index.records + 1 == seq / STRIDE
        {
            match index.file.write_all(&record_bytes(seq, offset)) {
                Ok(()) => index.records += 1,
                Err(error) => {
                    tracing::warn!(
                        "{}: the event index cannot be kept ({error}); reads scan the stream until the next append repairs it",
                        index_path(&self.path).display()
                    );
                    self.index = None;
                }
            }
        }
        if let Some(vis) = &mut self.vis
            && let Err(error) = vis.push(seq, offset, self.len, access)
        {
            tracing::warn!(
                "{}: the event visibility index cannot be kept ({error}); reads fall back to the stream until the next append repairs it",
                vis_path(&self.path).display()
            );
            self.vis = None;
        }
        Ok(())
    }
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────

/// A stream open for reading, with its index when it has a usable one.
struct Stream<'a> {
    projection: &'a dyn Projection,
    path: &'a Path,
    reader: BufReader<File>,
    index: Option<(File, u64)>,
    /// The number of the last line read: its event's `seq` in a well-formed stream.
    number: u64,
    line: Vec<u8>,
    lines_read: Option<&'a AtomicU64>,
}

/// Why an indexed read stopped: an index record it relied on did not name its line (read the
/// stream from the start instead), or the stream itself failed.
enum Miss {
    Index,
    Events(EventsError),
}

impl From<EventsError> for Miss {
    fn from(error: EventsError) -> Self {
        Self::Events(error)
    }
}

impl<'a> Stream<'a> {
    /// The stream at `path`, or `None` when it does not exist. The index is opened after it, so
    /// each record is checked against this file.
    fn open(
        projection: &'a dyn Projection,
        path: &'a Path,
        lines_read: Option<&'a AtomicU64>,
    ) -> Result<Option<Self>, EventsError> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(EventsError::io(path, error)),
        };
        let index = File::open(index_path(path)).ok().and_then(|mut index| {
            let length = index.metadata().ok()?.len();
            let mut found = [0u8; 16];
            index.read_exact(&mut found).ok()?;
            (found == header()).then(|| (index, length.saturating_sub(HEADER_LEN) / RECORD_LEN))
        });
        Ok(Some(Self {
            projection,
            path,
            reader: BufReader::new(file),
            index,
            number: 0,
            line: Vec::new(),
            lines_read,
        }))
    }

    fn io(&self, error: std::io::Error) -> EventsError {
        EventsError::io(self.path, error)
    }

    /// Whether reading back from event `upto` should use the index: it has one, `upto` is past the
    /// first block, and its records reach the block before `upto`'s. An index that stops well short
    /// (a stream not well formed near the start, or index writes that keep failing) would make each
    /// backward search a pass of its own, so the linear scan, one pass, is used instead.
    fn covers(&self, upto: u64) -> bool {
        upto >= STRIDE
            && self
                .index
                .as_ref()
                .is_some_and(|(_, records)| (records + 1) * STRIDE > upto)
    }

    /// Read from the start.
    fn rewind(&mut self) -> Result<(), EventsError> {
        self.reader
            .seek(SeekFrom::Start(0))
            .map_err(|error| self.io(error))?;
        self.number = 0;
        Ok(())
    }

    /// Read from the start of the index block that holds event `seq` (the last record at or
    /// before it, or the start), returning how many events come before that point.
    fn seek_block(&mut self, seq: u64) -> Result<u64, Miss> {
        let records = self.index.as_ref().map_or(0, |(_, records)| *records);
        let number = (seq / STRIDE).min(records);
        if number == 0 {
            self.rewind()?;
            return Ok(0);
        }
        let first = number * STRIDE;
        let offset = self
            .index
            .as_mut()
            .and_then(|(index, _)| read_record(index, number - 1).ok().flatten())
            .ok_or(Miss::Index)?;
        if !line_is(self.reader.get_mut(), offset, first).unwrap_or(false) {
            tracing::debug!(
                "{}: record {number} does not name its line; reading the stream from the start",
                index_path(self.path).display()
            );
            return Err(Miss::Index);
        }
        self.reader
            .seek(SeekFrom::Start(offset))
            .map_err(|error| self.io(error))?;
        self.number = first - 1;
        Ok(self.number)
    }

    /// The next complete, non-blank line and its number, or `None` at the end or a torn last
    /// line.
    fn next_line(&mut self) -> Result<Option<(u64, &[u8])>, EventsError> {
        loop {
            self.line.clear();
            let read = self
                .reader
                .read_until(b'\n', &mut self.line)
                .map_err(|error| EventsError::io(self.path, error))?;
            if read == 0 || self.line.last() != Some(&b'\n') {
                return Ok(None);
            }
            if self.line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            self.number += 1;
            if let Some(counter) = self.lines_read {
                counter.fetch_add(1, Ordering::Relaxed);
            }
            return Ok(Some((self.number, &self.line)));
        }
    }
}

/// Up to `limit` events after event `after`, none past `head`, in order. Complete lines only.
/// Starts at the index record at or before event `after + 1`, so a read near the end costs at
/// most `STRIDE` skipped lines and the events it returns.
pub(crate) fn read_after(
    projection: &dyn Projection,
    path: &Path,
    after: u64,
    limit: usize,
    head: u64,
) -> Result<Vec<Box<dyn EventView>>, EventsError> {
    let Some(mut stream) = Stream::open(projection, path, None)? else {
        return Ok(Vec::new());
    };
    match stream.seek_block(after.saturating_add(1)) {
        Ok(_) => {}
        Err(Miss::Index) => stream.rewind()?,
        Err(Miss::Events(error)) => return Err(error),
    }
    let mut events = Vec::new();
    while let Some((number, line)) = stream.next_line()? {
        if number <= after {
            continue;
        }
        let event = parse_line(projection, path, number, line)?;
        if event.seq() > head || events.len() >= limit {
            break;
        }
        events.push(event);
    }
    Ok(events)
}

/// Read the stream at `path` up to event `head` as one reader, whom `admits` names, after
/// `start`, also finding its last event at or before `mark`. The answer depends only on the events
/// it admits. With the index, the events after `start` are read forward from the record before
/// them, and each "last readable event at or before" is found by reading back one index block at a
/// time until one it admits: the cost is the events read and the distance back to the reader's
/// nearest readable event, not the stream's length. Without a usable index, every event up to
/// `head` is read.
#[cfg(test)]
pub(crate) fn scan_readable(
    projection: &dyn Projection,
    path: &Path,
    range: ReadableRange,
    admits: Admits<'_>,
) -> Result<ReadableScan, EventsError> {
    scan_readable_counted(projection, path, range, admits, None)
}

pub(crate) fn scan_readable_counted(
    projection: &dyn Projection,
    path: &Path,
    range: ReadableRange,
    admits: Admits<'_>,
    lines_read: Option<&AtomicU64>,
) -> Result<ReadableScan, EventsError> {
    let ReadableRange {
        start,
        mark,
        limit,
        head,
    } = range;
    let Some(mut stream) = Stream::open(projection, path, lines_read)? else {
        return Ok(ReadableScan::default());
    };
    if stream.covers(head) {
        match scan_indexed(&mut stream, start, mark, limit, head, admits) {
            Ok(scan) => return Ok(scan),
            Err(Miss::Events(error)) => return Err(error),
            Err(Miss::Index) => stream.rewind()?,
        }
    }
    Ok(scan_linear(&mut stream, start, mark, limit, head, admits)?.0)
}

/// The `seq` of the last event of the stream at `path` at or before `upto` that the reader `admits`
/// names can read (0 when there is none): `event-ack`'s previous position. With the index it is
/// read back one block at a time from `upto`; without a usable one, every event up to `upto`.
#[cfg(test)]
pub(crate) fn last_readable_at(
    projection: &dyn Projection,
    path: &Path,
    upto: u64,
    admits: Admits<'_>,
) -> Result<u64, EventsError> {
    last_readable_at_counted(projection, path, upto, admits, None)
}

pub(crate) fn last_readable_at_counted(
    projection: &dyn Projection,
    path: &Path,
    upto: u64,
    admits: Admits<'_>,
    lines_read: Option<&AtomicU64>,
) -> Result<u64, EventsError> {
    let Some(mut stream) = Stream::open(projection, path, lines_read)? else {
        return Ok(0);
    };
    if stream.covers(upto) {
        match last_readable(&mut stream, upto, 0, admits) {
            Ok(found) => return Ok(found.unwrap_or(0)),
            Err(Miss::Events(error)) => return Err(error),
            Err(Miss::Index) => stream.rewind()?,
        }
    }
    Ok(scan_linear(&mut stream, 0, upto, 0, upto, admits)?.0.marked)
}

/// How many events of the stream at `path` the reader `admits` names can read, up to event
/// `head`, and the last of them. Fallback when `events.vis.sqlite3` is absent or behind.
#[cfg(test)]
pub(crate) fn count_readable(
    projection: &dyn Projection,
    path: &Path,
    head: u64,
    admits: Admits<'_>,
) -> Result<ReadableCount, EventsError> {
    count_readable_counted(projection, path, head, admits, None)
}

pub(crate) fn count_readable_counted(
    projection: &dyn Projection,
    path: &Path,
    head: u64,
    admits: Admits<'_>,
    lines_read: Option<&AtomicU64>,
) -> Result<ReadableCount, EventsError> {
    let Some(mut stream) = Stream::open(projection, path, lines_read)? else {
        return Ok(ReadableCount::default());
    };
    let (scan, count) = scan_linear(&mut stream, 0, 0, 0, head, admits)?;
    Ok(ReadableCount {
        count,
        head: scan.head,
    })
}

/// Every event up to `head`, from the start: the scan and the count of events read.
fn scan_linear(
    stream: &mut Stream<'_>,
    start: u64,
    mark: u64,
    limit: usize,
    head: u64,
    admits: Admits<'_>,
) -> Result<(ReadableScan, u64), EventsError> {
    let (projection, path) = (stream.projection, stream.path);
    let mut scan = ReadableScan::default();
    let mut count = 0u64;
    let mut base = 0u64;
    while let Some((number, line)) = stream.next_line()? {
        let event = parse_line(projection, path, number, line)?;
        if event.seq() > head {
            break;
        }
        if !admits(event.as_ref()) {
            continue;
        }
        count += 1;
        let seq = event.seq();
        scan.head = seq;
        if seq <= mark {
            scan.marked = seq;
        }
        if seq <= start {
            base = seq;
        } else if scan.events.len() < limit {
            scan.events.push(event);
        }
    }
    scan.cursor = scan.events.last().map_or(base, |event| event.seq());
    Ok((scan, count))
}

/// The `seq` of the last event in `(floor, upto]` that `admits` names, read back one index block
/// at a time.
fn last_readable(
    stream: &mut Stream<'_>,
    upto: u64,
    floor: u64,
    admits: Admits<'_>,
) -> Result<Option<u64>, Miss> {
    let (projection, path) = (stream.projection, stream.path);
    let mut upto = upto;
    while upto > floor {
        let before = stream.seek_block(upto)?;
        let mut found = None;
        while let Some((number, line)) = stream.next_line()? {
            if number > upto {
                break;
            }
            if number <= floor {
                continue;
            }
            let event = parse_line(projection, path, number, line)?;
            if admits(event.as_ref()) {
                found = Some(event.seq());
            }
        }
        if found.is_some() {
            return Ok(found);
        }
        upto = before;
    }
    Ok(None)
}

/// [`scan_readable`] with the index: the same answer as [`scan_linear`] in a well-formed stream.
fn scan_indexed(
    stream: &mut Stream<'_>,
    start: u64,
    mark: u64,
    limit: usize,
    head: u64,
    admits: Admits<'_>,
) -> Result<ReadableScan, Miss> {
    let (projection, path) = (stream.projection, stream.path);
    let mut scan = ReadableScan::default();
    // Forward from the block before `start + 1`: every event in `(start, end]` is read; `full`
    // when the page filled before `head`, so readable events may follow `end`. A page of 0
    // (nothing to return) reads nothing forward.
    let (mut end, mut full) = (start, limit == 0);
    if limit > 0 {
        stream.seek_block(start.saturating_add(1))?;
        while let Some((number, line)) = stream.next_line()? {
            if number <= start {
                continue;
            }
            let event = parse_line(projection, path, number, line)?;
            let seq = event.seq();
            if seq > head {
                break;
            }
            if admits(event.as_ref()) {
                if scan.events.len() >= limit {
                    full = true;
                    break;
                }
                scan.events.push(event);
            }
            end = seq;
        }
    }
    let last_read = scan.events.last().map(|event| event.seq());
    // The last readable event at or before `start`, read back only when it is needed.
    let floor = start.min(head);
    let mut base: Option<Option<u64>> = None;
    let base_of = |stream: &mut Stream<'_>, base: &mut Option<Option<u64>>| {
        if let Some(found) = *base {
            return Ok::<_, Miss>(found);
        }
        let found = last_readable(stream, floor, 0, admits)?;
        *base = Some(found);
        Ok(found)
    };
    let after_end = |stream: &mut Stream<'_>, upto: u64| -> Result<Option<u64>, Miss> {
        if full && upto > end {
            last_readable(stream, upto, end, admits)
        } else {
            Ok(None)
        }
    };
    scan.head = match after_end(stream, head)?.or(last_read) {
        Some(seq) => seq,
        None => base_of(stream, &mut base)?.unwrap_or(0),
    };
    scan.cursor = match last_read {
        Some(seq) => seq,
        None => base_of(stream, &mut base)?.unwrap_or(0),
    };
    let m = mark.min(head);
    scan.marked = if m == 0 {
        0
    } else if m > start {
        let found = match after_end(stream, m)? {
            Some(seq) => Some(seq),
            None => scan
                .events
                .iter()
                .rev()
                .map(|event| event.seq())
                .find(|seq| *seq <= m),
        };
        match found {
            Some(seq) => seq,
            None => base_of(stream, &mut base)?.unwrap_or(0),
        }
    } else if m == floor {
        base_of(stream, &mut base)?.unwrap_or(0)
    } else {
        // Below `start`: what is known of the base settles it, else read back from `m`.
        match base {
            Some(Some(seq)) if seq <= m => seq,
            Some(None) => 0,
            _ => last_readable(stream, m, 0, admits)?.unwrap_or(0),
        }
    };
    Ok(scan)
}

/// Line `line_number` of the stream at `path`, read by the host's projection.
pub(super) fn parse_line(
    projection: &dyn Projection,
    path: &Path,
    line_number: u64,
    line: &[u8],
) -> Result<Box<dyn EventView>, EventsError> {
    projection.event(line).map_err(|error| {
        let problem = error.problem();
        let message = match error {
            LineError::Damaged(_) => {
                format!(
                    "{} is damaged: line {line_number} {problem}",
                    path.display()
                )
            }
            _ => format!("{} line {line_number} {problem}", path.display()),
        };
        EventsError::of_line(&error, message)
    })
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;

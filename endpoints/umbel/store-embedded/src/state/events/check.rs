//! `workspace doctor`'s `events.consistent` over the files (moved from the host's
//! `src/doctor.rs`): each stream's numbering and index, and the journal's mutations each found
//! in their space's stream, in O(spaces) memory.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::Path;

use serde::Deserialize;

use super::super::valid_space;
use super::FileEventLog;
use super::index::{IndexChecker, STRIDE};
use super::journal::any_space_pending;

/// Streaming read buffer size (64 KiB).
const STREAM_BUF_BYTES: usize = 64 * 1024;

/// What [`FileEventLog::check_streams`] found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StreamsCheck {
    /// A stream that cannot be read or is out of order: the message, naming the file and line.
    /// Nothing else is checked after one.
    pub failure: Option<String>,
    /// Events in all the streams read.
    pub events: usize,
    /// Spaces whose stream's last line is torn (an append in flight, or a crash in one).
    pub torn: Vec<String>,
    /// Spaces whose index names a line its stream does not hold.
    pub stale_index: Vec<String>,
    /// Journal mutations with no event in their space's stream.
    pub behind: usize,
    /// Whether something is pending projection (a space's mark or the whole-workspace one).
    pub pending: bool,
}

#[derive(Deserialize)]
struct EventSeqHeader {
    seq: u64,
    #[serde(rename = "journalSeq")]
    journal_seq: u64,
}

/// A line without its line ending, or `None` when it is blank.
fn trimmed(mut bytes: &[u8]) -> Option<&[u8]> {
    if bytes.ends_with(b"\n") {
        bytes = &bytes[..bytes.len() - 1];
    }
    if bytes.ends_with(b"\r") {
        bytes = &bytes[..bytes.len() - 1];
    }
    (!bytes.iter().all(u8::is_ascii_whitespace)).then_some(bytes)
}

/// O(1)-memory streaming cursor over one space's `events.jsonl` in ascending `journalSeq` order.
struct SpaceEventCursor {
    reader: Option<BufReader<File>>,
    buf: Vec<u8>,
    current: Option<u64>,
}

impl SpaceEventCursor {
    fn open(path: &Path) -> Self {
        let Ok(file) = File::open(path) else {
            return Self {
                reader: None,
                buf: Vec::new(),
                current: None,
            };
        };
        let mut cursor = Self {
            reader: Some(BufReader::with_capacity(STREAM_BUF_BYTES, file)),
            buf: Vec::with_capacity(4_096),
            current: None,
        };
        cursor.advance();
        cursor
    }

    fn advance(&mut self) {
        let Some(reader) = self.reader.as_mut() else {
            self.current = None;
            return;
        };
        loop {
            self.buf.clear();
            let Ok(read) = reader.read_until(b'\n', &mut self.buf) else {
                self.reader = None;
                self.current = None;
                return;
            };
            if read == 0 {
                self.reader = None;
                self.current = None;
                return;
            }
            let Some(line) = trimmed(&self.buf) else {
                continue;
            };
            if let Ok(header) = serde_json::from_slice::<EventSeqHeader>(line) {
                self.current = Some(header.journal_seq);
                return;
            }
            // Torn final line: end of readable events.
            self.reader = None;
            self.current = None;
            return;
        }
    }

    /// Return true if `journal_seq` appears in this stream (strictly ascending queries).
    fn contains_ascending(&mut self, journal_seq: u64) -> bool {
        while let Some(cur) = self.current {
            if cur < journal_seq {
                self.advance();
            } else {
                return cur == journal_seq;
            }
        }
        false
    }
}

/// One stream's numbering and index: `Err` with the failure, or whether it is torn and whether
/// its index agrees, with its event count.
fn check_stream(path: &Path) -> Result<Option<(bool, bool, usize)>, String> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{} cannot be read: {error}", path.display())),
    };
    let mut reader = BufReader::with_capacity(STREAM_BUF_BYTES, file);
    let mut index_checker = IndexChecker::open(path);
    let (mut expect_seq, mut last_journal) = (1u64, 0u64);
    let (mut offset, mut line_no, mut events, mut torn) = (0u64, 0usize, 0usize, false);
    let mut line_buf = Vec::with_capacity(4_096);
    loop {
        line_buf.clear();
        let read = reader
            .read_until(b'\n', &mut line_buf)
            .map_err(|error| format!("{} cannot be read: {error}", path.display()))?;
        if read == 0 {
            break;
        }
        let at = offset;
        offset += read as u64;
        line_no += 1;
        let terminated = line_buf.last() == Some(&b'\n');
        let Some(line) = trimmed(&line_buf) else {
            continue;
        };
        let Some(header) = serde_json::from_slice::<EventSeqHeader>(line).ok() else {
            // The final segment has no newline after it: an append in flight.
            if !terminated {
                torn = true;
                break;
            }
            return Err(format!("{} line {line_no} is not an event", path.display()));
        };
        if header.seq != expect_seq || header.journal_seq <= last_journal {
            return Err(format!(
                "{} line {line_no}: seq {} (expected {expect_seq}) and journalSeq {} (after {last_journal}) are out of order",
                path.display(),
                header.seq,
                header.journal_seq
            ));
        }
        if header.seq.is_multiple_of(STRIDE) {
            index_checker.check(header.seq, at);
        }
        expect_seq += 1;
        last_journal = header.journal_seq;
        events += 1;
    }
    Ok(Some((torn, index_checker.agrees(), events)))
}

pub(super) fn check_streams(
    log: &FileEventLog,
    spaces: &[String],
    journal_readable: bool,
) -> StreamsCheck {
    let paths = log.paths();
    let mut check = StreamsCheck::default();
    if let Err(error) = umbel_store::blocking::check() {
        check.failure = Some(error.to_string());
        return check;
    }
    if let Some(error) = spaces.iter().find_map(|space| valid_space(space).err()) {
        check.failure = Some(error.to_string());
        return check;
    }
    for space in spaces {
        match check_stream(&paths.events_file(space)) {
            Ok(None) => {}
            Ok(Some((torn, agrees, events))) => {
                if torn {
                    check.torn.push(space.clone());
                }
                if !agrees {
                    check.stale_index.push(space.clone());
                }
                check.events += events;
            }
            Err(failure) => {
                check.failure = Some(failure);
                return check;
            }
        }
    }

    if journal_readable {
        // Streaming merge-join in O(spaces) memory: both the journal and each space's event
        // stream are in strictly ascending `journalSeq` order.
        let mut cursors: BTreeMap<&str, SpaceEventCursor> = spaces
            .iter()
            .map(|space| {
                (
                    space.as_str(),
                    SpaceEventCursor::open(&paths.events_file(space)),
                )
            })
            .collect();
        let mut behind = 0usize;
        if let Err(err) = log.stream_journal(
            0,
            |entry| {
                if let Some(space) = entry.space()
                    && let Some(cursor) = cursors.get_mut(space.as_str())
                    && !cursor.contains_ascending(entry.seq())
                {
                    behind += 1;
                }
                Ok::<(), String>(())
            },
            |path, io_err| format!("{} cannot be read: {io_err}", path.display()),
            |path, msg| format!("{}: {msg}", path.display()),
        ) {
            check.failure = Some(err);
            return check;
        }
        check.behind = behind;
    }
    check.pending = paths.legacy_marker().exists() || any_space_pending(paths);
    check
}

//! A journal sink that appends JSON Lines to a file (the `journal-file` feature).

use async_trait::async_trait;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use super::{
    parse_journal, serialize_journal_entry, JournalEntry, JournalError, JournalRange,
    JournalRecord, JournalSink,
};

/// A [`JournalSink`] that appends one JSON line per entry to a file.
///
/// The file and its directory are created on the first append. An existing file is continued:
/// the next `seq` follows its last entry. Appends from one sink are written in order; do not
/// point two sinks (or two processes) at the same file.
///
/// A last line without a newline is a write that did not finish (a crash mid-append). Reads
/// skip it when it is not a complete entry, and the first append removes it before writing; a
/// complete entry that only lacks its newline is kept and the newline is added. The first
/// append and a `last(1)` read without an upper bound scan backward to the last complete entry.
///
/// The sink uses blocking `std::fs` calls on the calling thread, holding a lock: each append is
/// one small write, but other reads load the whole file. On an async server use
/// `AsyncFileJournalSink` (the `native` feature), which runs them on Tokio's blocking pool. It
/// needs the `journal-file` feature (on by default) and a platform with a file system.
///
/// **Durability.** Each append is one write of a whole line, handed to the operating system before
/// `append` returns: a process that crashes afterwards keeps the entry, and a crash during the
/// write leaves a torn last line that the next append removes. By default the sink does not wait
/// for the device, so a power loss or an OS crash can lose the latest entries.
/// [`Self::with_sync_data`] waits for the data to reach the device after each append
/// (`File::sync_data`, and on Unix the folder of a file the append created), at the cost of that
/// wait on every call. A failed append leaves at most a torn line, which the next append cuts.
///
/// A sink made with `new` caches the last `seq` and allows one writer per file. For several sinks
/// or processes on one file, use `FileJournalSink::shared` (the `journal-file-shared` feature).
///
/// ```rust,no_run
/// use afd::{CommandRegistry, FileJournalSink, JournalRecorder};
/// use std::sync::Arc;
///
/// let registry = CommandRegistry::new();
/// registry.set_journal(JournalRecorder::new(Arc::new(FileJournalSink::new("journal.jsonl"))));
/// ```
#[derive(Debug)]
pub struct FileJournalSink {
    path: PathBuf,
    /// The last `seq` written, once the existing file has been read. Held during each append,
    /// so lines and `seq` values stay in order.
    last_seq: Mutex<Option<u64>>,
    /// Set by `shared`: the lock file and how long an append waits for it.
    #[cfg(feature = "journal-file-shared")]
    pub(super) shared: Option<super::file_shared::SharedMode>,
    /// Wait for each append to reach the device ([`Self::with_sync_data`]).
    pub(super) sync_data: bool,
}

/// How many bytes each step of the backward scan reads.
const CHUNK: u64 = 8192;

#[derive(Default)]
pub(super) struct Tail {
    pub(super) last: Option<JournalEntry>,
    pub(super) truncate_to: Option<u64>,
    pub(super) needs_newline: bool,
}

impl FileJournalSink {
    /// A sink for the file at `path`. Nothing is read or created until the first call.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            last_seq: Mutex::new(None),
            #[cfg(feature = "journal-file-shared")]
            shared: None,
            sync_data: false,
        }
    }

    /// Wait for each append's data to reach the device (`File::sync_data`) before `append`
    /// returns, and on Unix the folder entry of a file the append created, so a power loss or an
    /// OS crash keeps every entry `append` returned (on other platforms, a file created just
    /// before the loss may itself be lost). Folders the first append creates are not synced into
    /// their own parents, so create the folder beforehand when a new one must survive a power
    /// loss too. Default: off.
    pub fn with_sync_data(mut self, sync_data: bool) -> Self {
        self.sync_data = sync_data;
        self
    }

    /// The file this sink writes.
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn describe(&self, error: impl std::fmt::Display) -> String {
        format!("Journal file {}: {error}", self.path.display())
    }

    fn read_range(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        if range.last == Some(1) && range.to.is_none() {
            return Ok(self
                .open_tail()?
                .last
                .into_iter()
                .filter(|entry| range.from.is_none_or(|from| entry.seq >= from))
                .collect());
        }
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(JournalError::Io(self.describe(error))),
        };
        let cut = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        let (complete, tail) = bytes.split_at(cut);
        let complete = std::str::from_utf8(complete)
            .map_err(|error| JournalError::Io(self.describe(error)))?;
        let mut entries = parse_journal(complete).map_err(|error| match error {
            JournalError::Parse { line, message } => JournalError::Parse {
                line,
                message: self.describe(message),
            },
            other => JournalError::Io(self.describe(other)),
        })?;
        // Ignore a torn final line, including a write cut inside a UTF-8 character.
        if let Ok(text) = std::str::from_utf8(tail) {
            if let Ok(last) = parse_journal(text) {
                entries.extend(last);
            }
        }
        entries.sort_by_key(|entry| entry.seq);
        Ok(range.select(&entries))
    }

    fn open_tail(&self) -> Result<Tail, JournalError> {
        match File::open(&self.path) {
            Ok(mut file) => {
                let result = self.read_tail(&mut file);
                // Shared readers take no lock. A writer repairing a torn line can
                // shorten the file after we measured it. Retry once at the new length.
                #[cfg(feature = "journal-file-shared")]
                if self.shared.is_some() && matches!(result, Err(JournalError::Io(_))) {
                    return self.read_tail(&mut file);
                }
                result
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Tail::default()),
            Err(error) => Err(JournalError::Io(self.describe(error))),
        }
    }

    /// Find the last complete entry by reading backward from the end of the file.
    pub(super) fn read_tail(&self, file: &mut File) -> Result<Tail, JournalError> {
        let io = |error: std::io::Error| JournalError::Io(self.describe(error));
        let length = file.metadata().map_err(io)?.len();
        let mut tail = Tail::default();
        let mut end = length;
        if end > 0 && byte_at(file, end - 1).map_err(io)? != b'\n' {
            // The file stops inside a line: a complete entry that lacks its newline, or a write
            // that did not finish (also when it was cut inside a multi-byte character).
            let (start, bytes) = line_before(file, end).map_err(io)?;
            match std::str::from_utf8(&bytes) {
                Ok(text) if text.trim().is_empty() => tail.needs_newline = true,
                Ok(text) => match parse_journal(text) {
                    Ok(entries) => {
                        tail.needs_newline = true;
                        tail.last = entries.into_iter().next_back();
                        return Ok(tail);
                    }
                    Err(_) => tail.truncate_to = Some(start),
                },
                Err(_) => tail.truncate_to = Some(start),
            }
            end = start;
        }
        // `end` is now just past a newline, or 0: the last complete line is the one before it.
        while end > 0 {
            let (start, bytes) = line_before(file, end - 1).map_err(io)?;
            let text = std::str::from_utf8(&bytes)
                .map_err(|error| JournalError::Io(self.describe(error)))?;
            if !text.trim().is_empty() {
                let entries = parse_journal(text).map_err(|error| match error {
                    JournalError::Parse { message, .. } => {
                        let actual_line = line_number_at(file, start).unwrap_or(1);
                        let fixed = message
                            .strip_prefix("Journal line 1")
                            .map_or(message.clone(), |rest| {
                                format!("Journal line {actual_line}{rest}")
                            });
                        JournalError::Parse {
                            line: actual_line,
                            message: self.describe(fixed),
                        }
                    }
                    other => JournalError::Io(self.describe(other)),
                })?;
                tail.last = entries.into_iter().next_back();
                break;
            }
            end = start;
        }
        Ok(tail)
    }
}

fn byte_at(file: &mut File, offset: u64) -> std::io::Result<u8> {
    let mut byte = [0u8; 1];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut byte)?;
    Ok(byte[0])
}

/// 1-based line number of the line starting at byte `offset`, computed only on parse-error paths.
fn line_number_at(file: &mut File, offset: u64) -> std::io::Result<usize> {
    file.seek(SeekFrom::Start(0))?;
    let mut remaining = offset;
    let mut newlines: usize = 0;
    let mut buf = [0u8; CHUNK as usize];
    while remaining > 0 {
        let take = usize::try_from(remaining.min(CHUNK)).unwrap_or(CHUNK as usize);
        file.read_exact(&mut buf[..take])?;
        newlines = newlines.saturating_add(buf[..take].iter().filter(|&&b| b == b'\n').count());
        remaining -= take as u64;
    }
    Ok(newlines.saturating_add(1))
}

/// The line that ends at byte `end` (exclusive, and not counting a newline): where it starts, and
/// its bytes. Reads backward in chunks until a newline, or the start of the file.
fn line_before(file: &mut File, end: u64) -> std::io::Result<(u64, Vec<u8>)> {
    let mut chunks = Vec::new();
    let mut position = end;
    while position > 0 {
        let from = position.saturating_sub(CHUNK);
        let mut chunk = vec![0u8; usize::try_from(position - from).unwrap_or(CHUNK as usize)];
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(&mut chunk)?;
        if let Some(index) = chunk.iter().rposition(|byte| *byte == b'\n') {
            chunk.drain(..=index);
            position = from + index as u64 + 1;
            if chunks.is_empty() {
                return Ok((position, chunk));
            }
            chunks.push(chunk);
            break;
        }
        chunks.push(chunk);
        position = from;
    }
    chunks.reverse();
    Ok((position, chunks.concat()))
}

impl FileJournalSink {
    /// [`JournalSink::append`], on the calling thread.
    pub(super) fn append_blocking(
        &self,
        record: JournalRecord,
    ) -> Result<JournalEntry, JournalError> {
        #[cfg(feature = "journal-file-shared")]
        if self.shared.is_some() {
            let lock = self
                .lock()
                .map_err(|error| JournalError::Lock(self.describe(error)))?;
            return self.append_locked(&lock, record);
        }
        let mut last_seq = self.last_seq.lock().unwrap_or_else(PoisonError::into_inner);
        let mut prefix = "";
        let last = match *last_seq {
            Some(last) => last,
            None => {
                let existing = self.open_tail()?;
                if let Some(torn_at) = existing.truncate_to {
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&self.path)
                        .map_err(|error| JournalError::Io(self.describe(error)))?;
                    file.set_len(torn_at)
                        .map_err(|error| JournalError::Io(self.describe(error)))?;
                } else if existing.needs_newline {
                    prefix = "\n";
                }
                if let Some(parent) = self
                    .path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                {
                    fs::create_dir_all(parent)
                        .map_err(|error| JournalError::Io(self.describe(error)))?;
                }
                existing.last.map_or(0, |entry| entry.seq)
            }
        };
        let entry = record.into_entry(last + 1);
        let line = format!("{prefix}{}\n", serialize_journal_entry(&entry));
        let created = self.sync_data && !self.path.exists();
        let written = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .and_then(|mut file| {
                file.write_all(line.as_bytes())?;
                if self.sync_data {
                    file.sync_data()?;
                }
                Ok(())
            })
            .and_then(|()| {
                if created {
                    sync_parent(&self.path)
                } else {
                    Ok(())
                }
            });
        if let Err(error) = written {
            // Part of the line may be on disk: read the file again on the next append, so its
            // `seq` follows what is there (a torn line is cut first).
            *last_seq = None;
            return Err(JournalError::Io(self.describe(error)));
        }
        *last_seq = Some(entry.seq);
        Ok(entry)
    }

    /// [`JournalSink::read`], on the calling thread.
    pub(super) fn read_blocking(
        &self,
        range: JournalRange,
    ) -> Result<Vec<JournalEntry>, JournalError> {
        // A shared sink reads without a lock: a torn last line is skipped.
        #[cfg(feature = "journal-file-shared")]
        if self.shared.is_some() {
            return self.read_range(range);
        }
        // Wait for a pending append, so a read sees every entry appended before it.
        let _appending = self.last_seq.lock().unwrap_or_else(PoisonError::into_inner);
        self.read_range(range)
    }
}

#[async_trait]
impl JournalSink for FileJournalSink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError> {
        self.append_blocking(record)
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        self.read_blocking(range)
    }
}

/// Sync the folder that holds `path`, so a file just created there survives a power loss
/// (`File::sync_data` covers the file's data, not its folder entry). Unix only: elsewhere a folder
/// cannot be opened to sync, and this does nothing.
pub(super) fn sync_parent(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        fs::File::open(parent)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

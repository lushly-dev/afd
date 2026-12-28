//! The process-shared mode of `FileJournalSink` (the `journal-file-shared` feature).
//!
//! `std::fs::File::lock` and `try_lock` need Rust 1.89, newer than the crate's minimum, which
//! this feature raises on its own (see `Cargo.toml`).
#![allow(clippy::incompatible_msrv)]

use std::fmt;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::{serialize_journal_entry, FileJournalSink, JournalEntry, JournalError, JournalRecord};

/// How long [`FileJournalSink::lock`] waits when no timeout is set.
const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(10);
/// How often a waiting [`FileJournalSink::lock`] retries.
const RETRY_INTERVAL: Duration = Duration::from_millis(10);
/// An open journal file handle and its platform file identity, kept between appends so the shared
/// sink avoids opening and closing the file for write on every call (#3097).
#[derive(Debug)]
struct HeldFile {
    #[cfg(unix)]
    file: File,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    handle: same_file::Handle,
    #[cfg(not(any(unix, windows)))]
    file: File,
}

impl HeldFile {
    fn from_file(file: File) -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = file.metadata()?;
            Ok(Self {
                dev: meta.dev(),
                ino: meta.ino(),
                file,
            })
        }
        #[cfg(windows)]
        {
            let handle = same_file::Handle::from_file(file)?;
            Ok(Self { handle })
        }
        #[cfg(not(any(unix, windows)))]
        {
            Ok(Self { file })
        }
    }

    /// Whether `path` currently names the exact same underlying file as this open handle.
    ///
    /// - Unix: `stat(path)` matches the open fd's `(dev, ino)` and `fstat` still has `nlink > 0`.
    ///   POSIX guarantees an open inode's `(dev, ino)` cannot be recycled while the fd stays open.
    /// - Windows: `same_file::Handle::from_path(path)` opens `path` with `dwDesiredAccess = 0`
    ///   (metadata-only, avoiding write-close antivirus scans) and compares
    ///   `(volume_serial_number, file_index)` against this open handle while both handles are open.
    ///   A deleted (delete-pending) file fails `from_path` with `PermissionDenied` or `NotFound`,
    ///   causing the caller to drop this handle first so deletion completes before reopening.
    /// - Other platforms: always `false`, forcing a fresh open on every append.
    fn matches(&self, path: &Path) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let Ok(path_meta) = fs::metadata(path) else {
                return false;
            };
            let Ok(held_meta) = self.file.metadata() else {
                return false;
            };
            held_meta.nlink() > 0 && path_meta.dev() == self.dev && path_meta.ino() == self.ino
        }
        #[cfg(windows)]
        {
            matches!(same_file::Handle::from_path(path), Ok(probe) if probe == self.handle)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = path;
            false
        }
    }

    fn file_mut(&mut self) -> &mut File {
        #[cfg(unix)]
        {
            &mut self.file
        }
        #[cfg(windows)]
        {
            self.handle.as_file_mut()
        }
        #[cfg(not(any(unix, windows)))]
        {
            &mut self.file
        }
    }
}

/// The lock file, timeout and kept handle of a sink made with [`FileJournalSink::shared`].
#[derive(Debug)]
pub(super) struct SharedMode {
    lock_path: PathBuf,
    timeout: Duration,
    held: Mutex<Option<HeldFile>>,
    #[cfg(test)]
    opens: AtomicU64,
}

/// An exclusive lock on a shared journal's lock file; released on drop.
///
/// Take it with [`FileJournalSink::lock`] to hold it across other writes that must stay in
/// order with the journal's, and pass it to [`FileJournalSink::append_locked`].
#[must_use = "the lock is released as soon as it is dropped"]
#[derive(Debug)]
pub struct JournalFileLock {
    file: File,
    path: PathBuf,
}

impl JournalFileLock {
    /// The lock file this lock is held on.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for JournalFileLock {
    fn drop(&mut self) {
        // Closing the file releases the lock too; unlocking first frees it without waiting for
        // the descriptor to close.
        let _ = self.file.unlock();
    }
}

/// Why [`FileJournalSink::lock`] failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum JournalLockError {
    /// Not acquired within the timeout.
    Timeout {
        /// How long the call waited, in milliseconds.
        waited_ms: u64,
    },
    /// The lock file could not be opened or locked.
    Io(String),
}

impl fmt::Display for JournalLockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout { waited_ms } => {
                write!(f, "the journal lock was not acquired within {waited_ms} ms")
            }
            Self::Io(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for JournalLockError {}

impl From<JournalLockError> for JournalError {
    fn from(error: JournalLockError) -> Self {
        Self::Lock(error.to_string())
    }
}

impl FileJournalSink {
    /// A sink that several sinks and processes may append to at once. Every append holds an
    /// exclusive OS lock on `lock_path` and reads the last `seq` from the file's tail. The open
    /// file handle is kept between appends on Unix and Windows and checked against the path's file
    /// identity before each write (reopening whenever another process rotates, replaces or deletes
    /// the file); `seq` is never cached. Reads take no lock and skip a torn last line, as today.
    ///
    /// The lock assumes a local file system. The file and the lock file are created on first
    /// use, with their directories. `append` blocks the calling thread while it waits for the
    /// lock and writes, so an async server should wrap it in `AsyncFileJournalSink` (the
    /// `native` feature).
    ///
    /// **Rotation contract:** the sink keeps its open journal file handle between appends and
    /// verifies the path's file identity under `lock_path` before each write. Any caller or
    /// external process that rotates, replaces, or deletes `path` must hold the same `lock_path`
    /// lock while doing so; rotating without the lock can race between the identity check and the
    /// write.
    pub fn shared(path: impl Into<PathBuf>, lock_path: impl Into<PathBuf>) -> Self {
        let mut sink = Self::new(path);
        sink.shared = Some(SharedMode {
            lock_path: lock_path.into(),
            timeout: DEFAULT_LOCK_TIMEOUT,
            held: Mutex::new(None),
            #[cfg(test)]
            opens: AtomicU64::new(0),
        });
        sink
    }

    #[cfg(test)]
    pub(super) fn shared_open_count(&self) -> u64 {
        self.shared
            .as_ref()
            .map_or(0, |shared| shared.opens.load(Ordering::Relaxed))
    }

    /// How long `lock` and `append` wait for the lock. Default: 10 seconds. A sink made with
    /// `new` has no lock, and ignores it.
    pub fn with_lock_timeout(mut self, timeout: Duration) -> Self {
        if let Some(shared) = &mut self.shared {
            shared.timeout = timeout;
        }
        self
    }

    /// Take the lock, waiting up to the timeout (retrying `try_lock` every 10 ms). The lock file
    /// and its directory are created when missing.
    pub fn lock(&self) -> Result<JournalFileLock, JournalLockError> {
        let shared = self.shared.as_ref().ok_or_else(|| {
            JournalLockError::Io(self.describe(
                "this sink was made with `new` and has no lock file; use `FileJournalSink::shared`",
            ))
        })?;
        let io = |error: std::io::Error| {
            JournalLockError::Io(format!(
                "Journal lock file {}: {error}",
                shared.lock_path.display()
            ))
        };
        if let Some(parent) = shared
            .lock_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent).map_err(io)?;
        }
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&shared.lock_path)
            .map_err(io)?;
        let started = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => {
                    return Ok(JournalFileLock {
                        file,
                        path: shared.lock_path.clone(),
                    })
                }
                Err(TryLockError::Error(error)) => return Err(io(error)),
                Err(TryLockError::WouldBlock) => {
                    let waited = started.elapsed();
                    if waited >= shared.timeout {
                        return Err(JournalLockError::Timeout {
                            waited_ms: u64::try_from(waited.as_millis()).unwrap_or(u64::MAX),
                        });
                    }
                    std::thread::sleep(RETRY_INTERVAL.min(shared.timeout - waited));
                }
            }
        }
    }

    /// Append while holding `lock`, which must come from this sink's `lock`.
    ///
    /// The `seq` follows the last complete line read from the end of the file. A torn last line
    /// is cut off and a complete one that lacks its newline gets it, as the first append of a
    /// sink made with `new` does.
    ///
    /// Before writing, the sink checks whether its kept handle still refers to the file at
    /// `self.path()` and reopens if the file was rotated, replaced, or deleted under the same
    /// lock. On Windows, if another sink or process still holds an open handle to a deleted file
    /// at `self.path()`, reopening fails with [`JournalError::Io`] (leaving this sink's kept
    /// handle cleared) until every remaining handle closes, after which subsequent appends create
    /// the new file and succeed.
    pub fn append_locked(
        &self,
        lock: &JournalFileLock,
        record: JournalRecord,
    ) -> Result<JournalEntry, JournalError> {
        let shared = self.shared.as_ref().ok_or_else(|| {
            JournalError::Lock(self.describe(
                "this sink was made with `new` and has no lock file; use `FileJournalSink::shared`",
            ))
        })?;
        if lock.path != shared.lock_path {
            return Err(JournalError::Lock(self.describe(format!(
                "the lock is on {}, not on this sink's lock file {}",
                lock.path.display(),
                shared.lock_path.display()
            ))));
        }
        let mut held_slot = shared.held.lock().unwrap_or_else(PoisonError::into_inner);
        let reuse = held_slot
            .as_ref()
            .is_some_and(|held| held.matches(self.path()));
        let created = if reuse {
            false
        } else {
            // Drop this sink's previous handle before opening so that if this was the last open
            // handle to a delete-pending file on Windows, deletion completes before
            // `OpenOptions::create(true)` recreates `self.path()`. If another sink or process
            // still holds a handle to the deleted path on Windows, `open` returns an I/O error
            // while leaving `held_slot` empty until the other handle closes.
            *held_slot = None;
            if let Some(parent) = self
                .path()
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                fs::create_dir_all(parent)
                    .map_err(|error| JournalError::Io(self.describe(error)))?;
            }
            let created = self.sync_data && !self.path().exists();
            let file = OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(self.path())
                .map_err(|error| JournalError::Io(self.describe(error)))?;
            let held = HeldFile::from_file(file)
                .map_err(|error| JournalError::Io(self.describe(error)))?;
            #[cfg(test)]
            shared.opens.fetch_add(1, Ordering::Relaxed);
            *held_slot = Some(held);
            created
        };
        let file = held_slot
            .as_mut()
            .expect("held handle was just verified or opened")
            .file_mut();
        let result = (|| -> Result<JournalEntry, JournalError> {
            let tail = self.read_tail(file)?;
            if let Some(length) = tail.truncate_to {
                file.set_len(length)
                    .map_err(|error| JournalError::Io(self.describe(error)))?;
            }
            let entry = record.into_entry(tail.last.map_or(1, |entry| entry.seq + 1));
            let prefix = if tail.needs_newline { "\n" } else { "" };
            let line = format!("{prefix}{}\n", serialize_journal_entry(&entry));
            file.seek(SeekFrom::End(0))
                .and_then(|_| file.write_all(line.as_bytes()))
                .and_then(|()| {
                    if self.sync_data {
                        file.sync_data()
                    } else {
                        Ok(())
                    }
                })
                .and_then(|()| {
                    if created {
                        super::file::sync_parent(self.path())
                    } else {
                        Ok(())
                    }
                })
                .map_err(|error| JournalError::Io(self.describe(error)))?;
            Ok(entry)
        })();
        if result.is_err() || cfg!(not(any(unix, windows))) {
            *held_slot = None;
        }
        result
    }
}

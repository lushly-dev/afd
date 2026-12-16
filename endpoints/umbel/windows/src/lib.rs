//! The Windows system calls the Umbel host makes, behind safe functions. The host forbids
//! `unsafe` code, so the FFI lives here, in modules that allow it, and nowhere else:
//!
//! - [`atomic`]: write-through atomic file replacement (`MoveFileExW` with
//!   `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`) and non-mutating `FlushFileBuffers`
//!   metadata flush (D240).
//! - [`console`]: console creation flags and delivering a console control event (`Ctrl+C` or
//!   `Ctrl+Break`) to a child process attached to its own console.
//! - [`delete`]: handle-bound deletion (`SetFileInformationByHandle(FileDispositionInfo)`) so
//!   cleanup removes the exact verified file or empty directory handle rather than a pathname.
//! - [`file_id`]: the volume serial number and 128-bit file id of an open file handle, analogous to
//!   POSIX `(st_dev, st_ino)` for detecting a file replaced at its path, unique on NTFS and ReFS.
//! - [`lock`]: non-blocking high-offset sentinel byte-range locks (`LockFileEx`/`UnlockFileEx`) for
//!   0-byte server presence files so readers (`std::fs::read`) never hit `ERROR_LOCK_VIOLATION`.
//! - [`process`]: process teardown helpers (cancelling pending stdin I/O with `CancelIoEx` and
//!   terminating immediately with an exact exit code if unjoined threads remain past the shutdown
//!   budget).
//! - [`security`]: a file's or directory's owner and discretionary ACL, read from an open handle
//!   so that what is judged is the object that was opened, owner-only ACL creation and narrowing,
//!   and the SID of the user the process runs as. Every SID is given in its string form
//!   (`S-1-5-18`), never as an account name.
//! - [`volume`]: the drive type of the volume that holds a path, which tells a network drive from
//!   a local one.
//!
//! On every other platform the library is empty.

#[cfg(windows)]
pub mod atomic;
#[cfg(windows)]
pub mod console;
#[cfg(windows)]
pub mod delete;
#[cfg(windows)]
pub mod file_id;
#[cfg(windows)]
pub mod lock;
#[cfg(windows)]
pub mod process;
#[cfg(windows)]
pub mod security;
#[cfg(windows)]
pub mod volume;
